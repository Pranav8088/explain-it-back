//! `runtime.analyze` and `runtime.diff`: analysis of spans the caller already holds. Nothing is read from disk.
use crate::{Call, HandlerResult};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::Value;

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

fn spans<'a>(call: &'a Call, field: &str) -> Result<&'a [Value], ErrorBody> {
    let v = call.params.get(field).and_then(Value::as_array).ok_or_else(|| invalid(format!("\"{field}\" (an array of spans) is required")))?;
    Ok(v.as_slice())
}

fn cancelled() -> ErrorBody {
    ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled")
}

pub fn analyze(call: &Call) -> HandlerResult {
    let s = spans(call, "spans")?;
    eib_runtime::analyze(s, &|| call.cancelled()).ok_or_else(cancelled)
}

pub fn diff(call: &Call) -> HandlerResult {
    let base = spans(call, "base")?;
    let other = spans(call, "other")?;
    eib_runtime::diff(base, other, &|| call.cancelled()).ok_or_else(cancelled)
}

pub fn dataflow(call: &Call) -> HandlerResult {
    let s = spans(call, "spans")?;
    let base = match call.params.get("base") {
        None | Some(Value::Null) => None,
        Some(_) => Some(spans(call, "base")?),
    };
    eib_runtime::dataflow::dataflow(s, base, &|| call.cancelled()).ok_or_else(cancelled)
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    struct Shared(Arc<Mutex<Vec<u8>>>);
    impl Write for Shared {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn exchange(requests: &[Value]) -> Vec<Value> {
        let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
        let out = Arc::new(Mutex::new(Vec::new()));
        crate::run(std::io::Cursor::new(input.into_bytes()), Box::new(Shared(out.clone())), false);
        let text = String::from_utf8(out.lock().unwrap().clone()).unwrap();
        text.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    #[test]
    fn analyze_and_diff_answer_over_the_protocol() {
        let spans = json!([
            { "traceId": "t", "spanId": "a", "name": "root", "file": "x.js", "durMs": 50 },
            { "traceId": "t", "spanId": "b", "parentId": "a", "name": "kid", "file": "x.js", "durMs": 20 },
        ]);
        let replies = exchange(&[
            json!({ "v": 1, "id": 1, "method": "hello", "params": {} }),
            json!({ "v": 1, "id": 2, "method": "runtime.analyze", "params": { "spans": spans } }),
            json!({ "v": 1, "id": 3, "method": "runtime.diff", "params": { "base": spans, "other": [] } }),
            json!({ "v": 1, "id": 4, "method": "runtime.analyze", "params": {} }),
        ]);
        let by_id = |id: u64| replies.iter().find(|r| r["id"] == id).unwrap();
        let caps = by_id(1)["result"]["capabilities"].to_string();
        assert!(caps.contains("runtime.analyze") && caps.contains("runtime.diff"));
        assert_eq!(by_id(2)["result"]["methods"][0]["key"], "x.js#root");
        assert_eq!(by_id(2)["result"]["methods"][0]["selfMs"], 30.0);
        assert_eq!(by_id(3)["result"]["missing"], json!(["x.js#kid", "x.js#root"]));
        assert!(by_id(4).get("error").is_some());
    }

    #[test]
    fn dataflow_answers_over_the_protocol() {
        let shape = |keys: &[&str]| json!({ "t": "object", "n": keys.len(), "keys": keys });
        let spans = json!([
            { "traceId": "t", "spanId": "a", "name": "handler", "file": "x.js", "t0": 1, "durMs": 5, "args": [shape(&["email", "name"])] },
            { "traceId": "t", "spanId": "b", "parentId": "a", "name": "handler", "file": "x.js", "t0": 2, "durMs": 2, "args": [shape(&["name"])] },
        ]);
        let replies = exchange(&[
            json!({ "v": 1, "id": 1, "method": "hello", "params": {} }),
            json!({ "v": 1, "id": 2, "method": "runtime.dataflow", "params": { "spans": spans, "base": spans } }),
            json!({ "v": 1, "id": 3, "method": "runtime.dataflow", "params": { "spans": spans } }),
            json!({ "v": 1, "id": 4, "method": "runtime.dataflow", "params": { "spans": spans, "base": 5 } }),
        ]);
        let by_id = |id: u64| replies.iter().find(|r| r["id"] == id).unwrap();
        assert!(by_id(1)["result"]["capabilities"].to_string().contains("runtime.dataflow"));
        assert_eq!(by_id(3)["result"]["first"]["path"], "arg0.email");
        assert_eq!(by_id(3)["result"]["first"]["kind"], "disappeared");
        assert_eq!(by_id(2)["result"]["stats"]["spans"], 2);
        assert!(by_id(4).get("error").is_some());
    }
}
