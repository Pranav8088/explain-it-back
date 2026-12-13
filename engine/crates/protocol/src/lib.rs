//! Wire protocol, version 1.
//!
//! One JSON object per line (NDJSON) in each direction.
//!
//! Request:  `{"v":1,"id":<int|string>,"method":"<name>","params":{...}}`
//! Success:  `{"v":1,"id":<id>,"ok":true,"result":{...}}`
//! Failure:  `{"v":1,"id":<id|null>,"ok":false,"error":{"code":"<code>","message":"...","retryable":false}}`
//! Event:    `{"v":1,"id":<id>,"event":"<name>","data":{...}}` (progress for a request still in flight)
//!
//! `id` is null in a failure only when the request line was not valid enough to read one.
//! Responses can arrive in any order; the id is the only correlation.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const PROTOCOL_VERSION: u32 = 1;
/// A request line longer than this is refused (and skipped) without being parsed.
pub const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Id {
    Num(i64),
    Str(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The line was not a valid request object.
    BadRequest,
    /// `v` is not a version this engine speaks.
    UnsupportedVersion,
    UnknownMethod,
    InvalidParams,
    /// The request was cancelled (by `cancel`, or because the engine is shutting down).
    Cancelled,
    TooLarge,
    /// A bug in the engine (including a caught panic). The engine keeps running.
    Internal,
    ShuttingDown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl ErrorBody {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        let retryable = matches!(code, ErrorCode::ShuttingDown);
        ErrorBody { code, message: message.into(), retryable }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub id: Id,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub v: u32,
    pub id: Option<Id>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

impl Response {
    pub fn success(id: Id, result: Value) -> Self {
        Response { v: PROTOCOL_VERSION, id: Some(id), ok: true, result: Some(result), error: None }
    }
    pub fn failure(id: Option<Id>, error: ErrorBody) -> Self {
        Response { v: PROTOCOL_VERSION, id, ok: false, result: None, error: Some(error) }
    }
    pub fn to_line(&self) -> String {
        // Serialising these types cannot fail: they contain no maps with non-string keys and no non-finite floats.
        serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"v":1,"id":null,"ok":false,"error":{"code":"internal","message":"response could not be serialised","retryable":false}}"#.to_string()
        })
    }
}

#[derive(Debug, Serialize)]
pub struct Event {
    pub v: u32,
    pub id: Id,
    pub event: String,
    pub data: Value,
}

impl Event {
    pub fn new(id: Id, event: &str, data: Value) -> Self {
        Event { v: PROTOCOL_VERSION, id, event: event.to_string(), data }
    }
    pub fn to_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

/// Reads one request line. On failure returns the error to send, with the id when one could be read,
/// so the caller can correlate even a rejected request.
pub fn parse_request(line: &str) -> Result<Request, (Option<Id>, ErrorBody)> {
    let value: Value = serde_json::from_str(line)
        .map_err(|e| (None, ErrorBody::new(ErrorCode::BadRequest, format!("not valid JSON: {e}"))))?;
    let obj = value
        .as_object()
        .ok_or_else(|| (None, ErrorBody::new(ErrorCode::BadRequest, "a request must be a JSON object")))?;
    let id = match obj.get("id") {
        Some(Value::Number(n)) => n.as_i64().map(Id::Num),
        Some(Value::String(s)) => Some(Id::Str(s.clone())),
        _ => None,
    };
    let Some(id) = id else {
        return Err((None, ErrorBody::new(ErrorCode::BadRequest, "\"id\" must be an integer or a string")));
    };
    match obj.get("v").and_then(Value::as_u64) {
        Some(v) if v == u64::from(PROTOCOL_VERSION) => {}
        other => {
            let seen = other.map_or("missing".to_string(), |v| v.to_string());
            return Err((
                Some(id),
                ErrorBody::new(ErrorCode::UnsupportedVersion, format!("this engine speaks protocol {PROTOCOL_VERSION}, the request used {seen}")),
            ));
        }
    }
    let Some(method) = obj.get("method").and_then(Value::as_str).filter(|m| !m.is_empty()) else {
        return Err((Some(id), ErrorBody::new(ErrorCode::BadRequest, "\"method\" must be a non-empty string")));
    };
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));
    Ok(Request { id, method: method.to_string(), params })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_valid_request() {
        let r = parse_request(r#"{"v":1,"id":7,"method":"health"}"#).unwrap();
        assert_eq!(r.id, Id::Num(7));
        assert_eq!(r.method, "health");
        assert_eq!(r.params, json!({}));
    }

    #[test]
    fn string_ids_round_trip() {
        let r = parse_request(r#"{"v":1,"id":"abc","method":"x","params":{"a":1}}"#).unwrap();
        assert_eq!(r.id, Id::Str("abc".into()));
        let line = Response::success(r.id, json!({"ok":1})).to_line();
        assert!(line.contains(r#""id":"abc""#));
    }

    #[test]
    fn garbage_is_a_bad_request_without_an_id() {
        for bad in ["", "not json", "[1,2]", "42", r#"{"v":1}"#, r#"{"v":1,"id":1.5,"method":"x"}"#, r#"{"v":1,"id":null,"method":"x"}"#] {
            let (id, e) = parse_request(bad).unwrap_err();
            assert_eq!(id, None, "{bad}");
            assert_eq!(e.code, ErrorCode::BadRequest, "{bad}");
        }
    }

    #[test]
    fn wrong_version_keeps_the_id_so_the_client_can_correlate() {
        let (id, e) = parse_request(r#"{"v":2,"id":3,"method":"health"}"#).unwrap_err();
        assert_eq!(id, Some(Id::Num(3)));
        assert_eq!(e.code, ErrorCode::UnsupportedVersion);
        let (id, e) = parse_request(r#"{"id":4,"method":"health"}"#).unwrap_err();
        assert_eq!(id, Some(Id::Num(4)));
        assert_eq!(e.code, ErrorCode::UnsupportedVersion);
    }

    #[test]
    fn missing_method_is_bad_request_with_id() {
        let (id, e) = parse_request(r#"{"v":1,"id":9,"method":""}"#).unwrap_err();
        assert_eq!(id, Some(Id::Num(9)));
        assert_eq!(e.code, ErrorCode::BadRequest);
    }

    #[test]
    fn failure_serialises_with_snake_case_code() {
        let line = Response::failure(Some(Id::Num(1)), ErrorBody::new(ErrorCode::UnknownMethod, "nope")).to_line();
        assert_eq!(line, r#"{"v":1,"id":1,"ok":false,"error":{"code":"unknown_method","message":"nope","retryable":false}}"#);
    }
}
