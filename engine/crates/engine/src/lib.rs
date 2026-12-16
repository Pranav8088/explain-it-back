//! The engine core: reads requests, runs them (long ones on their own threads), supports cancellation and a
//! graceful shutdown, and never lets one bad request take the process down.
mod csharp;
mod handlers;
mod index;
mod inspect;
mod knowledge;
mod lines;
mod plan;
mod redact;
mod runtime;

pub use lines::{read_line_limited, LineRead};

use eib_protocol::{parse_request, ErrorBody, ErrorCode, Event, Id, Request, Response, MAX_LINE_BYTES};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

pub const ENGINE_NAME: &str = "explain-engine";
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Time given to in-flight work to finish on shutdown before it is cancelled.
const DEFAULT_GRACE_MS: u64 = 5_000;
/// After the grace period and a cancel, how long to wait for cancelled work to stop.
const CANCEL_WAIT_MS: u64 = 2_000;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding a lock must not wedge the engine: the data here is always left consistent.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub type CancelToken = Arc<AtomicBool>;

/// Serialised writes of whole lines. Several request threads share one stdout.
pub struct Sink {
    out: Mutex<Box<dyn Write + Send>>,
}

impl Sink {
    fn new(out: Box<dyn Write + Send>) -> Self {
        Sink { out: Mutex::new(out) }
    }
    fn line(&self, line: &str) {
        let mut out = lock(&self.out);
        // If the client is gone the next read returns EOF and the engine shuts down; nothing to do here.
        let _ = out.write_all(line.as_bytes()).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush());
    }
    pub fn response(&self, r: &Response) {
        self.line(&r.to_line());
    }
    pub fn event(&self, e: &Event) {
        self.line(&e.to_line());
    }
}

struct State {
    sink: Sink,
    started: Instant,
    in_flight: Mutex<HashMap<Id, CancelToken>>,
    idle: Condvar,
    shutting_down: AtomicBool,
    diagnostics: bool,
}

/// What a handler gets: its params, a cancellation flag to poll, and a way to report progress.
pub struct Call<'a> {
    pub id: &'a Id,
    pub params: &'a Value,
    cancel: &'a AtomicBool,
    sink: &'a Sink,
}

impl Call<'_> {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
    pub fn progress(&self, data: Value) {
        self.sink.event(&Event::new(self.id.clone(), "progress", data));
    }
}

pub type HandlerResult = Result<Value, ErrorBody>;

/// Runs the engine until the client sends `shutdown` or closes its input. Returns the process exit code.
pub fn run<R: BufRead>(mut input: R, output: Box<dyn Write + Send>, diagnostics: bool) -> i32 {
    let state = Arc::new(State {
        sink: Sink::new(output),
        started: Instant::now(),
        in_flight: Mutex::new(HashMap::new()),
        idle: Condvar::new(),
        shutting_down: AtomicBool::new(false),
        diagnostics,
    });
    let mut buf = Vec::new();
    let mut grace_ms = DEFAULT_GRACE_MS;
    loop {
        match read_line_limited(&mut input, &mut buf, MAX_LINE_BYTES) {
            Ok(LineRead::Eof) => break,
            Ok(LineRead::TooLong) => {
                state.sink.response(&Response::failure(
                    None,
                    ErrorBody::new(ErrorCode::TooLarge, format!("a request line is limited to {MAX_LINE_BYTES} bytes; it was skipped")),
                ));
                continue;
            }
            Ok(LineRead::Line) => {}
            Err(e) => {
                eprintln!("explain-engine: input error: {e}");
                break;
            }
        }
        let Ok(text) = std::str::from_utf8(&buf) else {
            state.sink.response(&Response::failure(None, ErrorBody::new(ErrorCode::BadRequest, "the request line is not valid UTF-8")));
            continue;
        };
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let req = match parse_request(text) {
            Ok(r) => r,
            Err((id, e)) => {
                state.sink.response(&Response::failure(id, e));
                continue;
            }
        };
        if state.shutting_down.load(Ordering::Relaxed) {
            state.sink.response(&Response::failure(Some(req.id), ErrorBody::new(ErrorCode::ShuttingDown, "the engine is shutting down")));
            continue;
        }
        if req.method == "shutdown" {
            grace_ms = req.params.get("graceMs").and_then(Value::as_u64).unwrap_or(DEFAULT_GRACE_MS).min(60_000);
            state.shutting_down.store(true, Ordering::Relaxed);
            state.sink.response(&Response::success(req.id, serde_json::json!({ "shuttingDown": true, "inFlight": lock(&state.in_flight).len() })));
            break;
        }
        dispatch(&state, req);
    }
    drain(&state, grace_ms);
    0
}

fn dispatch(state: &Arc<State>, req: Request) {
    match handlers::kind(&req.method, state.diagnostics) {
        handlers::Kind::Unknown => {
            state.sink.response(&Response::failure(Some(req.id), ErrorBody::new(ErrorCode::UnknownMethod, format!("unknown method \"{}\"", req.method))));
        }
        handlers::Kind::Quick => {
            // Quick methods run on the reader thread so they answer even when every worker is busy.
            let token = Arc::new(AtomicBool::new(false));
            let result = guarded(state, &req, &token);
            state.sink.response(&to_response(req.id, result));
        }
        handlers::Kind::Long => {
            let token: CancelToken = Arc::new(AtomicBool::new(false));
            {
                let mut map = lock(&state.in_flight);
                if map.contains_key(&req.id) {
                    drop(map);
                    state.sink.response(&Response::failure(Some(req.id), ErrorBody::new(ErrorCode::InvalidParams, "a request with this id is already running")));
                    return;
                }
                map.insert(req.id.clone(), token.clone());
            }
            let state = Arc::clone(state);
            thread::spawn(move || {
                let result = guarded(&state, &req, &token);
                // Answer first, then unregister: shutdown waits for the map to empty, so the response is always written before
                // the process can exit. (`health` may therefore count a request whose response was just sent.)
                state.sink.response(&to_response(req.id.clone(), result));
                lock(&state.in_flight).remove(&req.id);
                state.idle.notify_all();
            });
        }
    }
}

fn to_response(id: Id, r: HandlerResult) -> Response {
    match r {
        Ok(v) => Response::success(id, v),
        Err(e) => Response::failure(Some(id), e),
    }
}

/// Runs a handler, turning a panic into an `internal` error instead of a dead process.
fn guarded(state: &Arc<State>, req: &Request, token: &CancelToken) -> HandlerResult {
    let call = Call { id: &req.id, params: &req.params, cancel: token, sink: &state.sink };
    let outcome = catch_unwind(AssertUnwindSafe(|| handlers::run(&req.method, &call, state)));
    match outcome {
        Ok(r) => r,
        Err(payload) => {
            let what = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown panic".into());
            eprintln!("explain-engine: panic while handling \"{}\": {what}", req.method);
            Err(ErrorBody::new(ErrorCode::Internal, format!("the engine hit an internal error while handling \"{}\"; it is still running", req.method)))
        }
    }
}

/// Waits for in-flight work, cancels what is left after the grace period, and returns.
fn drain(state: &Arc<State>, grace_ms: u64) {
    let wait = |ms: u64| {
        let deadline = Instant::now() + Duration::from_millis(ms);
        let mut map = lock(&state.in_flight);
        while !map.is_empty() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            map = state.idle.wait_timeout(map, deadline - now).map(|(g, _)| g).unwrap_or_else(|e| e.into_inner().0);
        }
        map.is_empty()
    };
    if wait(grace_ms) {
        return;
    }
    for t in lock(&state.in_flight).values() {
        t.store(true, Ordering::Relaxed);
    }
    wait(CANCEL_WAIT_MS);
}
