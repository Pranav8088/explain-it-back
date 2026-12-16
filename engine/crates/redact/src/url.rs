//! `redactUrl` and `sanitizeRequestUrl`: a request URL shown without ids, tokens, emails or secret query values.
//!
//! Needs the WHATWG URL parser for `http` and `https`. This is a deliberately narrow implementation of it: ordinary
//! absolute and relative URLs with ASCII host names. Anything that needs more (non-ASCII or `xn--` hosts, IPv4/IPv6
//! literals, a base that is not a plain origin, `http:foo` forms) returns `Err(Decline)` and the caller uses the
//! JavaScript reference for that one URL. Declining is always safe; guessing would not be.
use crate::rx::{to_string, Regex};
use crate::secrets::{is_sensitive_key, scrub, Custom};
use std::sync::OnceLock;

#[derive(Debug)]
pub struct Decline;

#[derive(Debug, PartialEq)]
pub struct Url {
    pub https: bool,
    pub host: String,
    pub port: Option<u16>,
    /// `pathname`, percent-encoded.
    pub path: String,
    /// The query without `?`, as written.
    pub query: Option<String>,
}

#[derive(Debug)]
pub enum Outcome {
    Http(Url),
    /// A valid URL of another scheme (or any non-http(s) scheme): never shown.
    NotHttp,
    /// `new URL()` would throw.
    Invalid,
}

fn hexv(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|d| d as u8)
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() && hexv(b[i + 1]).is_some() && hexv(b[i + 2]).is_some() {
            out.push(hexv(b[i + 1]).unwrap() * 16 + hexv(b[i + 2]).unwrap());
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

fn is_path_encoded(c: char) -> bool {
    (c as u32) < 0x20 || (c as u32) > 0x7E || matches!(c, ' ' | '"' | '#' | '<' | '>' | '?' | '`' | '{' | '}')
}

fn encode_path_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for c in seg.chars() {
        if is_path_encoded(c) {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn is_double_dot(s: &str) -> bool {
    matches!(s.to_ascii_lowercase().as_str(), ".." | ".%2e" | "%2e." | "%2e%2e")
}

fn is_single_dot(s: &str) -> bool {
    matches!(s.to_ascii_lowercase().as_str(), "." | "%2e")
}

/// The path state of the spec for a special scheme: `text` is the part after the separator that starts the path.
fn walk_path(mut segs: Vec<String>, text: &str) -> Vec<String> {
    let tokens: Vec<&str> = text.split(['/', '\\']).collect();
    for (i, tok) in tokens.iter().enumerate() {
        let last = i + 1 == tokens.len();
        let enc = encode_path_segment(tok);
        if is_double_dot(&enc) {
            segs.pop();
            if last {
                segs.push(String::new());
            }
        } else if is_single_dot(&enc) {
            if last {
                segs.push(String::new());
            }
        } else {
            segs.push(enc);
        }
    }
    segs
}

fn finish(https: bool, host: String, port: Option<u16>, segs: Vec<String>, query: Option<String>) -> Url {
    let default = if https { 443 } else { 80 };
    Url { https, host, port: port.filter(|p| *p != default), path: format!("/{}", segs.join("/")), query }
}

fn split_tail(rest: &str) -> (&str, Option<&str>) {
    // (path text, query) with the fragment dropped
    let no_frag = rest.split('#').next().unwrap_or("");
    match no_frag.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (no_frag, None),
    }
}

fn parse_authority(rest: &str, https: bool) -> Result<Outcome, Decline> {
    // `rest` starts after the scheme's "//" (or the slashes of a relative reference); more slashes are ignored.
    let rest = rest.trim_start_matches(['/', '\\']);
    let end = rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len());
    let (auth, tail) = rest.split_at(end);
    let hostport = match auth.rfind('@') {
        Some(i) => &auth[i + 1..],
        None => auth,
    };
    if hostport.contains('[') || hostport.contains(']') {
        return Err(Decline);
    }
    let (host_raw, port_raw) = match hostport.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (hostport, None),
    };
    if host_raw.is_empty() {
        return Ok(Outcome::Invalid);
    }
    let port = match port_raw {
        None | Some("") => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return Ok(Outcome::Invalid);
            }
            match p.trim_start_matches('0').parse::<u32>() {
                Ok(n) if n <= 65535 => Some(n as u16),
                Err(_) if p.trim_start_matches('0').is_empty() => Some(0),
                _ => return Ok(Outcome::Invalid),
            }
        }
    };
    let decoded = percent_decode(host_raw);
    let Ok(domain) = String::from_utf8(decoded) else { return Err(Decline) };
    if !domain.is_ascii() {
        return Err(Decline);
    }
    let host = domain.to_ascii_lowercase();
    if host.is_empty() || host.chars().any(|c| (c as u32) <= 0x20 || (c as u32) == 0x7F || matches!(c, '#' | '/' | ':' | '<' | '>' | '?' | '@' | '[' | '\\' | ']' | '^' | '|' | '%')) {
        return Ok(Outcome::Invalid);
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.iter().any(|l| l.starts_with("xn--")) {
        return Err(Decline);
    }
    let last = if labels.last() == Some(&"") && labels.len() > 1 { labels[labels.len() - 2] } else { labels[labels.len() - 1] };
    if !last.is_empty() && (last.bytes().all(|b| b.is_ascii_digit()) || (last.starts_with("0x") && last[2..].bytes().all(|b| b.is_ascii_hexdigit()))) {
        return Err(Decline);
    }
    let (ptext, query) = split_tail(tail);
    let segs = match ptext.strip_prefix(['/', '\\']) {
        Some(after) => walk_path(Vec::new(), after),
        None => vec![String::new()],
    };
    Ok(Outcome::Http(finish(https, host, port, segs, query.map(str::to_string))))
}

fn clean_input(input: &str) -> String {
    input.trim_matches(|c: char| (c as u32) <= 0x20).chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect()
}

/// `new URL(input, base)` for http and https. `base` is an origin parsed by `parse(origin, None)`.
pub fn parse(input: &str, base: Option<&Url>) -> Result<Outcome, Decline> {
    let s = clean_input(input);
    let b = s.as_bytes();
    if b.first().is_some_and(u8::is_ascii_alphabetic) {
        if let Some(colon) = b.iter().position(|c| !(c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))) {
            if b[colon] == b':' {
                let scheme = s[..colon].to_ascii_lowercase();
                let rest = &s[colon + 1..];
                if scheme != "http" && scheme != "https" {
                    return Ok(Outcome::NotHttp);
                }
                if !rest.starts_with("//") {
                    return Err(Decline);
                }
                return parse_authority(&rest[2..], scheme == "https");
            }
        }
    }
    let Some(base) = base else { return Ok(Outcome::Invalid) };
    let is_sep = |c: char| c == '/' || c == '\\';
    let mut chars = s.chars();
    let (c0, c1) = (chars.next(), chars.next());
    match (c0, c1) {
        (Some(a), Some(b2)) if is_sep(a) && is_sep(b2) => parse_authority(&s[2..], base.https),
        (Some(a), _) if is_sep(a) => {
            let (ptext, query) = split_tail(&s[1..]);
            Ok(Outcome::Http(finish(base.https, base.host.clone(), base.port, walk_path(Vec::new(), ptext), query.map(str::to_string))))
        }
        (None, _) => Ok(Outcome::Http(finish(base.https, base.host.clone(), base.port, vec![String::new()], None))),
        (Some('#'), _) => Ok(Outcome::Http(finish(base.https, base.host.clone(), base.port, vec![String::new()], None))),
        (Some('?'), _) => {
            let (_, query) = split_tail(&s);
            Ok(Outcome::Http(finish(base.https, base.host.clone(), base.port, vec![String::new()], query.map(str::to_string))))
        }
        _ => {
            let (ptext, query) = split_tail(&s);
            Ok(Outcome::Http(finish(base.https, base.host.clone(), base.port, walk_path(Vec::new(), ptext), query.map(str::to_string))))
        }
    }
}

/// Decodes an `application/x-www-form-urlencoded` string into pairs (`URLSearchParams`).
pub fn form_pairs(q: &str) -> Vec<(Vec<u16>, Vec<u16>)> {
    q.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            let dec = |x: &str| -> Vec<u16> { String::from_utf8_lossy(&percent_decode(&x.replace('+', " "))).encode_utf16().collect() };
            (dec(k), dec(v))
        })
        .collect()
}

/// `decodeURIComponent`, or `None` where it throws.
fn decode_uri_component(seg: &str) -> Option<Vec<u16>> {
    let b = seg.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let (h, l) = (b.get(i + 1).copied().and_then(hexv)?, b.get(i + 2).copied().and_then(hexv)?);
            out.push(h * 16 + l);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok().map(|s| s.encode_utf16().collect())
}

fn re(cell: &'static OnceLock<Regex>, src: &str, flags: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(src, flags))
}

/// `sanitizeSegment` of `src/sanitize-path.js`.
pub fn sanitize_segment(seg: &str) -> String {
    static UUID: OnceLock<Regex> = OnceLock::new();
    static NUM: OnceLock<Regex> = OnceLock::new();
    static HEX: OnceLock<Regex> = OnceLock::new();
    static MIXED: OnceLock<Regex> = OnceLock::new();
    static HASDIGIT: OnceLock<Regex> = OnceLock::new();
    static HASALPHA: OnceLock<Regex> = OnceLock::new();
    static PREFIXED: OnceLock<Regex> = OnceLock::new();
    let s: Vec<u16> = decode_uri_component(seg).unwrap_or_else(|| seg.encode_utf16().collect());
    if s.is_empty() {
        return seg.to_string();
    }
    if s.contains(&0x40) {
        return ":email".into();
    }
    if re(&UUID, r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "i").is_match(&s) || re(&NUM, r"^\d+$", "").is_match(&s) {
        return ":id".into();
    }
    if re(&HEX, r"^[0-9a-f]{16,}$", "i").is_match(&s) || s.len() > 40 {
        return ":token".into();
    }
    if s.len() >= 20 && re(&MIXED, r"^[A-Za-z0-9_\-+=./~]+$", "").is_match(&s) && re(&HASDIGIT, r"\d", "").is_match(&s) && re(&HASALPHA, r"[A-Za-z]", "").is_match(&s) {
        return ":token".into();
    }
    if re(&PREFIXED, r"^[A-Za-z]{1,6}_[A-Za-z0-9]{8,}$", "").is_match(&s) {
        return ":token".into();
    }
    // .replace(/[^\w\-.~:]/g, '').slice(0, 40) || ':id'
    let kept: String = s.iter().filter(|c| matches!(**c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x2D | 0x2E | 0x7E | 0x3A)).take(40).map(|c| *c as u8 as char).collect();
    if kept.is_empty() {
        ":id".into()
    } else {
        kept
    }
}

pub struct Sanitized {
    pub path: String,
    pub host: Option<String>,
}

/// What `new URL(url, origin)` and `sanitizeRequestUrl` give, plus the parsed URL for its query.
pub fn sanitize_request_url(url: &str, origin: &str) -> Result<Option<(Sanitized, Url)>, Decline> {
    let base = match parse(origin, None)? {
        Outcome::Http(b) if (b.path == "/" || b.path.is_empty()) && b.query.is_none() => Some(b),
        Outcome::Invalid => None,
        _ => return Err(Decline),
    };
    let u = match parse(url, base.as_ref())? {
        Outcome::Http(u) => u,
        Outcome::NotHttp | Outcome::Invalid => return Ok(None),
    };
    let same_site = match &base {
        Some(b) => b.https == u.https && b.host == u.host && b.port == u.port,
        None => true,
    };
    let segs: Vec<String> = u.path.split('/').filter(|s| !s.is_empty()).map(sanitize_segment).collect();
    let path: String = format!("/{}", segs.join("/")).chars().take(300).collect();
    let host = (!same_site).then(|| u.host.chars().take(120).collect());
    Ok(Some((Sanitized { path, host }, u)))
}

/// `encodeURIComponent` of a UTF-16 string; `None` if it holds a lone surrogate (JavaScript throws there).
fn encode_uri_component(s: &[u16]) -> Option<String> {
    let mut out = String::new();
    for r in char::decode_utf16(s.iter().copied()) {
        let c = r.ok()?;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')') {
            out.push(c);
        } else {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    Some(out)
}

/// `redactUrl(url, origin)`: `Ok(None)` is the reference's `null`.
pub fn redact_url(url: &[u16], origin: &[u16], custom: &Custom) -> Result<Option<String>, Decline> {
    let (u, o) = (to_string(url), to_string(origin));
    let Some((s, parsed)) = sanitize_request_url(&u, &o)? else { return Ok(None) };
    let mut query = String::new();
    if let Some(q) = &parsed.query {
        let mut parts: Vec<String> = Vec::new();
        let mut failed = false;
        for (k, v) in form_pairs(q) {
            if parts.len() >= 12 {
                continue;
            }
            let Some(ek) = encode_uri_component(&k) else { failed = true; break };
            let value = if is_sensitive_key(&to_string(&k), custom) {
                "[REDACTED]".to_string()
            } else {
                let sv = scrub(&v, custom);
                match encode_uri_component(&sv[..sv.len().min(60)]) {
                    Some(x) => x,
                    None => {
                        failed = true;
                        break;
                    }
                }
            };
            parts.push(format!("{}={}", ek.chars().take(40).collect::<String>(), value));
        }
        if !failed && !parts.is_empty() {
            query = format!("?{}", parts.join("&"));
        }
    }
    let all = format!("{}{}{}", s.host.unwrap_or_default(), s.path, query);
    Ok(Some(all.chars().take(400).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(u: &str) -> Option<String> {
        redact_url(&u.encode_utf16().collect::<Vec<_>>(), &"http://localhost".encode_utf16().collect::<Vec<_>>(), &Custom::new()).ok().flatten()
    }

    #[test]
    fn urls() {
        assert_eq!(r("/api/users/42?token=abcdef0123456789abcdef&page=2").as_deref(), Some("/api/users/:id?token=[REDACTED]&page=2"));
        assert_eq!(r("https://api.stripe.com/v1/charges/ch_3Nx92kd8abc").as_deref(), Some("api.stripe.com/v1/charges/:token"));
        assert_eq!(r("/users/jane@x.com/reset").as_deref(), Some("/users/:email/reset"));
        assert_eq!(r("mailto:a@b.c"), None);
        assert_eq!(r("a/../b/./c").as_deref(), Some("/b/c"));
    }
}
