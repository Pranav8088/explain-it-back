//! `redact.text`, `redact.net` and `redact.keys`: the security-critical redaction, run in the engine.
//! Nothing here logs, stores or echoes an input: a request is answered with the redacted result or a generic error.
use crate::{Call, HandlerResult};
use eib_protocol::{ErrorBody, ErrorCode};
use eib_redact::net::{clean_net, Net, RawNet};
use eib_redact::rx::u;
use eib_redact::secrets::{custom_set, is_secret_name, is_sensitive_key, redact_secrets, Custom};
use serde_json::{json, Value};

/// Most texts, names or requests one call may carry (a prompt has a handful; this only bounds a runaway caller).
const MAX_ITEMS: usize = 10_000;

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

fn array<'a>(call: &'a Call, field: &str) -> Result<&'a [Value], ErrorBody> {
    let v = call.params.get(field).and_then(Value::as_array).ok_or_else(|| invalid(format!("\"{field}\" (an array) is required")))?;
    if v.len() > MAX_ITEMS {
        return Err(invalid(format!("\"{field}\" is limited to {MAX_ITEMS} items")));
    }
    Ok(v.as_slice())
}

/// Developer-declared sensitive field names (`registerSensitiveNames`), sent with each request so the engine stays stateless.
fn custom(call: &Call) -> Custom {
    match call.params.get("sensitiveNames").and_then(Value::as_array) {
        Some(names) => custom_set(names.iter().filter_map(Value::as_str)),
        None => Custom::new(),
    }
}

/// `{ texts: string[], mode?: "secrets" | "scrub", sensitiveNames? }` -> `{ texts, counts }`.
/// "secrets" is `redactSecrets` (the count is how many secrets were removed); "scrub" adds personal data (`scrub`).
pub fn text(call: &Call) -> HandlerResult {
    let texts = array(call, "texts")?;
    let scrubbing = match call.params.get("mode").and_then(Value::as_str) {
        None | Some("secrets") => false,
        Some("scrub") => true,
        Some(_) => return Err(invalid("\"mode\" must be \"secrets\" or \"scrub\"")),
    };
    let custom = custom(call);
    let mut out = Vec::with_capacity(texts.len());
    let mut counts = Vec::with_capacity(texts.len());
    for t in texts {
        if call.cancelled() {
            return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
        }
        let s = t.as_str().ok_or_else(|| invalid("every entry of \"texts\" must be a string"))?;
        let (red, n) = redact_secrets(&u(s), &custom);
        let done = if scrubbing { eib_redact::secrets::scrub_pii(&red) } else { red };
        out.push(String::from_utf16_lossy(&done));
        counts.push(n);
    }
    Ok(json!({ "texts": out, "counts": counts }))
}

/// `{ names: string[], sensitiveNames? }` -> `{ secret: bool[], sensitive: bool[] }` (`isSecretName`, `isSensitiveKey`).
pub fn keys(call: &Call) -> HandlerResult {
    let names = array(call, "names")?;
    let custom = custom(call);
    let mut secret = Vec::with_capacity(names.len());
    let mut sensitive = Vec::with_capacity(names.len());
    for n in names {
        let s = n.as_str().ok_or_else(|| invalid("every entry of \"names\" must be a string"))?;
        secret.push(is_secret_name(s, &custom));
        sensitive.push(is_sensitive_key(s, &custom));
    }
    Ok(json!({ "secret": secret, "sensitive": sensitive }))
}

fn string(v: &Value, key: &str) -> Option<Vec<u16>> {
    v.get(key).and_then(Value::as_str).map(u)
}

/// Header entries as ordered `[name, value]` pairs (Node sends them in `Object.entries` order, which JSON objects cannot carry).
fn headers(v: &Value, key: &str) -> Option<Vec<(Vec<u16>, Vec<u16>)>> {
    v.get(key).and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|p| {
                let p = p.as_array()?;
                Some((u(p.first()?.as_str()?), u(p.get(1)?.as_str()?)))
            })
            .collect()
    })
}

fn pairs(h: &[(String, String)]) -> Value {
    Value::Array(h.iter().map(|(k, v)| json!([k, v])).collect())
}

fn net_json(n: &Net) -> Value {
    let mut o = serde_json::Map::new();
    if let Some(v) = &n.url {
        o.insert("url".into(), json!(v));
    }
    if let Some(v) = &n.method {
        o.insert("method".into(), json!(v));
    }
    if let Some(v) = n.status {
        o.insert("status".into(), json!(v));
    }
    if let Some(v) = &n.status_text {
        o.insert("statusText".into(), json!(v));
    }
    if let Some(v) = &n.req_headers {
        o.insert("reqHeaders".into(), pairs(v));
    }
    if let Some(v) = &n.res_headers {
        o.insert("resHeaders".into(), pairs(v));
    }
    if let Some(v) = &n.req_body {
        o.insert("reqBody".into(), json!(v));
    }
    if let Some(v) = &n.res_body {
        o.insert("resBody".into(), json!(v));
    }
    if let Some(v) = &n.error {
        o.insert("error".into(), json!(v));
    }
    Value::Object(o)
}

/// `{ nets: object[], origin?, sensitiveNames? }` -> `{ nets }`: each entry is the cleaned net, `null` when nothing is left
/// to store, or `{ "decline": true }` when this input needs the reference implementation (see `eib_redact::url`).
pub fn net(call: &Call) -> HandlerResult {
    let nets = array(call, "nets")?;
    let origin = u(call.params.get("origin").and_then(Value::as_str).unwrap_or("http://localhost"));
    let custom = custom(call);
    let mut out = Vec::with_capacity(nets.len());
    for n in nets {
        if call.cancelled() {
            return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
        }
        let raw = RawNet {
            url: string(n, "url"),
            method: string(n, "method"),
            status: n.get("status").and_then(Value::as_f64),
            status_text: string(n, "statusText"),
            req_headers: headers(n, "reqHeaders"),
            res_headers: headers(n, "resHeaders"),
            req_body: string(n, "reqBody"),
            res_body: string(n, "resBody"),
            req_type: n.get("reqType").and_then(Value::as_str).map(str::to_string),
            res_type: n.get("resType").and_then(Value::as_str).map(str::to_string),
            error: string(n, "error"),
        };
        out.push(match clean_net(&raw, &origin, &custom) {
            Ok(Some(clean)) => net_json(&clean),
            Ok(None) => Value::Null,
            Err(_) => json!({ "decline": true }),
        });
    }
    Ok(json!({ "nets": out }))
}

