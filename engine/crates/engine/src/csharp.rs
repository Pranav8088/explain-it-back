//! `csharp.resolve`: which definition each member call in a C# project reaches, through declared types and
//! dependency-injection registrations (see eib_indexer::csharp). Same safety rules as `index.parse`: the caller names
//! files relative to a root, every path must stay inside it (symlinks resolved), secret-looking files are never read.
use crate::index::{is_secret_name, resolve_inside};
use crate::{Call, HandlerResult};
use eib_indexer::csharp::{self, CsFacts};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

const MAX_PATHS: usize = 200_000;
const MAX_BYTES: u64 = 2_000_000;
const MAX_EDGES: usize = 200_000;

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

pub fn resolve(call: &Call) -> HandlerResult {
    let started = Instant::now();
    let root = call.params.get("root").and_then(Value::as_str).ok_or_else(|| invalid("\"root\" (the project folder) is required"))?;
    let root = std::fs::canonicalize(root).map_err(|e| invalid(format!("\"root\" cannot be used ({})", e.kind())))?;
    if !root.is_dir() {
        return Err(invalid("\"root\" is not a folder"));
    }
    let paths: Vec<String> = call
        .params
        .get("paths")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("\"paths\" (an array of relative file paths) is required"))?
        .iter()
        .map(|v| v.as_str().map(str::to_string).ok_or_else(|| invalid("every path must be a string")))
        .collect::<Result<_, _>>()?;
    if paths.len() > MAX_PATHS {
        return Err(invalid(format!("at most {MAX_PATHS} paths per request")));
    }
    let paths: Vec<String> = paths.into_iter().filter(|p| p.to_ascii_lowercase().ends_with(".cs")).collect();
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 8).min(paths.len().max(1));

    let next = AtomicUsize::new(0);
    let parsed: Mutex<Vec<(String, CsFacts)>> = Mutex::new(Vec::new());
    let skipped = AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| {
                let mut parser = csharp::parser();
                loop {
                    if call.cancelled() {
                        break;
                    }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(rel) = paths.get(i) else { break };
                    let key = rel.replace('\\', "/");
                    let read = (|| {
                        if is_secret_name(rel) {
                            return None;
                        }
                        let path = resolve_inside(&root, rel).ok()?;
                        let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file() && m.len() <= MAX_BYTES)?;
                        let _ = meta;
                        std::fs::read(&path).ok()
                    })();
                    match read.and_then(|b| csharp::extract(&mut parser, &b)) {
                        Some(f) => crate::lock(&parsed).push((key, f)),
                        None => {
                            skipped.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            });
        }
    });
    if call.cancelled() {
        return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
    }
    let mut files = parsed.into_inner().unwrap_or_else(|e| e.into_inner());
    files.sort_by(|a, b| a.0.cmp(&b.0)); // deterministic output whatever the thread timing
    let mut edges = csharp::resolve(&files);
    let truncated = edges.len() > MAX_EDGES;
    edges.truncate(MAX_EDGES);
    let types: usize = files.iter().map(|(_, f)| f.types.len()).sum();
    let registrations: usize = files.iter().map(|(_, f)| f.registrations.len()).sum();
    Ok(json!({
        "edges": edges,
        "truncated": truncated,
        "stats": { "files": files.len(), "skipped": skipped.load(Ordering::Relaxed), "types": types, "registrations": registrations, "edges": edges.len(), "ms": started.elapsed().as_millis() as u64 },
    }))
}
