//! `inspect.watch`: report the shape of live variables at chosen lines of a Node process started with `--inspect`,
//! without ever pausing it. The work is in the `eib-inspector` crate.
use crate::{Call, HandlerResult};
use eib_inspector::{WatchErrorKind, WatchRequest};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::json;

pub fn watch(call: &Call) -> HandlerResult {
    let req = WatchRequest::from_json(call.params).map_err(|m| ErrorBody::new(ErrorCode::InvalidParams, m))?;
    let result = eib_inspector::watch(
        &req,
        &|| call.cancelled(),
        &mut |h| {
            call.progress(json!({ "kind": "hit", "point": h.point, "file": h.file, "line": h.line, "name": h.name, "t": h.t, "fn": h.fn_name, "captures": h.captures }));
        },
        &mut |placed, resolved| call.progress(json!({ "kind": "ready", "placed": placed, "resolved": resolved })),
    );
    match result {
        Ok(r) => Ok(json!({
            "hits": r.hits,
            "dropped": r.dropped,
            "resumed": r.resumed,
            "points": r.points.iter().map(|p| json!({ "file": p.file, "line": p.line, "resolved": p.resolved, "typeOnly": p.type_only })).collect::<Vec<_>>(),
            "stats": { "ms": r.ms, "removedBreakpoints": r.removed },
        })),
        Err(e) => Err(match e.kind {
            WatchErrorKind::Cancelled => ErrorBody::new(ErrorCode::Cancelled, e.message),
            WatchErrorKind::NoMatch => ErrorBody::new(ErrorCode::InvalidParams, e.message),
            WatchErrorKind::Unavailable => ErrorBody::new(ErrorCode::Internal, e.message),
        }),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Cursor, Write};
    use std::process::{Command, Stdio};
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
        crate::run(Cursor::new(input.into_bytes()), Box::new(Shared(out.clone())), false);
        let text = String::from_utf8(out.lock().unwrap().clone()).unwrap();
        text.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    #[test]
    fn invalid_params_and_capability() {
        let replies = exchange(&[
            json!({ "v": 1, "id": 1, "method": "hello", "params": {} }),
            json!({ "v": 1, "id": 2, "method": "inspect.watch", "params": { "host": "10.0.0.5", "points": [{ "file": "a.js", "line": 1 }] } }),
            json!({ "v": 1, "id": 3, "method": "inspect.watch", "params": { "port": 1, "points": [{ "file": "a.js", "line": 1 }] } }),
        ]);
        let by_id = |id: u64| replies.iter().find(|r| r["id"] == id && r.get("ok").is_some()).unwrap();
        assert!(by_id(1)["result"]["capabilities"].to_string().contains("inspect.watch"));
        assert!(by_id(2)["error"]["message"].as_str().unwrap().contains("loopback"));
        assert!(by_id(3)["error"]["message"].as_str().unwrap().contains("nothing is listening"));
    }

    // Line 6 (the return) is inside `handle`, where `order`, `total`, `note`, `password` and `n` are in scope.
    const APP: &str = "\
const iterations = 120;
function handle(order, n) {
  const total = order.items.length;
  const note = 'hello';
  const password = 'hunter2hunter2';
  return total + n + note.length + password.length;
}
let i = 0;
const timer = setInterval(() => {
  handle({ items: [1, 2, 3], customer: 'x' }, i);
  i += 1;
  if (i === iterations) { clearInterval(timer); console.log('iterations ' + i); }
}, 25);
console.log('ready');
";

    /// Starts `node --inspect=0` on a tiny app and returns the child, its inspector port and a reader of its stdout.
    /// `None` when node is missing or the inspector cannot bind, so the test skips instead of failing.
    fn start_app(path: &std::path::Path) -> Option<(std::process::Child, u16, BufReader<std::process::ChildStdout>)> {
        let mut child = Command::new("node").arg("--inspect=0").arg(path).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
        let mut err = BufReader::new(child.stderr.take()?);
        let mut line = String::new();
        let mut port = None;
        for _ in 0..20 {
            line.clear();
            if err.read_line(&mut line).ok()? == 0 {
                break;
            }
            if let Some(rest) = line.split("ws://127.0.0.1:").nth(1) {
                port = rest.split('/').next().and_then(|p| p.parse::<u16>().ok());
                break;
            }
        }
        let Some(port) = port else {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        };
        // Keep draining stderr so the child never blocks on a full pipe.
        std::thread::spawn(move || {
            let mut sink = String::new();
            while err.read_line(&mut sink).map(|n| n > 0).unwrap_or(false) {
                sink.clear();
            }
        });
        let out = BufReader::new(child.stdout.take()?);
        Some((child, port, out))
    }

    #[test]
    fn watches_a_live_node_process_without_pausing_it() {
        let dir = std::env::temp_dir().join(format!("eib-inspect-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app.js");
        std::fs::write(&file, APP).unwrap();
        let Some((mut child, port, mut stdout)) = start_app(&file) else {
            eprintln!("skipped: `node --inspect` is not available here");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let mut first = String::new();
        stdout.read_line(&mut first).unwrap();
        assert_eq!(first.trim(), "ready");

        let replies = exchange(&[json!({
            "v": 1, "id": 7, "method": "inspect.watch",
            "params": { "port": port, "durationMs": 1500, "points": [{ "file": "app.js", "line": 6, "capture": ["order", "total", "note", "password", "n"], "name": "handle" }] }
        })]);

        let mut rest = String::new();
        let mut line = String::new();
        // The app finishes by itself and reports every iteration: it was never held up by the watch.
        while stdout.read_line(&mut line).unwrap() > 0 {
            rest.push_str(&line);
            line.clear();
        }
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(rest.trim(), "iterations 120", "the app's output must be unchanged");

        let done = replies.iter().find(|r| r["id"] == 7 && r.get("ok").is_some()).unwrap();
        assert_eq!(done["ok"], true, "{done}");
        let r = &done["result"];
        assert_eq!(r["resumed"], 0, "the target must never pause");
        assert_eq!(r["points"][0]["resolved"], true);
        assert_eq!(r["points"][0]["typeOnly"], json!(["password"]));
        assert_eq!(r["stats"]["removedBreakpoints"], 1, "every breakpoint is removed afterwards");
        assert!(r["hits"].as_u64().unwrap() >= 20, "{r}");

        assert!(replies.iter().any(|r| r["event"] == "progress" && r["data"]["kind"] == "ready" && r["data"]["placed"] == 1), "the watch says when its tracepoints are set");
        let hits: Vec<&Value> = replies.iter().filter(|r| r["event"] == "progress" && r["data"]["kind"] == "hit").collect();
        assert_eq!(hits.len() as u64, r["hits"].as_u64().unwrap());
        let d = &hits[0]["data"];
        assert_eq!((d["point"].as_u64(), d["line"].as_u64(), d["name"].as_str()), (Some(0), Some(6), Some("handle")));
        assert_eq!(d["fn"], "handle");
        assert_eq!(d["captures"]["order"], json!({ "t": "object", "n": 2, "keys": ["items", "customer"] }));
        assert_eq!(d["captures"]["total"], json!({ "t": "number" }));
        assert_eq!(d["captures"]["note"], json!({ "t": "string", "n": 5 }));
        assert_eq!(d["captures"]["n"], json!({ "t": "number" }));
        assert_eq!(d["captures"]["password"], json!({ "t": "string", "redacted": true }), "a secret is seen by type only");
        assert!(d["t"].as_u64().unwrap() > 1_600_000_000_000);
        assert!(!d.to_string().contains("hunter2") && !d.to_string().contains("hello"), "no values by default");
    }
}
