//! `index.parse`: parse many files in parallel with tree-sitter and STREAM the results.
//!
//! Memory is bounded: files are read one at a time per worker and results leave in batches of 100 as `files` events, so a
//! 100,000-file project never exists as one JSON document (in the engine or in Node). The caller names files relative to
//! a root; every path is checked to stay inside that root after symlinks are resolved, and secret-looking files are never read.
use crate::{Call, HandlerResult};
use eib_indexer::{index_source, FileIndex, Parsers};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Instant;

const BATCH: usize = 100;
const MAX_PATHS: usize = 500_000;
const DEFAULT_MAX_BYTES: u64 = 1_000_000;
const HARD_MAX_BYTES: u64 = 16_000_000;

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

/// A file name that must never be read, whatever the caller asks (the caller filters too; this is the second lock).
pub(crate) fn is_secret_name(rel: &str) -> bool {
    let name = rel.rsplit(['/', '\\']).next().unwrap_or(rel).to_ascii_lowercase();
    name.starts_with(".env")
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".crt", ".cer"].iter().any(|e| name.ends_with(e))
        || name.starts_with("id_rsa") || name.starts_with("id_dsa") || name.starts_with("id_ed25519")
        || name.contains("credentials") || name == ".npmrc" || name == ".netrc" || name == ".pypirc"
}

pub(crate) fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.contains('\0') || Path::new(rel).is_absolute() || rel.starts_with('/') || rel.starts_with('\\') {
        return Err("not a relative path".into());
    }
    if rel.split(['/', '\\']).any(|c| c == "..") {
        return Err("path leaves the root".into());
    }
    let real = std::fs::canonicalize(root.join(rel)).map_err(|e| format!("cannot read ({})", e.kind()))?;
    if !real.starts_with(root) {
        return Err("path leaves the root (symlink)".into());
    }
    Ok(real)
}

enum Outcome {
    File(Box<FileIndex>, u64),
    Skipped(String, String),
}

fn process(parsers: &mut Parsers, root: &Path, rel: &str, max_bytes: u64) -> Outcome {
    let skip = |why: &str| Outcome::Skipped(rel.to_string(), why.to_string());
    if is_secret_name(rel) { return skip("secret file"); }
    let path = match resolve_inside(root, rel) { Ok(p) => p, Err(e) => return skip(&e) };
    let meta = match std::fs::metadata(&path) { Ok(m) if m.is_file() => m, Ok(_) => return skip("not a file"), Err(e) => return skip(&format!("cannot read ({})", e.kind())) };
    if meta.len() > max_bytes { return skip("too large"); }
    let bytes = match std::fs::read(&path) { Ok(b) => b, Err(e) => return skip(&format!("cannot read ({})", e.kind())) };
    if bytes[..bytes.len().min(8000)].contains(&0) { return skip("binary"); }
    let key = rel.replace('\\', "/");
    match index_source(parsers, &key, &bytes) {
        Some(f) => Outcome::File(Box::new(f), bytes.len() as u64),
        None => skip("unsupported language"),
    }
}

pub fn parse(call: &Call) -> HandlerResult {
    let started = Instant::now();
    let root = call.params.get("root").and_then(Value::as_str).ok_or_else(|| invalid("\"root\" (the project folder) is required"))?;
    let root = std::fs::canonicalize(root).map_err(|e| invalid(format!("\"root\" cannot be used ({})", e.kind())))?;
    if !root.is_dir() { return Err(invalid("\"root\" is not a folder")); }
    let paths: Vec<String> = call.params.get("paths").and_then(Value::as_array)
        .ok_or_else(|| invalid("\"paths\" (an array of relative file paths) is required"))?
        .iter().map(|v| v.as_str().map(str::to_string).ok_or_else(|| invalid("every path must be a string"))).collect::<Result<_, _>>()?;
    if paths.len() > MAX_PATHS { return Err(invalid(format!("at most {MAX_PATHS} paths per request"))); }
    let max_bytes = call.params.get("maxBytes").and_then(Value::as_u64).unwrap_or(DEFAULT_MAX_BYTES).min(HARD_MAX_BYTES);
    let threads = call.params.get("threads").and_then(Value::as_u64).map(|t| t as usize)
        .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2)).clamp(1, 16).min(paths.len().max(1));

    let total = paths.len();
    let next = AtomicUsize::new(0);
    let (tx, rx) = mpsc::channel::<Outcome>();
    let mut done = 0usize;
    let mut bytes_total = 0u64;
    let mut files = 0usize;
    let mut skipped: Vec<Value> = Vec::new();
    let mut skipped_count = 0usize;
    let mut batch: Vec<FileIndex> = Vec::with_capacity(BATCH);
    let flush = |batch: &mut Vec<FileIndex>, done: usize| {
        if batch.is_empty() { return; }
        let out: Vec<Value> = batch.drain(..).map(|f| serde_json::to_value(f).unwrap_or(Value::Null)).collect();
        call.progress(json!({ "kind": "files", "files": out, "done": done, "total": total }));
    };

    std::thread::scope(|s| {
        for _ in 0..threads {
            let tx = tx.clone();
            let (paths, next, root) = (&paths, &next, &root);
            s.spawn(move || {
                let mut parsers = Parsers::default();
                loop {
                    if call.cancelled() { break; }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= paths.len() { break; }
                    if tx.send(process(&mut parsers, root, &paths[i], max_bytes)).is_err() { break; }
                }
            });
        }
        drop(tx);
        for outcome in rx {
            done += 1;
            match outcome {
                Outcome::File(f, n) => { files += 1; bytes_total += n; batch.push(*f); if batch.len() >= BATCH { flush(&mut batch, done); } }
                Outcome::Skipped(p, why) => { skipped_count += 1; if skipped.len() < 200 { skipped.push(json!({ "path": p, "reason": why })); } }
            }
        }
    });
    flush(&mut batch, done);
    if call.cancelled() { return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled")); }
    Ok(json!({ "stats": { "files": files, "skipped": skipped_count, "bytes": bytes_total, "ms": started.elapsed().as_millis() as u64, "threads": threads }, "skipped": skipped }))
}
