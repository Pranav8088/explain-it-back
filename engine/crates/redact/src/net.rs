//! `redactHeaders`, `redactBody` and `cleanNet` of `src/trace/net.js`: what a request looked like, redacted before it is
//! stored or sent anywhere. Same rules, same limits, same output text as the JavaScript reference.
use crate::json::{self, J};
use crate::rx::{to_string, Regex};
use crate::secrets::{is_sensitive_key, scrub, Custom};
use crate::url::{self, Decline};
use std::sync::OnceLock;

const R: &str = "[REDACTED]";
const HEADERS: usize = 40;
const HEADER_VALUE: usize = 200;
const KEYS: usize = 40;
const ITEMS: usize = 10;
const DEPTH: usize = 6;
const STRING: usize = 300;
const BODY: usize = 4000;

fn rs() -> &'static (Regex, Regex, Regex, Regex, Regex, Regex) {
    static P: OnceLock<(Regex, Regex, Regex, Regex, Regex, Regex)> = OnceLock::new();
    P.get_or_init(|| {
        (
            Regex::new(r"^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|token|secret|session|credential|password|signature|api[-_]?key", "i"),
            Regex::new(r"^\s*[\[{]", ""),
            Regex::new(r"^\s*<!doctype html|^\s*<html", "i"),
            Regex::new(r"[^\w-]", ""),
            Regex::new(r"[^A-Z]", ""),
            Regex::new(r"x-www-form-urlencoded", ""),
        )
    })
}

fn u(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn slice(s: &[u16], n: usize) -> Vec<u16> {
    s[..s.len().min(n)].to_vec()
}

/// `redactHeaders` over entries in the order `Object.entries` gives. Returns `(name, value)` in output order.
pub fn redact_headers(entries: &[(Vec<u16>, Vec<u16>)], custom: &Custom) -> Vec<(String, String)> {
    let p = rs();
    let mut out = Vec::new();
    for (k, v) in entries.iter().take(HEADERS) {
        let lower: Vec<u16> = to_string(k).to_lowercase().encode_utf16().collect();
        let kept = p.3.replace_all(&lower, |_, _| {}).unwrap_or(lower);
        let name = slice(&kept, 60);
        let name_s = to_string(&name);
        if name.is_empty() || name_s == "traceparent" {
            continue;
        }
        let value = if p.0.is_match(&name) || is_sensitive_key(&name_s, custom) { R.to_string() } else { to_string(&slice(&scrub(v, custom), HEADER_VALUE)) };
        out.push((name_s, value));
    }
    out
}

/// What `walk` of the reference builds before it is serialised.
fn walk(v: &J, depth: usize, key: Option<&[u16]>, custom: &Custom) -> J {
    if let Some(k) = key {
        if !matches!(v, J::Null) && is_sensitive_key(&to_string(k), custom) {
            return J::Str(u(R));
        }
    }
    match v {
        J::Str(s) => J::Str(slice(&scrub(s, custom), STRING)),
        J::Num(_) | J::Bool(_) | J::Null => v.clone(),
        _ if depth >= DEPTH => J::Str(u("[nested]")),
        J::Arr(a) => {
            let mut out: Vec<J> = a.iter().take(ITEMS).map(|x| walk(x, depth + 1, None, custom)).collect();
            if a.len() > ITEMS {
                out.push(J::Str(u(&format!("\u{2026}{} more", a.len() - ITEMS))));
            }
            J::Arr(out)
        }
        J::Obj(o) => {
            // Assigning `__proto__` on a plain object sets a prototype, not a key: it never reaches the output.
            let proto = u("__proto__");
            J::Obj(o.iter().take(KEYS).filter(|(k, _)| *k != proto).map(|(k, x)| (k.clone(), walk(x, depth + 1, Some(k), custom))).collect())
        }
    }
}

fn clip(s: String) -> String {
    let w = u(&s);
    if w.len() > BODY {
        format!("{}\n\u{2026}[truncated]", to_string(&w[..BODY]))
    } else {
        s
    }
}

fn clip_u16(s: &[u16]) -> String {
    if s.len() > BODY {
        format!("{}\n\u{2026}[truncated]", to_string(&s[..BODY]))
    } else {
        to_string(s)
    }
}

/// `redactBody(text, contentType, { bytes })` for a text that was captured.
pub fn redact_body(text: &[u16], content_type: &str, bytes: Option<usize>, custom: &Custom) -> Result<String, Decline> {
    let p = rs();
    if text.is_empty() {
        return Ok(String::new());
    }
    let ty = content_type.to_lowercase();
    if ty.contains("x-www-form-urlencoded") {
        let q = to_string(text);
        let q = q.strip_prefix('?').unwrap_or(&q);
        let mut o: Vec<(Vec<u16>, J)> = Vec::new();
        let proto = u("__proto__");
        for (k, v) in url::form_pairs(q) {
            if o.len() < KEYS {
                let w = walk(&J::Str(v), 1, Some(&k), custom);
                if k == proto {
                    continue;
                }
                match o.iter_mut().find(|(ek, _)| *ek == k) {
                    Some(slot) => slot.1 = w,
                    None => o.push((k, w)),
                }
            }
        }
        return Ok(clip(json::pretty(&J::Obj(o))));
    }
    if ty.contains("json") || p.1.is_match(text) {
        match json::parse(text) {
            Ok(v) => return Ok(clip(json::pretty(&walk(&v, 0, None, custom)))),
            Err(json::ParseError::TooDeep) => return Err(Decline),
            Err(json::ParseError::Syntax) => {}
        }
    }
    if ty.contains("html") || p.2.is_match(text) {
        return Ok(format!("(HTML page, {} bytes)", bytes.unwrap_or(text.len())));
    }
    Ok(clip_u16(&scrub(text, custom)))
}

/// A request span's `net` as it arrives (headers already as ordered `[name, value]` pairs), cleaned.
#[derive(Default, Debug, PartialEq)]
pub struct Net {
    pub url: Option<String>,
    pub method: Option<String>,
    pub status: Option<u64>,
    pub status_text: Option<String>,
    pub req_headers: Option<Vec<(String, String)>>,
    pub res_headers: Option<Vec<(String, String)>>,
    pub req_body: Option<String>,
    pub res_body: Option<String>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct RawNet {
    pub url: Option<Vec<u16>>,
    pub method: Option<Vec<u16>>,
    pub status: Option<f64>,
    pub status_text: Option<Vec<u16>>,
    pub req_headers: Option<Vec<(Vec<u16>, Vec<u16>)>>,
    pub res_headers: Option<Vec<(Vec<u16>, Vec<u16>)>>,
    pub req_body: Option<Vec<u16>>,
    pub res_body: Option<Vec<u16>>,
    pub req_type: Option<String>,
    pub res_type: Option<String>,
    /// `String(raw.error)` when `raw.error` is truthy.
    pub error: Option<Vec<u16>>,
}

/// `cleanNet`; `Ok(None)` is the reference's `undefined` (nothing left to store).
pub fn clean_net(raw: &RawNet, origin: &[u16], custom: &Custom) -> Result<Option<Net>, Decline> {
    let p = rs();
    let mut out = Net::default();
    if let Some(url) = raw.url.as_ref().map(|s| slice(s, 600)).filter(|s| !s.is_empty()) {
        out.url = Some(match url::redact_url(&url, origin, custom)? {
            Some(s) => s,
            None => to_string(&slice(&scrub(&url, custom), 400)),
        });
    }
    if let Some(m) = raw.method.as_ref().map(|s| slice(s, 12)).filter(|s| !s.is_empty()) {
        let upper: Vec<u16> = to_string(&m).to_uppercase().encode_utf16().collect();
        out.method = Some(to_string(&p.4.replace_all(&upper, |_, _| {}).unwrap_or(upper)));
    }
    if let Some(s) = raw.status {
        if s.fract() == 0.0 && (0.0..1000.0).contains(&s) {
            out.status = Some(s as u64);
        }
    }
    if let Some(t) = raw.status_text.as_ref().map(|s| slice(s, 60)).filter(|s| !s.is_empty()) {
        out.status_text = Some(to_string(&scrub(&t, custom)));
    }
    if let Some(h) = &raw.req_headers {
        out.req_headers = Some(redact_headers(h, custom));
    }
    if let Some(h) = &raw.res_headers {
        out.res_headers = Some(redact_headers(h, custom));
    }
    let ct = |headers: &Option<Vec<(String, String)>>, fallback: &Option<String>| -> String {
        // out.reqHeaders?.['content-type'] || raw.reqType, with the later write of a repeated header winning
        let from_header = headers.as_ref().and_then(|h| h.iter().rev().find(|(k, _)| k == "content-type")).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
        from_header.or_else(|| fallback.clone()).unwrap_or_default()
    };
    if let Some(b) = raw.req_body.as_ref().map(|s| slice(s, BODY * 2)) {
        out.req_body = Some(redact_body(&b, &ct(&out.req_headers, &raw.req_type), None, custom)?);
    }
    if let Some(b) = raw.res_body.as_ref().map(|s| slice(s, BODY * 2)) {
        out.res_body = Some(redact_body(&b, &ct(&out.res_headers, &raw.res_type), None, custom)?);
    }
    if let Some(e) = &raw.error {
        out.error = Some(to_string(&slice(&scrub(e, custom), 200)));
    }
    let empty = out == Net::default();
    Ok((!empty).then_some(out))
}
