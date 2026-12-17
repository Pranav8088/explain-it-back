//! Analysis of recorded runtime spans: per-method timings (like a debugger's call view, but from a recording), the
//! critical path, anomalies, and a comparison of two recordings. Input is untrusted JSON; nothing here panics on bad data.
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

pub mod dataflow;

/// Hard cap on spans per call; anything beyond it is counted as skipped.
pub const MAX_SPANS: usize = 200_000;
const HOT_COUNT: usize = 10;
const MAX_ANOMALIES: usize = 200;
const OUTLIER_FACTOR: f64 = 3.0;
const OUTLIER_MIN_CALLS: usize = 4;
const SLOW_ABS_MS: f64 = 200.0;
const SLOW_MIN_MS: f64 = 20.0;
const SLOW_SHARE: f64 = 0.3;
const SLOWER_RATIO: f64 = 1.5;
const SLOWER_DELTA_MS: f64 = 5.0;

/// The fields of a span this crate uses, validated.
#[derive(Debug, Clone)]
pub struct Span {
    trace_id: String,
    span_id: String,
    parent_id: Option<String>,
    kind: String,
    name: String,
    file: Option<String>,
    line: Option<u64>,
    dur_ms: f64,
    error: bool,
    error_text: Option<String>,
    status: Option<i64>,
}

impl Span {
    /// None when the value is not a usable span (no span id, no name, or a duration that is not a finite number >= 0).
    pub fn from_value(v: &Value) -> Option<Span> {
        let o = v.as_object()?;
        let text = |k: &str| o.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
        let span_id = text("spanId")?.to_string();
        let fn_name = text("fn");
        let name = text("name").or(fn_name)?.to_string();
        let dur_ms = match o.get("durMs") {
            None | Some(Value::Null) => 0.0,
            Some(d) => d.as_f64().filter(|d| d.is_finite() && *d >= 0.0)?,
        };
        let file = text("file").map(str::to_string);
        let attrs = o.get("attrs").and_then(Value::as_object);
        let status = attrs
            .and_then(|a| a.get("http.status"))
            .or_else(|| o.get("net").and_then(|n| n.get("status")))
            .and_then(Value::as_i64);
        let error = o.get("outcome").and_then(Value::as_str) == Some("error");
        let error_text = error.then(|| match o.get("error") {
            Some(e) => {
                let n = e.get("name").and_then(Value::as_str).unwrap_or("Error");
                match e.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                    Some(m) => format!("{n}: {m}"),
                    None => n.to_string(),
                }
            }
            None => "error".to_string(),
        });
        // The method name is `fn` when present (a function span's `name` can carry more than the function name).
        let name = fn_name.unwrap_or(&name).to_string();
        Some(Span {
            trace_id: text("traceId").unwrap_or("").to_string(),
            span_id,
            parent_id: text("parentId").map(str::to_string),
            kind: text("kind").unwrap_or("function").to_string(),
            name,
            file,
            line: o.get("line").and_then(Value::as_u64),
            dur_ms,
            error,
            error_text,
            status,
        })
    }

    fn key(&self) -> String {
        match &self.file {
            Some(f) => format!("{f}#{}", self.name),
            None => self.name.clone(),
        }
    }

    fn is_http(&self) -> bool {
        self.kind.starts_with("http.")
    }
}

/// Spans parsed from a JSON array. `skipped` counts everything unusable: bad objects, duplicate ids, spans over the cap.
pub fn parse_spans(values: &[Value]) -> (Vec<Span>, usize) {
    let mut spans = Vec::with_capacity(values.len().min(MAX_SPANS));
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let mut skipped = 0;
    for v in values {
        if spans.len() >= MAX_SPANS {
            skipped += 1;
            continue;
        }
        match Span::from_value(v) {
            Some(s) if seen.insert((s.trace_id.clone(), s.span_id.clone())) => spans.push(s),
            _ => skipped += 1,
        }
    }
    (spans, skipped)
}

/// The span forest: parent and children by index. A span whose parent is missing, or that sits on a parent cycle,
/// becomes a root and is listed in `orphans` (with the reason).
struct Forest {
    parent: Vec<Option<usize>>,
    children: Vec<Vec<usize>>,
    roots: Vec<usize>,
    orphans: Vec<(usize, &'static str)>,
}

fn build_forest(spans: &[Span]) -> Forest {
    let n = spans.len();
    let index: HashMap<(&str, &str), usize> = spans.iter().enumerate().map(|(i, s)| ((s.trace_id.as_str(), s.span_id.as_str()), i)).collect();
    let mut parent: Vec<Option<usize>> = vec![None; n];
    let mut orphans = Vec::new();
    for (i, s) in spans.iter().enumerate() {
        let Some(pid) = &s.parent_id else { continue };
        match index.get(&(s.trace_id.as_str(), pid.as_str())) {
            Some(&p) if p != i => parent[i] = Some(p),
            Some(_) => orphans.push((i, "its parent is itself")),
            None => orphans.push((i, "its parent span was never recorded")),
        }
    }
    // Break cycles: walk each chain; when it runs into a span already on the current walk, cut that link.
    let mut state = vec![0u8; n]; // 0 new, 1 on the current walk, 2 done
    for start in 0..n {
        let mut path = Vec::new();
        let mut cur = start;
        loop {
            if state[cur] == 2 {
                break;
            }
            if state[cur] == 1 {
                // `cur` is the entry point of a cycle; the span that points at it is the one to cut.
                if let Some(&last) = path.last() {
                    parent[last] = None;
                    orphans.push((last, "it is part of a parent cycle"));
                }
                break;
            }
            state[cur] = 1;
            path.push(cur);
            match parent[cur] {
                Some(p) => cur = p,
                None => break,
            }
        }
        for p in path {
            state[p] = 2;
        }
    }
    let mut children = vec![Vec::new(); n];
    let mut roots = Vec::new();
    for i in 0..n {
        match parent[i] {
            Some(p) => children[p].push(i),
            None => roots.push(i),
        }
    }
    let by_dur = |a: &usize, b: &usize| spans[*b].dur_ms.total_cmp(&spans[*a].dur_ms).then_with(|| spans[*a].span_id.cmp(&spans[*b].span_id)).then_with(|| spans[*a].trace_id.cmp(&spans[*b].trace_id));
    for c in children.iter_mut() {
        c.sort_by(by_dur);
    }
    roots.sort_by(by_dur);
    orphans.sort();
    orphans.dedup_by_key(|o| o.0);
    Forest { parent, children, roots, orphans }
}

fn self_times(spans: &[Span], f: &Forest) -> Vec<f64> {
    spans.iter().enumerate().map(|(i, s)| (s.dur_ms - f.children[i].iter().map(|&c| spans[c].dur_ms).sum::<f64>()).max(0.0)).collect()
}

fn r3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

#[derive(Default)]
struct Method {
    name: String,
    file: Option<String>,
    line: Option<u64>,
    kind: String,
    calls: usize,
    total: f64,
    self_ms: f64,
    max: f64,
    errors: usize,
    durs: Vec<f64>,
}

fn median(sorted: &[f64]) -> f64 {
    let n = sorted.len();
    if n == 0 {
        0.0
    } else if n % 2 == 1 {
        sorted[n / 2]
    } else {
        (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
    }
}

/// `runtime.analyze`. `cancelled` is polled between phases; returns None when cancelled.
pub fn analyze(values: &[Value], cancelled: &dyn Fn() -> bool) -> Option<Value> {
    let (spans, skipped) = parse_spans(values);
    let forest = build_forest(&spans);
    let selfs = self_times(&spans, &forest);
    if cancelled() {
        return None;
    }

    let mut methods: BTreeMap<String, Method> = BTreeMap::new();
    for (i, s) in spans.iter().enumerate() {
        let m = methods.entry(s.key()).or_default();
        if m.calls == 0 {
            m.name = s.name.clone();
            m.file = s.file.clone();
            m.kind = s.kind.clone();
        }
        m.line = match (m.line, s.line) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        m.calls += 1;
        m.total += s.dur_ms;
        m.self_ms += selfs[i];
        m.max = m.max.max(s.dur_ms);
        m.errors += usize::from(s.error);
        m.durs.push(s.dur_ms);
    }
    let mut ordered: Vec<(&String, &Method)> = methods.iter().collect();
    ordered.sort_by(|a, b| b.1.self_ms.total_cmp(&a.1.self_ms).then_with(|| a.0.cmp(b.0)));
    let method_json: Vec<Value> = ordered
        .iter()
        .map(|(k, m)| {
            json!({
                "key": k, "name": m.name, "file": m.file, "line": m.line, "kind": m.kind, "calls": m.calls,
                "totalMs": r3(m.total), "selfMs": r3(m.self_ms), "maxMs": r3(m.max), "avgMs": r3(m.total / m.calls as f64), "errors": m.errors,
            })
        })
        .collect();
    // "Hot" means it spent time of its own: a method with none is never listed.
    let hot: Vec<&String> = ordered.iter().filter(|(_, m)| m.self_ms > 0.0).take(HOT_COUNT).map(|(k, _)| *k).collect();

    // Critical path: the longest root, then always the longest child.
    let mut critical = Vec::new();
    let mut cur = forest.roots.first().copied();
    while let Some(i) = cur {
        critical.push(spans[i].span_id.clone());
        cur = forest.children[i].first().copied();
    }

    // Anomalies.
    let mut root_of: Vec<usize> = (0..spans.len()).collect();
    for i in 0..spans.len() {
        let mut c = i;
        while let Some(p) = forest.parent[c] {
            c = p;
        }
        root_of[i] = c;
    }
    let mut anomalies: Vec<(f64, String, &'static str, usize, String)> = Vec::new();
    let medians: HashMap<String, f64> = methods
        .iter()
        .filter(|(_, m)| m.calls >= OUTLIER_MIN_CALLS)
        .map(|(k, m)| {
            let mut d = m.durs.clone();
            d.sort_by(f64::total_cmp);
            (k.clone(), median(&d))
        })
        .collect();
    for (i, s) in spans.iter().enumerate() {
        let key = s.key();
        let root_ms = spans[root_of[i]].dur_ms;
        if s.error {
            anomalies.push((1000.0, key.clone(), "error", i, s.error_text.clone().unwrap_or_else(|| "error".into())));
        }
        let own = selfs[i];
        if own >= SLOW_ABS_MS || (own >= SLOW_MIN_MS && root_ms > 0.0 && own / root_ms >= SLOW_SHARE) {
            let share = if root_ms > 0.0 { format!(" ({}% of its trace)", (own / root_ms * 100.0).min(100.0).round()) } else { String::new() };
            anomalies.push((r3(own), key.clone(), "slow", i, format!("{}ms of its own time{share}", r3(own))));
        }
        if let Some(&med) = medians.get(&key) {
            if med > 0.0 && s.dur_ms > OUTLIER_FACTOR * med {
                anomalies.push((r3(s.dur_ms / med), key.clone(), "outlier", i, format!("took {}ms, {}x the median {}ms of {} calls", r3(s.dur_ms), r3(s.dur_ms / med), r3(med), methods[&key].calls)));
            }
        }
    }
    for &(i, why) in &forest.orphans {
        anomalies.push((1.0, spans[i].key(), "orphan", i, why.to_string()));
    }
    anomalies.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| spans[a.3].span_id.cmp(&spans[b.3].span_id)).then_with(|| a.2.cmp(b.2)));
    anomalies.truncate(MAX_ANOMALIES);
    let anomalies: Vec<Value> = anomalies.into_iter().map(|(score, key, kind, i, reason)| json!({ "spanId": spans[i].span_id, "key": key, "kind": kind, "reason": reason, "score": score })).collect();

    let traces = spans.iter().map(|s| s.trace_id.as_str()).collect::<std::collections::HashSet<_>>().len();
    Some(json!({
        "methods": method_json,
        "hot": hot,
        "criticalPath": critical,
        "anomalies": anomalies,
        "stats": {
            "spans": spans.len(), "traces": traces, "errors": spans.iter().filter(|s| s.error).count(),
            "rootMs": r3(forest.roots.iter().map(|&r| spans[r].dur_ms).sum()), "skipped": skipped,
        },
    }))
}

struct Side {
    selfs: BTreeMap<String, f64>,
    errors: BTreeMap<String, String>,
    statuses: BTreeMap<String, i64>,
}

fn summarize(values: &[Value]) -> (Side, usize) {
    let (spans, skipped) = parse_spans(values);
    let forest = build_forest(&spans);
    let selfs = self_times(&spans, &forest);
    let mut side = Side { selfs: BTreeMap::new(), errors: BTreeMap::new(), statuses: BTreeMap::new() };
    for (i, s) in spans.iter().enumerate() {
        *side.selfs.entry(s.key()).or_insert(0.0) += selfs[i];
        if let Some(e) = &s.error_text {
            side.errors.entry(s.key()).or_insert_with(|| e.clone());
        }
        if s.is_http() {
            if let Some(st) = s.status {
                side.statuses.entry(s.key()).or_insert(st); // first status seen per "METHOD path"
            }
        }
    }
    (side, skipped)
}

/// `runtime.diff`: what changed between two recordings, by method key (total self time per key). None when cancelled.
pub fn diff(base: &[Value], other: &[Value], cancelled: &dyn Fn() -> bool) -> Option<Value> {
    let (b, skipped_base) = summarize(base);
    if cancelled() {
        return None;
    }
    let (o, skipped_other) = summarize(other);
    let added: Vec<&String> = o.selfs.keys().filter(|k| !b.selfs.contains_key(*k)).collect();
    let missing: Vec<&String> = b.selfs.keys().filter(|k| !o.selfs.contains_key(*k)).collect();
    let mut slower: Vec<(f64, Value)> = Vec::new();
    for (k, &bm) in &b.selfs {
        let Some(&om) = o.selfs.get(k) else { continue };
        let delta = om - bm;
        let ratio = if bm > 0.0 { om / bm } else if om > 0.0 { f64::INFINITY } else { 1.0 };
        if ratio >= SLOWER_RATIO && delta >= SLOWER_DELTA_MS {
            // An infinite ratio (the base took no time of its own) is reported as null: JSON has no infinity.
            let ratio_json = if ratio.is_finite() { json!(r3(ratio)) } else { Value::Null };
            slower.push((delta, json!({ "key": k, "baseMs": r3(bm), "otherMs": r3(om), "ratio": ratio_json })));
        }
    }
    slower.sort_by(|a, b| b.0.total_cmp(&a.0));
    let new_errors: Vec<Value> = o.errors.iter().filter(|(k, _)| !b.errors.contains_key(*k)).map(|(k, e)| json!({ "key": k, "error": e })).collect();
    let status_changes: Vec<Value> = b
        .statuses
        .iter()
        .filter_map(|(k, &bs)| o.statuses.get(k).filter(|&&os| os != bs).map(|&os| json!({ "key": k, "base": bs, "other": os })))
        .collect();
    let mut stats = Map::new();
    stats.insert("skipped".into(), json!(skipped_base + skipped_other));
    Some(json!({
        "added": added, "missing": missing,
        "slower": slower.into_iter().map(|s| s.1).collect::<Vec<_>>(),
        "newErrors": new_errors, "statusChanges": status_changes, "stats": stats,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sp(trace: &str, id: &str, parent: Option<&str>, name: &str, dur: f64) -> Value {
        json!({ "traceId": trace, "spanId": id, "parentId": parent, "kind": "function", "name": name, "file": "a.js", "durMs": dur, "outcome": "ok" })
    }
    fn never() -> bool {
        false
    }
    fn method<'a>(r: &'a Value, key: &str) -> &'a Value {
        r["methods"].as_array().unwrap().iter().find(|m| m["key"] == key).unwrap()
    }

    #[test]
    fn self_time_subtracts_children_and_clamps() {
        let spans = vec![sp("t", "r", None, "root", 100.0), sp("t", "c1", Some("r"), "a", 30.0), sp("t", "c2", Some("r"), "b", 50.0), sp("t", "x", None, "par", 10.0), sp("t", "y", Some("x"), "kid", 40.0)];
        let r = analyze(&spans, &never).unwrap();
        assert_eq!(method(&r, "a.js#root")["selfMs"], 20.0);
        assert_eq!(method(&r, "a.js#par")["selfMs"], 0.0); // children exceed the parent: clamped
        assert_eq!(r["criticalPath"], json!(["r", "c2"]));
        assert_eq!(r["stats"]["rootMs"], 110.0);
        assert_eq!(r["hot"][0], "a.js#b");
    }

    #[test]
    fn orphans_and_cycles_do_not_loop_or_panic() {
        let spans = vec![sp("t", "o", Some("ghost"), "lost", 5.0), sp("t", "a", Some("b"), "x", 5.0), sp("t", "b", Some("a"), "y", 5.0), sp("t", "s", Some("s"), "me", 1.0)];
        let r = analyze(&spans, &never).unwrap();
        let orphans: Vec<_> = r["anomalies"].as_array().unwrap().iter().filter(|a| a["kind"] == "orphan").collect();
        assert_eq!(orphans.len(), 3); // lost, one cycle member, self-parent
        assert_eq!(r["stats"]["spans"], 4);
    }

    #[test]
    fn bad_spans_are_skipped_and_counted() {
        let spans = vec![json!(7), json!({ "spanId": "a" }), json!({ "spanId": "b", "name": "n", "durMs": -1 }), json!({ "spanId": "c", "name": "n", "durMs": "x" }), sp("t", "d", None, "ok", 1.0), sp("t", "d", None, "dup", 1.0)];
        let r = analyze(&spans, &never).unwrap();
        assert_eq!(r["stats"]["spans"], 1);
        assert_eq!(r["stats"]["skipped"], 5);
    }

    #[test]
    fn outlier_needs_four_calls_and_three_times_median() {
        let mut spans: Vec<Value> = (0..4).map(|i| sp("t", &format!("s{i}"), None, "f", 10.0)).collect();
        spans.push(sp("t", "big", None, "f", 40.0));
        let r = analyze(&spans, &never).unwrap();
        let out: Vec<_> = r["anomalies"].as_array().unwrap().iter().filter(|a| a["kind"] == "outlier").collect();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["spanId"], "big");
        let few: Vec<Value> = vec![sp("t", "a", None, "f", 10.0), sp("t", "b", None, "f", 10.0), sp("t", "c", None, "f", 100.0)];
        let r = analyze(&few, &never).unwrap();
        assert!(r["anomalies"].as_array().unwrap().iter().all(|a| a["kind"] != "outlier"));
    }

    #[test]
    fn errors_and_slow_are_reported_and_output_is_deterministic() {
        let mut e = sp("t", "e", Some("r"), "boom", 300.0);
        e["outcome"] = json!("error");
        e["error"] = json!({ "name": "TypeError", "message": "bad" });
        let spans = vec![sp("t", "r", None, "root", 400.0), e];
        let a = analyze(&spans, &never).unwrap();
        let b = analyze(&spans.iter().rev().cloned().collect::<Vec<_>>(), &never).unwrap();
        assert_eq!(a, b);
        let kinds: Vec<_> = a["anomalies"].as_array().unwrap().iter().map(|x| x["kind"].as_str().unwrap()).collect();
        assert!(kinds.contains(&"error") && kinds.contains(&"slow"));
        assert_eq!(a["anomalies"][0]["reason"], "TypeError: bad");
    }

    #[test]
    fn cancellation_returns_none() {
        assert!(analyze(&[sp("t", "a", None, "f", 1.0)], &|| true).is_none());
        assert!(diff(&[], &[], &|| true).is_none());
    }

    fn http(id: &str, name: &str, status: i64, dur: f64) -> Value {
        json!({ "traceId": "t", "spanId": id, "kind": "http.server", "name": name, "durMs": dur, "attrs": { "http.status": status } })
    }

    #[test]
    fn diff_finds_added_missing_slower_errors_and_status_changes() {
        let base = vec![sp("t", "1", None, "same", 10.0), sp("t", "2", None, "gone", 10.0), sp("t", "3", None, "slow", 10.0), sp("t", "4", None, "tiny", 1.0), http("5", "GET /a", 200, 5.0)];
        let mut err = sp("t", "9", None, "same", 10.0);
        err["outcome"] = json!("error");
        err["error"] = json!({ "name": "Error", "message": "x" });
        let other = vec![err, sp("t", "3", None, "slow", 30.0), sp("t", "4", None, "tiny", 3.0), sp("t", "7", None, "fresh", 1.0), http("5", "GET /a", 500, 5.0)];
        let d = diff(&base, &other, &never).unwrap();
        assert_eq!(d["added"], json!(["a.js#fresh"]));
        assert_eq!(d["missing"], json!(["a.js#gone"]));
        assert_eq!(d["slower"].as_array().unwrap().len(), 1); // "tiny" has ratio 3 but a 2ms delta
        assert_eq!(d["slower"][0]["key"], "a.js#slow");
        assert_eq!(d["slower"][0]["ratio"], 3.0);
        assert_eq!(d["newErrors"][0]["key"], "a.js#same");
        assert_eq!(d["statusChanges"], json!([{ "key": "GET /a", "base": 200, "other": 500 }]));
    }
}
