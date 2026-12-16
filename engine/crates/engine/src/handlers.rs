//! Method table. `Quick` methods answer on the reader thread; `Long` methods get their own thread and can be cancelled.
use crate::{Call, HandlerResult, State};
use eib_protocol::{ErrorBody, ErrorCode, Id, PROTOCOL_VERSION};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub enum Kind {
    Quick,
    Long,
    Unknown,
}

pub fn kind(method: &str, diagnostics: bool) -> Kind {
    match method {
        "hello" | "health" | "cancel" => Kind::Quick,
        // Diagnostics exist so the protocol (timeouts, cancellation, progress, panic isolation) can be tested against
        // the real process. They are not reachable unless the process was started with EXPLAIN_ENGINE_DIAGNOSTICS=1.
        "index.parse" | "kg.extract" | "kg.resolve" | "csharp.resolve" | "runtime.analyze" | "runtime.diff" | "runtime.dataflow" | "inspect.watch" | "plan.tracepoints" | "redact.text" | "redact.net" | "redact.keys" => Kind::Long,
        "diag.sleep" if diagnostics => Kind::Long,
        "diag.panic" if diagnostics => Kind::Quick,
        _ => Kind::Unknown,
    }
}

pub fn run(method: &str, call: &Call, state: &State) -> HandlerResult {
    match method {
        "hello" => hello(call, state),
        "health" => Ok(json!({
            "status": "ok",
            "pid": std::process::id(),
            "uptimeMs": state.started.elapsed().as_millis() as u64,
            "inFlight": crate::lock(&state.in_flight).len(),
        })),
        "cancel" => cancel(call, state),
        "index.parse" => crate::index::parse(call),
        "kg.extract" => crate::knowledge::extract(call),
        "kg.resolve" => crate::knowledge::resolve(call),
        "csharp.resolve" => crate::csharp::resolve(call),
        "plan.tracepoints" => crate::plan::tracepoints(call),
        "runtime.analyze" => crate::runtime::analyze(call),
        "runtime.diff" => crate::runtime::diff(call),
        "runtime.dataflow" => crate::runtime::dataflow(call),
        "redact.text" => crate::redact::text(call),
        "redact.net" => crate::redact::net(call),
        "redact.keys" => crate::redact::keys(call),
        "inspect.watch" => crate::inspect::watch(call),
        "diag.sleep" => sleep(call),
        "diag.panic" => panic!("diag.panic was requested"),
        other => Err(ErrorBody::new(ErrorCode::UnknownMethod, format!("unknown method \"{other}\""))),
    }
}

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

fn hello(call: &Call, state: &State) -> HandlerResult {
    // The client may list the protocol versions it can speak; refuse early and clearly if ours is not among them.
    if let Some(list) = call.params.get("protocols") {
        let ok = list.as_array().is_some_and(|a| a.iter().any(|v| v.as_u64() == Some(u64::from(PROTOCOL_VERSION))));
        if !ok {
            return Err(ErrorBody::new(
                ErrorCode::UnsupportedVersion,
                format!("this engine speaks protocol {PROTOCOL_VERSION} only; the client offered {list}"),
            ));
        }
    }
    let mut capabilities = vec!["hello", "health", "cancel", "shutdown", "progress", "index.parse", "kg.extract", "kg.resolve", "csharp.resolve", "runtime.analyze", "runtime.diff", "runtime.dataflow", "inspect.watch", "plan.tracepoints", "redact.text", "redact.net", "redact.keys"];
    if state.diagnostics {
        capabilities.extend(["diag.sleep", "diag.panic"]);
    }
    Ok(json!({
        "engine": { "name": crate::ENGINE_NAME, "version": crate::ENGINE_VERSION },
        "protocol": PROTOCOL_VERSION,
        "pid": std::process::id(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "capabilities": capabilities,
    }))
}

fn cancel(call: &Call, state: &State) -> HandlerResult {
    let target = call.params.get("target").ok_or_else(|| invalid("\"target\" (the id of the request to cancel) is required"))?;
    let target: Id = serde_json::from_value(target.clone()).map_err(|_| invalid("\"target\" must be an integer or a string"))?;
    // false is not an error: the request may have finished a moment before the cancel arrived.
    let found = match crate::lock(&state.in_flight).get(&target) {
        Some(token) => {
            token.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    };
    Ok(json!({ "cancelled": found }))
}

fn sleep(call: &Call) -> HandlerResult {
    let ms = call.params.get("ms").and_then(Value::as_u64).ok_or_else(|| invalid("\"ms\" (a whole number) is required"))?;
    if ms > 600_000 {
        return Err(invalid("\"ms\" is limited to 600000"));
    }
    let start = Instant::now();
    let total = Duration::from_millis(ms);
    let mut last_report = Instant::now();
    while start.elapsed() < total {
        if call.cancelled() {
            return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
        }
        std::thread::sleep(Duration::from_millis(5).min(total.saturating_sub(start.elapsed())));
        if last_report.elapsed() >= Duration::from_millis(100) {
            call.progress(json!({ "elapsedMs": start.elapsed().as_millis() as u64, "totalMs": ms }));
            last_report = Instant::now();
        }
    }
    Ok(json!({ "sleptMs": start.elapsed().as_millis() as u64 }))
}
