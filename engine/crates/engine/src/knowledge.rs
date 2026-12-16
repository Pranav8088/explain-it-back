//! `kg.extract` and `kg.resolve`: the knowledge graph's fact extraction and reference resolution.
//!
//! `kg.extract {root, paths}` reads JavaScript, TypeScript, TSX and C# files, parses them with tree-sitter and STREAMS
//! per-file facts in batches (progress events), so a big repository is never one JSON document. Other languages are not
//! handled here: Node extracts them. Same path rules as `index.parse` (inside the root after symlinks, no secret files).
//!
//! `kg.resolve {files, entities, bindings, imported, routes, tables, deps, refs, csharp?}` turns the pending references
//! into resolutions with the rules and provenance labels of `src/knowledge/resolve.js`. With `csharp: {root, paths}` it also
//! reads the C# files' declared types and dependency-injection registrations (eib_indexer::csharp) so that
//! `_tokenService.GenerateToken()` reaches its implementation ("type-resolved").
use crate::index::{is_secret_name, resolve_inside};
use crate::{Call, HandlerResult};
use eib_indexer::csharp::{self, CsFacts};
use eib_knowledge::resolve::{Catalog, Ref, Resolver, TypeHints};
use eib_knowledge::{extract_facts, Parsers};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Instant;

const BATCH: usize = 50;
const MAX_PATHS: usize = 500_000;
const DEFAULT_MAX_BYTES: u64 = 2_000_000;
const HARD_MAX_BYTES: u64 = 16_000_000;

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

fn root_and_paths(call: &Call) -> Result<(PathBuf, Vec<String>), ErrorBody> {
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
    Ok((root, paths))
}

fn read_inside(root: &Path, rel: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    if is_secret_name(rel) {
        return Err("secret file".into());
    }
    let path = resolve_inside(root, rel)?;
    let meta = std::fs::metadata(&path).map_err(|e| format!("cannot read ({})", e.kind()))?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > max_bytes {
        return Err("too large".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("cannot read ({})", e.kind()))?;
    if bytes[..bytes.len().min(8000)].contains(&0) {
        return Err("binary".into());
    }
    Ok(bytes)
}

enum Outcome {
    Facts(Box<Value>),
    Skipped(String, String),
}

pub fn extract(call: &Call) -> HandlerResult {
    let started = Instant::now();
    let (root, paths) = root_and_paths(call)?;
    let max_bytes = call.params.get("maxBytes").and_then(Value::as_u64).unwrap_or(DEFAULT_MAX_BYTES).min(HARD_MAX_BYTES);
    let threads = call.params.get("threads").and_then(Value::as_u64).map(|t| t as usize)
        .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2)).clamp(1, 16).min(paths.len().max(1));
    let total = paths.len();
    let next = AtomicUsize::new(0);
    let (tx, rx) = mpsc::channel::<Outcome>();
    let (mut done, mut files, mut skipped_count) = (0usize, 0usize, 0usize);
    let mut skipped: Vec<Value> = Vec::new();
    let mut batch: Vec<Value> = Vec::with_capacity(BATCH);
    let flush = |batch: &mut Vec<Value>, done: usize| {
        if !batch.is_empty() {
            call.progress(json!({ "kind": "facts", "files": std::mem::take(batch), "done": done, "total": total }));
        }
    };
    std::thread::scope(|s| {
        for _ in 0..threads {
            let tx = tx.clone();
            let (paths, next, root) = (&paths, &next, &root);
            s.spawn(move || {
                let mut parsers = Parsers::default();
                loop {
                    if call.cancelled() {
                        break;
                    }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(rel) = paths.get(i) else { break };
                    let out = match read_inside(root, rel, max_bytes) {
                        Err(why) => Outcome::Skipped(rel.clone(), why),
                        Ok(bytes) => match extract_facts(&mut parsers, &rel.replace('\\', "/"), &bytes) {
                            Some(f) => Outcome::Facts(Box::new(f)),
                            None => Outcome::Skipped(rel.clone(), "unsupported language".into()),
                        },
                    };
                    if tx.send(out).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        for outcome in rx {
            done += 1;
            match outcome {
                Outcome::Facts(f) => {
                    files += 1;
                    batch.push(*f);
                    if batch.len() >= BATCH {
                        flush(&mut batch, done);
                    }
                }
                Outcome::Skipped(p, why) => {
                    skipped_count += 1;
                    if skipped.len() < 200 {
                        skipped.push(json!({ "path": p, "reason": why }));
                    }
                }
            }
        }
    });
    flush(&mut batch, done);
    if call.cancelled() {
        return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
    }
    Ok(json!({ "stats": { "files": files, "skipped": skipped_count, "ms": started.elapsed().as_millis() as u64, "threads": threads }, "skipped": skipped }))
}

/// Declared types and DI registrations of the C# files, as lookups the resolver can use.
fn type_hints(call: &Call, root: &Path, paths: &[String]) -> Result<(TypeHints, Value), ErrorBody> {
    let paths: Vec<&String> = paths.iter().filter(|p| p.to_ascii_lowercase().ends_with(".cs")).collect();
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 8).min(paths.len().max(1));
    let next = AtomicUsize::new(0);
    let parsed: std::sync::Mutex<Vec<(String, CsFacts)>> = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| {
                let mut parser = csharp::parser();
                loop {
                    if call.cancelled() {
                        break;
                    }
                    let Some(rel) = paths.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                    if let Some(f) = read_inside(root, rel, 2_000_000).ok().and_then(|b| csharp::extract(&mut parser, &b)) {
                        parsed.lock().unwrap_or_else(|e| e.into_inner()).push((rel.replace('\\', "/"), f));
                    }
                }
            });
        }
    });
    let mut files = parsed.into_inner().unwrap_or_else(|e| e.into_inner());
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let edges = csharp::resolve(&files);
    let mut hints = TypeHints::default();
    for e in &edges {
        let Some(recv) = &e.receiver else { continue };
        let key = (e.from.file.clone(), recv.clone(), e.name.clone());
        let val = (e.to.file.clone(), e.to.ty.clone(), e.via.to_string());
        // The same receiver and member name in one file can mean different types (two classes): then nothing is claimed.
        let conflict = hints.by_key.get(&key).is_some_and(|old| old.as_ref().is_none_or(|o| o.1 != val.1));
        hints.by_key.insert(key, if conflict { None } else { Some(val) });
    }
    let stats = json!({ "files": files.len(), "edges": edges.len() });
    Ok((hints, stats))
}

pub fn resolve(call: &Call) -> HandlerResult {
    let started = Instant::now();
    let p = call.params;
    let refs: Vec<Ref> = p.get("refs").and_then(Value::as_array).ok_or_else(|| invalid("\"refs\" (an array) is required"))?.iter().map(Ref::from_json).collect();
    let catalog = Catalog::from_json(p);
    let mut hint_stats = Value::Null;
    let hints = match p.get("csharp") {
        Some(c) if c.is_object() => {
            let root = c.get("root").and_then(Value::as_str).ok_or_else(|| invalid("\"csharp.root\" is required"))?;
            let root = std::fs::canonicalize(root).map_err(|e| invalid(format!("\"csharp.root\" cannot be used ({})", e.kind())))?;
            let paths: Vec<String> = c.get("paths").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
            let (h, st) = type_hints(call, &root, &paths)?;
            hint_stats = st;
            Some(h)
        }
        _ => None,
    };
    let resolver = Resolver::new(&catalog, hints.as_ref());
    let mut results = Vec::with_capacity(refs.len());
    for (i, r) in refs.iter().enumerate() {
        if i % 2048 == 0 && call.cancelled() {
            return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
        }
        results.push(resolver.resolve(r));
    }
    Ok(json!({ "results": results, "stats": { "refs": refs.len(), "csharp": hint_stats, "ms": started.elapsed().as_millis() as u64 } }))
}
