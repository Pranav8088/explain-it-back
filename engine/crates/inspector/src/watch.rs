//! `watch`: set the never-pausing breakpoints, relay what they report, always clean up.
use crate::cdp::{self, Cdp};
use crate::condition::{build_condition, clean_file, is_identifier, is_sensitive_name, url_regex};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_POINTS: usize = 8;
const MAX_CAPTURES: usize = 16;
const DEFAULT_PORT: u16 = 9229;
const DEFAULT_DURATION_MS: u64 = 30_000;
const MAX_DURATION_MS: u64 = 300_000;
const DEFAULT_MAX_HITS: u64 = 500;
const MAX_MAX_HITS: u64 = 5_000;
/// Hits per point per second that are relayed; the rest are counted as dropped.
pub const MAX_HITS_PER_SECOND: u32 = 200;
/// How long to wait for a breakpoint to bind when its script has not been seen yet.
const RESOLVE_GRACE: Duration = Duration::from_millis(500);
const MAX_HIT_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Point {
    pub file: String,
    pub line: u32,
    pub name: Option<String>,
    pub capture: Vec<String>,
    /// Names that look secret or personal: still observed, but only as `{t, redacted: true}` (type only).
    pub type_only: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct WatchRequest {
    pub host: String,
    pub port: u16,
    pub points: Vec<Point>,
    pub duration: Duration,
    pub max_hits: u64,
    pub values: bool,
}

impl WatchRequest {
    pub fn from_json(p: &Value) -> Result<WatchRequest, String> {
        let host = p.get("host").and_then(Value::as_str).unwrap_or("127.0.0.1");
        if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
            return Err("\"host\" must be a loopback address (127.0.0.1, localhost or ::1); remote inspectors are not supported".into());
        }
        let port = match p.get("port") {
            None | Some(Value::Null) => DEFAULT_PORT,
            Some(v) => v.as_u64().filter(|n| (1..=65535).contains(n)).ok_or("\"port\" must be a whole number from 1 to 65535")? as u16,
        };
        let raw = p.get("points").and_then(Value::as_array).ok_or("\"points\" (an array of {file, line, capture}) is required")?;
        if raw.is_empty() || raw.len() > MAX_POINTS {
            return Err(format!("\"points\" needs between 1 and {MAX_POINTS} entries"));
        }
        let mut points = Vec::new();
        for (i, r) in raw.iter().enumerate() {
            let file = r.get("file").and_then(Value::as_str).and_then(clean_file).ok_or_else(|| format!("points[{i}].file must be a project-relative path"))?;
            let line = r.get("line").and_then(Value::as_u64).filter(|n| (1..=10_000_000).contains(n)).ok_or_else(|| format!("points[{i}].line must be a whole number >= 1"))? as u32;
            let names = match r.get("capture") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => v.as_array().ok_or_else(|| format!("points[{i}].capture must be an array of variable names"))?.clone(),
            };
            if names.len() > MAX_CAPTURES {
                return Err(format!("points[{i}].capture is limited to {MAX_CAPTURES} names"));
            }
            // `typeOnly` is an explicit list of names to observe by type only; names that look sensitive join it automatically.
            let explicit = match r.get("typeOnly") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => v.as_array().ok_or_else(|| format!("points[{i}].typeOnly must be an array of variable names"))?.clone(),
            };
            if names.len() + explicit.len() > MAX_CAPTURES {
                return Err(format!("points[{i}].capture and typeOnly are limited to {MAX_CAPTURES} names together"));
            }
            let (mut capture, mut type_only) = (Vec::new(), Vec::new());
            for (n, forced) in names.iter().map(|n| (n, false)).chain(explicit.iter().map(|n| (n, true))) {
                let n = n.as_str().filter(|s| is_identifier(s)).ok_or_else(|| format!("points[{i}].capture entries must be plain identifiers"))?;
                if forced || is_sensitive_name(n) {
                    if !type_only.iter().any(|c| c == n) {
                        type_only.push(n.to_string());
                    }
                } else if !capture.iter().any(|c| c == n) {
                    capture.push(n.to_string());
                }
            }
            let name = r.get("name").and_then(Value::as_str).map(|s| s.chars().filter(|c| !c.is_control()).take(80).collect());
            points.push(Point { file, line, name, capture, type_only });
        }
        let bounded = |key: &str, default: u64, max: u64| -> Result<u64, String> {
            match p.get(key) {
                None | Some(Value::Null) => Ok(default),
                Some(v) => v.as_u64().filter(|n| *n >= 1).map(|n| n.min(max)).ok_or_else(|| format!("\"{key}\" must be a positive whole number")),
            }
        };
        Ok(WatchRequest {
            host: host.to_string(),
            port,
            points,
            duration: Duration::from_millis(bounded("durationMs", DEFAULT_DURATION_MS, MAX_DURATION_MS)?),
            max_hits: bounded("maxHits", DEFAULT_MAX_HITS, MAX_MAX_HITS)?,
            values: p.get("values").and_then(Value::as_bool).unwrap_or(false),
        })
    }
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub point: usize,
    pub file: String,
    pub line: u32,
    pub name: Option<String>,
    /// Epoch milliseconds.
    pub t: u64,
    pub fn_name: Option<String>,
    pub captures: Value,
}

#[derive(Debug, Clone)]
pub struct PointResult {
    pub file: String,
    pub line: u32,
    pub resolved: bool,
    pub type_only: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct WatchResult {
    pub hits: u64,
    pub dropped: u64,
    pub resumed: u64,
    pub points: Vec<PointResult>,
    pub removed: usize,
    pub ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WatchErrorKind {
    /// Could not reach the inspector, or the connection broke.
    Unavailable,
    /// None of the points matched a loaded script.
    NoMatch,
    Cancelled,
}

#[derive(Debug)]
pub struct WatchError {
    pub kind: WatchErrorKind,
    pub message: String,
}

fn unavailable(message: impl Into<String>) -> WatchError {
    WatchError { kind: WatchErrorKind::Unavailable, message: message.into() }
}

/// At most `MAX_HITS_PER_SECOND` hits per point per one-second window.
#[derive(Default)]
pub struct RateLimiter {
    windows: HashMap<usize, (u64, u32)>,
}

impl RateLimiter {
    pub fn allow(&mut self, point: usize, now_ms: u64) -> bool {
        let w = self.windows.entry(point).or_insert((now_ms, 0));
        if now_ms.saturating_sub(w.0) >= 1000 {
            *w = (now_ms, 0);
        }
        if w.1 >= MAX_HITS_PER_SECOND {
            return false;
        }
        w.1 += 1;
        true
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Turns a `Runtime.consoleAPICalled` event into a hit, or `None` if it is not one of ours or is malformed.
fn parse_hit(event: &Value, req: &WatchRequest) -> Option<Hit> {
    let params = event.get("params")?;
    let args = params.get("args")?.as_array()?;
    if args.first()?.get("value")?.as_str()? != "__eib_hit" {
        return None;
    }
    let payload = args.get(1)?.get("value")?.as_str()?;
    if payload.len() > MAX_HIT_BYTES {
        return None;
    }
    let v: Value = serde_json::from_str(payload).ok()?;
    let point = v.get("p")?.as_u64()? as usize;
    let spec = req.points.get(point)?;
    // Only the names that were asked for are relayed, whatever the page reports. A type-only name is relayed as
    // `{t, redacted: true}` and nothing else, even if the page said more.
    let mut captures = Map::new();
    if let Some(c) = v.get("c").and_then(Value::as_object) {
        for name in &spec.capture {
            if let Some(shape) = c.get(name) {
                captures.insert(name.clone(), shape.clone());
            }
        }
        for name in &spec.type_only {
            if let Some(t) = c.get(name).and_then(|s| s.get("t")).and_then(Value::as_str).filter(|t| t.len() <= 16 && t.chars().all(|c| c.is_ascii_lowercase())) {
                captures.insert(name.clone(), json!({ "t": t, "redacted": true }));
            }
        }
    }
    let fn_name = v.get("fn").and_then(Value::as_str).map(|s| s.chars().take(80).collect());
    let t = params.get("timestamp").and_then(Value::as_f64).map(|t| t as u64).filter(|t| *t > 0).unwrap_or_else(epoch_ms);
    Some(Hit { point, file: spec.file.clone(), line: spec.line, name: spec.name.clone(), t, fn_name, captures: Value::Object(captures) })
}

/// `on_ready(placed, resolved)` runs once the tracepoints are set in the target (a request that arrives after this is observed).
pub fn watch(
    req: &WatchRequest,
    cancelled: &dyn Fn() -> bool,
    on_hit: &mut dyn FnMut(&Hit),
    on_ready: &mut dyn FnMut(usize, usize),
) -> Result<WatchResult, WatchError> {
    let started = Instant::now();
    let target = cdp::find_target(&req.host, req.port).map_err(unavailable)?;
    let mut cdp = Cdp::open(&req.host, req.port, &target).map_err(unavailable)?;
    let mut ids: Vec<Option<String>> = vec![None; req.points.len()];
    let mut resolved = vec![false; req.points.len()];
    let outcome = run(&mut cdp, req, cancelled, on_hit, on_ready, &mut ids, &mut resolved, started);
    // Cleanup runs whatever happened above.
    let mut removed = 0;
    for id in ids.iter().flatten() {
        if cdp.call("Debugger.removeBreakpoint", json!({ "breakpointId": id })).is_ok() {
            removed += 1;
        }
    }
    let _ = cdp.call("Runtime.discardConsoleEntries", json!({}));
    let _ = cdp.call("Debugger.disable", json!({}));
    let _ = cdp.call("Runtime.disable", json!({}));
    cdp.close();
    let (hits, dropped, resumed) = outcome?;
    Ok(WatchResult {
        hits,
        dropped,
        resumed,
        points: req
            .points
            .iter()
            .zip(&resolved)
            .map(|(p, r)| PointResult { file: p.file.clone(), line: p.line, resolved: *r, type_only: p.type_only.clone() })
            .collect(),
        removed,
        ms: started.elapsed().as_millis() as u64,
    })
}

fn run(
    cdp: &mut Cdp,
    req: &WatchRequest,
    cancelled: &dyn Fn() -> bool,
    on_hit: &mut dyn FnMut(&Hit),
    on_ready: &mut dyn FnMut(usize, usize),
    ids: &mut [Option<String>],
    resolved: &mut [bool],
    started: Instant,
) -> Result<(u64, u64, u64), WatchError> {
    cdp.call("Runtime.enable", json!({})).map_err(unavailable)?;
    // Hits from an earlier watch are replayed on enable; drop them and empty the buffer for the next one.
    cdp.clear_events();
    let _ = cdp.call("Runtime.discardConsoleEntries", json!({}));
    cdp.clear_events();
    cdp.call("Debugger.enable", json!({})).map_err(unavailable)?;
    for (i, p) in req.points.iter().enumerate() {
        let r = cdp
            .call(
                "Debugger.setBreakpointByUrl",
                json!({ "lineNumber": p.line - 1, "urlRegex": url_regex(&p.file), "condition": build_condition(i, &p.capture, &p.type_only, req.values) }),
            )
            .map_err(unavailable)?;
        ids[i] = r.get("breakpointId").and_then(Value::as_str).map(str::to_string);
        resolved[i] = r.get("locations").and_then(Value::as_array).is_some_and(|l| !l.is_empty());
    }
    on_ready(ids.iter().flatten().count(), resolved.iter().filter(|r| **r).count());
    // A script that is not loaded yet binds later; give such breakpoints a moment before declaring no match.
    let grace_end = Instant::now() + RESOLVE_GRACE;
    let (mut hits, mut dropped, mut resumed) = (0u64, 0u64, 0u64);
    let mut limiter = RateLimiter::default();
    let mut grace_over = false;
    loop {
        if cancelled() {
            return Err(WatchError { kind: WatchErrorKind::Cancelled, message: "the request was cancelled".into() });
        }
        if started.elapsed() >= req.duration || hits >= req.max_hits {
            break;
        }
        if !grace_over && Instant::now() >= grace_end {
            grace_over = true;
            if !resolved.iter().any(|r| *r) {
                let list: Vec<String> = req.points.iter().map(|p| format!("{}:{}", p.file, p.line)).collect();
                return Err(WatchError {
                    kind: WatchErrorKind::NoMatch,
                    message: format!("none of the points matched a loaded script ({}); check the paths and that the code has been loaded by the process", list.join(", ")),
                });
            }
        }
        let event = match cdp.next_event() {
            Ok(Some(e)) => e,
            Ok(None) => continue,
            Err(()) => return Err(unavailable("the inspector connection closed (did the process exit?)")),
        };
        match event.get("method").and_then(Value::as_str) {
            Some("Debugger.breakpointResolved") => {
                let id = event.pointer("/params/breakpointId").and_then(Value::as_str);
                for (i, mine) in ids.iter().enumerate() {
                    if id.is_some() && mine.as_deref() == id {
                        resolved[i] = true;
                    }
                }
            }
            Some("Debugger.paused") => {
                // The conditions never pause the target; if it stopped anyway, let it go at once.
                let _ = cdp.send("Debugger.resume", json!({}));
                resumed += 1;
            }
            Some("Runtime.consoleAPICalled") => {
                let Some(hit) = parse_hit(&event, req) else { continue };
                if !limiter.allow(hit.point, epoch_ms()) {
                    dropped += 1;
                    continue;
                }
                hits += 1;
                on_hit(&hit);
            }
            _ => {}
        }
    }
    Ok((hits, dropped, resumed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(extra: Value) -> Result<WatchRequest, String> {
        let mut p = json!({ "points": [{ "file": "src/a.js", "line": 3, "capture": ["order", "password", "apiKey", "n"] }] });
        for (k, v) in extra.as_object().unwrap() {
            p[k] = v.clone();
        }
        WatchRequest::from_json(&p)
    }

    #[test]
    fn defaults_and_limits() {
        let r = req(json!({})).unwrap();
        assert_eq!((r.port, r.host.as_str(), r.max_hits, r.values), (9229, "127.0.0.1", 500, false));
        assert_eq!(r.duration, Duration::from_millis(30_000));
        let r = req(json!({ "durationMs": 99_999_999, "maxHits": 99_999 })).unwrap();
        assert_eq!((r.duration, r.max_hits), (Duration::from_millis(300_000), 5_000));
        assert!(req(json!({ "port": 0 })).is_err());
    }

    #[test]
    fn only_loopback_hosts_are_accepted() {
        for ok in ["127.0.0.1", "localhost", "::1"] {
            assert!(req(json!({ "host": ok })).is_ok());
        }
        for bad in ["0.0.0.0", "example.com", "192.168.1.5", "127.0.0.1:9229", "127.0.0.1/x", ""] {
            assert!(req(json!({ "host": bad })).unwrap_err().contains("loopback"), "{bad}");
        }
    }

    #[test]
    fn sensitive_names_are_kept_as_type_only() {
        let r = req(json!({})).unwrap();
        assert_eq!(r.points[0].capture, ["order", "n"]);
        assert_eq!(r.points[0].type_only, ["password", "apiKey"]);
        let r = req(json!({ "points": [{ "file": "a.js", "line": 1, "capture": ["a"], "typeOnly": ["b", "password"] }] })).unwrap();
        assert_eq!((r.points[0].capture.clone(), r.points[0].type_only.clone()), (vec!["a".to_string()], vec!["b".to_string(), "password".to_string()]));
    }

    #[test]
    fn bad_points_are_rejected() {
        let bad = |points: Value| WatchRequest::from_json(&json!({ "points": points })).is_err();
        assert!(bad(json!([])));
        assert!(bad(json!([{ "file": "a.js", "line": 0 }])));
        assert!(bad(json!([{ "file": "../a.js", "line": 1 }])));
        assert!(bad(json!([{ "file": "a.js", "line": 1, "capture": ["a'];x;//"] }])));
        assert!(bad(Value::Array((0..9).map(|_| json!({ "file": "a.js", "line": 1 })).collect())));
        assert!(!bad(json!([{ "file": "a.js", "line": 1 }])));
    }

    #[test]
    fn rate_limit_is_per_point_and_per_second() {
        let mut l = RateLimiter::default();
        let allowed = (0..300).filter(|_| l.allow(0, 1_000)).count();
        assert_eq!(allowed, MAX_HITS_PER_SECOND as usize);
        assert!(l.allow(1, 1_000), "another point has its own budget");
        assert!(!l.allow(0, 1_999));
        assert!(l.allow(0, 2_000), "a new window opens after a second");
    }

    #[test]
    fn hits_are_parsed_and_filtered_to_requested_names() {
        let r = req(json!({})).unwrap();
        let payload = json!({ "p": 0, "fn": "handle", "c": { "order": { "t": "object" }, "password": { "t": "string", "n": 14, "v": "hunter2hunter2" }, "n": { "t": "number" } } }).to_string();
        let ev = json!({ "method": "Runtime.consoleAPICalled", "params": { "timestamp": 1700000000000.0, "args": [{ "value": "__eib_hit" }, { "value": payload }] } });
        let h = parse_hit(&ev, &r).unwrap();
        assert_eq!((h.point, h.fn_name.as_deref(), h.t), (0, Some("handle"), 1_700_000_000_000));
        // The page tried to report more about the password (length, a value): only its type and `redacted` get through.
        assert_eq!(h.captures, json!({ "order": { "t": "object" }, "password": { "t": "string", "redacted": true }, "n": { "t": "number" } }));
        assert!(!h.captures.to_string().contains("hunter"));
        let other = json!({ "params": { "args": [{ "value": "hello" }] } });
        assert!(parse_hit(&other, &r).is_none());
        let bad_point = json!({ "params": { "args": [{ "value": "__eib_hit" }, { "value": "{\"p\":9,\"c\":{}}" }] } });
        assert!(parse_hit(&bad_point, &r).is_none());
    }

    #[test]
    fn nothing_listening_is_a_clear_error() {
        // Port 1 on loopback is never an inspector.
        let r = WatchRequest::from_json(&json!({ "port": 1, "points": [{ "file": "a.js", "line": 1 }] })).unwrap();
        let e = watch(&r, &|| false, &mut |_| {}, &mut |_, _| {}).unwrap_err();
        assert_eq!(e.kind, WatchErrorKind::Unavailable);
        assert!(e.message.contains("nothing is listening"), "{}", e.message);
    }
}
