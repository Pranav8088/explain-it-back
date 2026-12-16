//! `plan.tracepoints`: from an entry function, decide in the code itself (no recording needed) where non-pausing
//! tracepoints belong and which variables they should read. The analysis lives in eib_indexer::plan; this file does the
//! safe file access (paths stay inside the root, secret-looking files are never read, project source only).
use crate::index::{is_secret_name, resolve_inside};
use crate::{Call, HandlerResult};
use eib_indexer::plan::{self, Entry, Options};
use eib_protocol::{ErrorBody, ErrorCode};
use serde_json::Value;

const MAX_PATHS: usize = 200_000;
const MAX_BYTES: u64 = 1_000_000;
const SOURCE_EXTS: [&str; 9] = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".cs"];

fn invalid(msg: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidParams, msg)
}

fn entry_of(v: &Value, what: &str) -> Result<Entry, ErrorBody> {
    let file = v.get("file").and_then(Value::as_str).filter(|f| !f.is_empty()).ok_or_else(|| invalid(format!("{what}.file (a relative path) is required")))?;
    let line = v.get("line").and_then(Value::as_u64).map(|l| l as u32);
    let func = v.get("fn").and_then(Value::as_str).filter(|f| !f.is_empty()).map(str::to_string);
    if line.is_none() && func.is_none() {
        return Err(invalid(format!("{what} needs a \"fn\" or a \"line\"")));
    }
    Ok(Entry { file: file.to_string(), line, func, middleware: Vec::new() })
}

pub fn tracepoints(call: &Call) -> HandlerResult {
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
    let entry_v = call.params.get("entry").filter(|e| e.is_object()).ok_or_else(|| invalid("\"entry\" ({ file, fn?, line? }) is required"))?;
    let mut entry = entry_of(entry_v, "entry")?;
    if let Some(list) = entry_v.get("middleware").and_then(Value::as_array) {
        for m in list.iter().take(8) {
            entry.middleware.push(entry_of(m, "entry.middleware[]")?);
        }
    }
    let opts = Options {
        max_depth: call.params.get("maxDepth").and_then(Value::as_u64).map(|d| d.min(u64::from(plan::MAX_DEPTH)) as u32).unwrap_or(plan::DEFAULT_DEPTH),
        max_points: call.params.get("maxPoints").and_then(Value::as_u64).map(|d| d.clamp(1, plan::MAX_POINTS as u64) as usize).unwrap_or(plan::DEFAULT_POINTS),
    };

    let mut wanted: Vec<&String> = Vec::new();
    for p in &paths {
        let lower = p.to_ascii_lowercase();
        let is_entry = std::iter::once(&entry).chain(entry.middleware.iter()).any(|e| e.file.replace('\\', "/") == p.replace('\\', "/"));
        if SOURCE_EXTS.iter().any(|e| lower.ends_with(e)) && (plan::is_project_path(p) || is_entry) {
            wanted.push(p);
        }
    }
    let mut sources: Vec<(String, Vec<u8>)> = Vec::with_capacity(wanted.len());
    for rel in wanted {
        if call.cancelled() {
            return Err(ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"));
        }
        if is_secret_name(rel) {
            continue;
        }
        let Ok(path) = resolve_inside(&root, rel) else { continue };
        let Some(_) = std::fs::metadata(&path).ok().filter(|m| m.is_file() && m.len() <= MAX_BYTES) else { continue };
        if let Ok(bytes) = std::fs::read(&path) {
            if !bytes[..bytes.len().min(8000)].contains(&0) {
                sources.push((rel.replace('\\', "/"), bytes));
            }
        }
    }
    let plan = plan::plan(&sources, &entry, &opts, &|| call.cancelled()).map_err(|_| ErrorBody::new(ErrorCode::Cancelled, "the request was cancelled"))?;
    serde_json::to_value(plan).map_err(|e| ErrorBody::new(ErrorCode::Internal, format!("could not encode the plan: {e}")))
}
