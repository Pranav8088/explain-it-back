//! `runtime.dataflow`: follow a value through the call chain and report where its recorded shape first went wrong.
//!
//! Input is untrusted JSON (recorded spans); only what the shapes say is reported, nothing is invented. Values appear
//! only when a shape carries `v`, and never when it is marked `redacted`. The JavaScript reference is
//! `src/engine/dataflow.js`; the two MUST agree (test/unit/dataflow-parity.test.mjs).
//!
//! # Matching rule (exact)
//! * A span is usable when it has a non-empty `spanId`, a non-empty `fn` or `name`, `durMs` absent/null/finite >= 0, and
//!   `t0` absent/null/finite. Duplicate `(traceId, spanId)` and anything over 200k spans is skipped. Method key =
//!   `file#(fn||name)`, or the name alone without a file.
//! * Call order: roots (no parent in the same trace, or on a parent cycle) by `(t0, traceId, spanId)`; children by
//!   `(t0, spanId)`; depth first. A span's arguments and captures happen on the way in, its return value on the way out.
//! * A shape is flattened into paths: `arg<N>`, `ret`, `capture.<name>`, then `.<key>` for each object key (from `keys`
//!   and `props`), down to 4 levels below the root. A key known only from `keys` has the shape `{"t":"present"}`.
//! * Predecessor of a hop:
//!   - `arg<N>`: the same root in the nearest ancestor (at most 64 levels up) with the SAME method key that has an
//!     `arg<N>` (a re-entered method). Different methods are never compared by position: they have different
//!     parameters. A path present
//!     there but missing here, while the container here is an object whose key list is complete, is a `disappeared`
//!     hop. A path present here but not there is `appeared`.
//!   - `capture.<name>`: the previous capture of the same name under the same root, compared like an argument.
//!   - `ret`: per path, the last of the span's direct children (at most the final 64) whose return has that path.
//!     Nothing is ever reported as `disappeared` here: a wrapper returning less than its callee is normal.
//!   A ret value is never linked to a later argument (the root names differ).
//! * `change` compares a hop to its predecessor: type differs (`became-null` when it turned null), non-empty to empty,
//!   length, object key sets (`keys`, only when both lists are complete), or `v` differing (`value`).
//! * Divergences: `disappeared`, `type`, `became-null`, `became-empty`; `length` only for an array getting shorter;
//!   `keys` only when keys were lost at the deepest level of an argument or capture (above that each lost key is its own
//!   `disappeared`). `value` and `appeared` are never divergences.
//! * With `base`: for each method key, the first call (in call order) of the base run defines the passing shape of each
//!   root. A differing path of the same key is a `vs-base` divergence (`disappeared`, type, null, empty, lost keys at the
//!   deepest level; never lengths or values, which depend on the input). One per key and path.
//! * Score: type 70, became-null 65, disappeared 60, became-empty 55, keys 40, length 20; `vs-base` halves it; +40 when
//!   the span itself has outcome error, +25 when the next span in call order does. `first` is the earliest divergence by
//!   span `t0`, ties by score (higher first), then path, span id and kind.
//! * Caps: 5000 paths (later ones are ignored), 200 hops per journey, 1000 divergences, 16 arguments and 32 captures per
//!   span, 256 entries per shape. Only paths with at least two hops are listed as journeys.
use crate::MAX_SPANS;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

const MAX_PATHS: usize = 5_000;
const MAX_DEPTH: usize = 4;
const MAX_ARGS: usize = 16;
const MAX_CAPTURES: usize = 32;
const MAX_KEYS: usize = 64;
const MAX_ENTRIES: usize = 256;
const MAX_UP: usize = 64;
const MAX_SIBLINGS: usize = 64;
const MAX_HOPS: usize = 200;
const MAX_DIVERGENCES: usize = 1000;

struct Entry {
    shape: Value,
    t: String,
    n: Option<f64>,
    parent: Option<String>,
    depth: usize,
    keys: Vec<String>,
    complete: bool,
}
type Flat = BTreeMap<String, Entry>;

fn strip(v: &Value) -> Value {
    let mut m = v.as_object().cloned().unwrap_or_default();
    m.remove("props");
    if m.get("redacted") == Some(&Value::Bool(true)) {
        m.remove("v");
    }
    Value::Object(m)
}

fn is_shape(v: &Value) -> bool {
    v.get("t").and_then(Value::as_str).is_some()
}

fn walk(path: &str, parent: Option<&str>, depth: usize, node: Option<&Value>, out: &mut Flat) {
    if out.len() >= MAX_ENTRIES {
        return;
    }
    let node = node.filter(|v| is_shape(v));
    let shape = match node {
        Some(v) => strip(v),
        None => json!({ "t": "present" }),
    };
    let t = shape["t"].as_str().unwrap_or("present").to_string();
    let n = shape.get("n").and_then(Value::as_f64);
    let mut keys: Vec<String> = Vec::new();
    let mut complete = false;
    let mut children: Vec<(String, Option<&Value>)> = Vec::new();
    if let (Some(node), "object") = (node, t.as_str()) {
        let arr = node.get("keys").and_then(Value::as_array);
        keys = arr.map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        keys.sort();
        keys.dedup();
        complete = match n {
            Some(n) => arr.map_or(0, Vec::len) as f64 >= n,
            None => arr.is_some(),
        };
        let props = node.get("props").and_then(Value::as_object);
        let mut all: BTreeSet<&str> = keys.iter().map(String::as_str).collect();
        if let Some(p) = props {
            all.extend(p.keys().map(String::as_str));
        }
        for k in all.into_iter().take(MAX_KEYS) {
            children.push((k.to_string(), props.and_then(|p| p.get(k))));
        }
    }
    out.insert(path.to_string(), Entry { shape, t, n, parent: parent.map(str::to_string), depth, keys, complete });
    if depth < MAX_DEPTH {
        for (k, child) in children {
            walk(&format!("{path}.{k}"), Some(path), depth + 1, child, out);
        }
    }
}

fn flatten(root: &str, shape: &Value) -> Option<Flat> {
    if !is_shape(shape) {
        return None;
    }
    let mut out = Flat::new();
    walk(root, None, 0, Some(shape), &mut out);
    Some(out)
}

struct Sp {
    trace: String,
    id: String,
    key: String,
    t0: f64,
    error: bool,
    parent: Option<usize>,
    args: Vec<(usize, Flat)>,
    ret: Option<Flat>,
    caps: Vec<(String, Flat)>,
}

struct Model {
    spans: Vec<Sp>,
    children: Vec<Vec<usize>>,
    /// (span, true) on the way in, (span, false) on the way out.
    events: Vec<(usize, bool)>,
    order_pos: Vec<usize>,
    order: Vec<usize>,
    skipped: usize,
}

fn parse(v: &Value) -> Option<Sp> {
    let o = v.as_object()?;
    let text = |k: &str| o.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    let id = text("spanId")?.to_string();
    let method = text("fn").or(text("name"))?;
    match o.get("durMs") {
        None | Some(Value::Null) => {}
        Some(d) => {
            d.as_f64().filter(|d| d.is_finite() && *d >= 0.0)?;
        }
    }
    let t0 = match o.get("t0") {
        None | Some(Value::Null) => 0.0,
        Some(t) => t.as_f64().filter(|t| t.is_finite())?,
    };
    let key = match text("file") {
        Some(f) => format!("{f}#{method}"),
        None => method.to_string(),
    };
    let args = o
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().take(MAX_ARGS).enumerate().filter_map(|(i, s)| flatten(&format!("arg{i}"), s).map(|f| (i, f))).collect())
        .unwrap_or_default();
    let ret = o.get("ret").and_then(|s| flatten("ret", s));
    let mut caps: Vec<(String, Flat)> = Vec::new();
    if let Some(c) = o.get("attrs").and_then(|a| a.get("captures")).and_then(Value::as_object) {
        let mut names: Vec<&String> = c.keys().collect();
        names.sort();
        for name in names.into_iter().take(MAX_CAPTURES) {
            if let Some(f) = flatten(&format!("capture.{name}"), &c[name]) {
                caps.push((name.clone(), f));
            }
        }
    }
    Some(Sp {
        trace: text("traceId").unwrap_or("").to_string(),
        id,
        key,
        t0,
        error: o.get("outcome").and_then(Value::as_str) == Some("error"),
        parent: None,
        args,
        ret,
        caps,
    })
}

fn build(values: &[Value]) -> Model {
    let mut spans: Vec<Sp> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut skipped = 0;
    let mut parent_ids: Vec<Option<String>> = Vec::new();
    for v in values {
        if spans.len() >= MAX_SPANS {
            skipped += 1;
            continue;
        }
        match parse(v) {
            Some(s) if seen.insert((s.trace.clone(), s.id.clone())) => {
                parent_ids.push(v.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_string));
                spans.push(s);
            }
            _ => skipped += 1,
        }
    }
    let n = spans.len();
    let index: HashMap<(&str, &str), usize> = spans.iter().enumerate().map(|(i, s)| ((s.trace.as_str(), s.id.as_str()), i)).collect();
    let mut parent: Vec<Option<usize>> = (0..n)
        .map(|i| parent_ids[i].as_ref().and_then(|p| index.get(&(spans[i].trace.as_str(), p.as_str())).copied()).filter(|&p| p != i))
        .collect();
    // Every member of a parent cycle becomes a root.
    let mut state = vec![0u8; n];
    for start in 0..n {
        let mut path = Vec::new();
        let mut cur = start;
        loop {
            if state[cur] == 2 {
                break;
            }
            if state[cur] == 1 {
                let at = path.iter().position(|&x| x == cur).unwrap_or(0);
                for &m in &path[at..] {
                    parent[m] = None;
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
    for (i, p) in parent.iter().enumerate() {
        match p {
            Some(p) => children[*p].push(i),
            None => roots.push(i),
        }
    }
    for (i, p) in parent.iter().enumerate() {
        spans[i].parent = *p;
    }
    for c in children.iter_mut() {
        c.sort_by(|&a, &b| spans[a].t0.total_cmp(&spans[b].t0).then_with(|| spans[a].id.cmp(&spans[b].id)));
    }
    roots.sort_by(|&a, &b| spans[a].t0.total_cmp(&spans[b].t0).then_with(|| spans[a].trace.cmp(&spans[b].trace)).then_with(|| spans[a].id.cmp(&spans[b].id)));
    let mut events = Vec::with_capacity(2 * n);
    let mut order = Vec::with_capacity(n);
    let mut order_pos = vec![0; n];
    for &r in &roots {
        let mut stack: Vec<(usize, usize)> = vec![(r, 0)];
        order_pos[r] = order.len();
        order.push(r);
        events.push((r, true));
        while let Some(top) = stack.last_mut() {
            let (s, next) = *top;
            if next < children[s].len() {
                top.1 += 1;
                let c = children[s][next];
                order_pos[c] = order.len();
                order.push(c);
                events.push((c, true));
                stack.push((c, 0));
            } else {
                events.push((s, false));
                stack.pop();
            }
        }
    }
    Model { spans, children, events, order_pos, order, skipped }
}

fn scalar_differs(p: &Entry, c: &Entry) -> bool {
    match (p.shape.get("v"), c.shape.get("v")) {
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() != b.as_f64(),
        (Some(a), Some(b)) => a != b,
        _ => false,
    }
}

fn compare(p: &Entry, c: &Entry) -> Option<&'static str> {
    if p.t == "present" || c.t == "present" {
        return None;
    }
    if p.t != c.t {
        return Some(if c.t == "null" { "became-null" } else { "type" });
    }
    match c.t.as_str() {
        "string" | "array" | "bytes" => {
            if let (Some(a), Some(b)) = (p.n, c.n) {
                if b == 0.0 && a > 0.0 {
                    return Some("became-empty");
                }
                if a != b {
                    return Some("length");
                }
            }
            (c.t == "string" && scalar_differs(p, c)).then_some("value")
        }
        "object" => {
            if let (Some(a), Some(b)) = (p.n, c.n) {
                if b == 0.0 && a > 0.0 {
                    return Some("became-empty");
                }
            }
            (p.complete && c.complete && p.keys != c.keys).then_some("keys")
        }
        "number" | "boolean" | "bigint" => scalar_differs(p, c).then_some("value"),
        _ => None,
    }
}

fn lost_keys(p: &Entry, c: &Entry) -> Vec<String> {
    p.keys.iter().filter(|k| !c.keys.contains(k)).cloned().collect()
}

fn qualifies(change: &str, wh: &str, p: &Entry, c: Option<&Entry>, base: bool) -> bool {
    match change {
        "disappeared" | "type" | "became-null" | "became-empty" => true,
        "length" => !base && p.t == "array" && c.is_some_and(|c| c.n < p.n && c.n.is_some_and(|n| n > 0.0)),
        "keys" => c.is_some_and(|c| !lost_keys(p, c).is_empty() && c.depth == MAX_DEPTH && (base || wh == "arg" || wh == "capture")),
        _ => false,
    }
}

fn base_score(change: &str) -> u32 {
    match change {
        "type" => 70,
        "became-null" => 65,
        "disappeared" => 60,
        "became-empty" => 55,
        "keys" => 40,
        "length" => 20,
        _ => 0,
    }
}

fn label(e: Option<&Entry>) -> String {
    match e {
        None => "missing".to_string(),
        Some(e) => match (e.shape.get("class").and_then(Value::as_str), e.n) {
            (Some(class), _) => class.to_string(),
            (None, Some(n)) => format!("{}({n})", e.t),
            (None, None) => e.t.clone(),
        },
    }
}

fn phrase(change: &str, p: &Entry, c: Option<&Entry>) -> String {
    match change {
        "disappeared" => "disappeared".into(),
        "type" => "changed type".into(),
        "became-null" => "became null".into(),
        "became-empty" => "became empty".into(),
        "length" => "got shorter".into(),
        _ => format!("lost {} key(s)", c.map_or(0, |c| lost_keys(p, c).len())),
    }
}

struct Div {
    t0: f64,
    span: usize,
    path: String,
    kind: &'static str,
    before: Value,
    after: Value,
    reason: String,
    score: u32,
}

struct Ctx<'a> {
    m: &'a Model,
    base: Option<HashMap<(&'a str, String), &'a Flat>>,
    journeys: BTreeMap<String, Vec<Value>>,
    divs: Vec<Div>,
    base_seen: HashSet<(String, String)>,
}

impl<'a> Ctx<'a> {
    fn admit(&mut self, path: &str) -> bool {
        if self.journeys.contains_key(path) {
            return true;
        }
        if self.journeys.len() >= MAX_PATHS {
            return false;
        }
        self.journeys.insert(path.to_string(), Vec::new());
        true
    }

    fn score(&self, si: usize, change: &str, base: bool) -> u32 {
        let mut s = base_score(change);
        if base {
            s /= 2;
        }
        if self.m.spans[si].error {
            s += 40;
        }
        if self.m.order.get(self.m.order_pos[si] + 1).is_some_and(|&n| self.m.spans[n].error) {
            s += 25;
        }
        s
    }

    fn push_div(&mut self, si: usize, path: &str, kind: &'static str, change: &str, p: &Entry, c: Option<&Entry>, reason: String, base: bool) {
        let score = self.score(si, change, base);
        self.divs.push(Div { t0: self.m.spans[si].t0, span: si, path: path.to_string(), kind, before: p.shape.clone(), after: c.map_or(Value::Null, |c| c.shape.clone()), reason, score });
    }

    #[allow(clippy::too_many_arguments)]
    fn record(&mut self, si: usize, wh: &'static str, idx: Option<usize>, path: &str, cur: Option<&Entry>, prev: Option<(&Entry, usize)>, appeared: bool) {
        let change: Option<&'static str> = match (prev, cur) {
            (Some((p, _)), Some(c)) => compare(p, c),
            (Some(_), None) => Some("disappeared"),
            (None, Some(_)) if appeared => Some("appeared"),
            _ => None,
        };
        if !self.admit(path) {
            return;
        }
        let s = &self.m.spans[si];
        let mut hop = Map::new();
        hop.insert("spanId".into(), json!(s.id));
        hop.insert("key".into(), json!(s.key));
        hop.insert("where".into(), json!(wh));
        if let Some(i) = idx {
            hop.insert("index".into(), json!(i));
        }
        hop.insert("shape".into(), cur.map_or(Value::Null, |c| c.shape.clone()));
        hop.insert("change".into(), change.map_or(Value::Null, |c| json!(c)));
        let hops = self.journeys.get_mut(path).expect("admitted");
        if hops.len() < MAX_HOPS {
            hops.push(Value::Object(hop));
        }
        if let (Some(change), Some((p, ps))) = (change, prev) {
            if qualifies(change, wh, p, cur, false) {
                let reason = format!("{path} {} between {} and {}: {} -> {}", phrase(change, p, cur), self.m.spans[ps].key, self.m.spans[si].key, label(Some(p)), label(cur));
                let kind = KINDS.iter().find(|k| **k == change).copied().unwrap_or("value");
                self.push_div(si, path, kind, change, p, cur, reason, false);
            }
        }
    }

    /// An argument or capture root against its predecessor root.
    fn root(&mut self, si: usize, wh: &'static str, idx: Option<usize>, flat: &Flat, prev: Option<(usize, &Flat)>) {
        let mut paths: BTreeSet<&String> = flat.keys().collect();
        if let Some((_, pf)) = prev {
            for (p, pe) in pf {
                let container_ok = pe.parent.as_ref().is_some_and(|pp| flat.get(pp).is_some_and(|e| e.t == "object" && e.complete));
                if !flat.contains_key(p) && container_ok {
                    paths.insert(p);
                }
            }
        }
        for p in paths {
            let prev_entry = prev.and_then(|(ps, pf)| pf.get(p).map(|e| (e, ps)));
            let cur = flat.get(p);
            self.record(si, wh, idx, p, cur, prev_entry, prev.is_some());
        }
    }

    fn ret(&mut self, si: usize, flat: &Flat) {
        let kids = &self.m.children[si];
        for p in flat.keys() {
            let prev = kids.iter().rev().take(MAX_SIBLINGS).find_map(|&k| self.m.spans[k].ret.as_ref().and_then(|f| f.get(p)).map(|e| (e, k)));
            self.record(si, "ret", None, p, flat.get(p), prev, false);
        }
    }

    fn versus_base(&mut self, si: usize, root: &str, flat: &Flat) {
        let key = self.m.spans[si].key.clone();
        let Some(bf) = self.base.as_ref().and_then(|b| b.get(&(key.as_str(), root.to_string())).copied()) else { return };
        let mut paths: BTreeSet<&String> = flat.keys().collect();
        for (p, pe) in bf {
            let container_ok = pe.parent.as_ref().is_some_and(|pp| flat.get(pp).is_some_and(|e| e.t == "object" && e.complete));
            if !flat.contains_key(p) && container_ok {
                paths.insert(p);
            }
        }
        for p in paths {
            let Some(be) = bf.get(p) else { continue };
            let cur = flat.get(p);
            let change = match cur {
                Some(c) => compare(be, c),
                None => Some("disappeared"),
            };
            let Some(change) = change else { continue };
            if !qualifies(change, "base", be, cur, true) || !self.base_seen.insert((key.clone(), p.clone())) {
                continue;
            }
            if !self.admit(p) {
                continue;
            }
            let reason = format!("{p} differs from the base run in {key} ({}): {} -> {}", phrase(change, be, cur), label(Some(be)), label(cur));
            self.push_div(si, p, "vs-base", change, be, cur, reason, true);
        }
    }
}

const KINDS: [&str; 6] = ["disappeared", "type", "became-null", "became-empty", "length", "keys"];

/// `runtime.dataflow`. `cancelled` is polled between spans; returns None when cancelled.
pub fn dataflow(values: &[Value], base: Option<&[Value]>, cancelled: &dyn Fn() -> bool) -> Option<Value> {
    let m = build(values);
    let base_model = base.map(build);
    if cancelled() {
        return None;
    }
    let mut base_map: Option<HashMap<(&str, String), &Flat>> = None;
    if let Some(bm) = &base_model {
        let mut map = HashMap::new();
        for &si in &bm.order {
            let s = &bm.spans[si];
            for (i, f) in &s.args {
                map.entry((s.key.as_str(), format!("arg{i}"))).or_insert(f);
            }
            if let Some(f) = &s.ret {
                map.entry((s.key.as_str(), "ret".to_string())).or_insert(f);
            }
            for (name, f) in &s.caps {
                map.entry((s.key.as_str(), format!("capture.{name}"))).or_insert(f);
            }
        }
        base_map = Some(map);
    }
    let mut ctx = Ctx { m: &m, base: base_map, journeys: BTreeMap::new(), divs: Vec::new(), base_seen: HashSet::new() };
    let mut last_cap: HashMap<&str, usize> = HashMap::new();
    for (k, &(si, enter)) in m.events.iter().enumerate() {
        if k % 1024 == 0 && cancelled() {
            return None;
        }
        let s = &m.spans[si];
        if enter {
            if s.parent.is_none() {
                last_cap.clear();
            }
            for (idx, flat) in &s.args {
                let mut prev = None;
                let mut cur = s.parent;
                for _ in 0..MAX_UP {
                    let Some(a) = cur else { break };
                    if m.spans[a].key == s.key {
                        if let Some((_, f)) = m.spans[a].args.iter().find(|(i, _)| i == idx) {
                            prev = Some((a, f));
                            break;
                        }
                    }
                    cur = m.spans[a].parent;
                }
                let root = format!("arg{idx}");
                ctx.root(si, "arg", Some(*idx), flat, prev);
                ctx.versus_base(si, &root, flat);
            }
            for (name, flat) in &s.caps {
                let prev = last_cap.get(name.as_str()).and_then(|&ps| m.spans[ps].caps.iter().find(|(n, _)| n == name).map(|(_, f)| (ps, f)));
                ctx.root(si, "capture", None, flat, prev);
                ctx.versus_base(si, &format!("capture.{name}"), flat);
                last_cap.insert(name.as_str(), si);
            }
        } else if let Some(flat) = &s.ret {
            ctx.ret(si, flat);
            ctx.versus_base(si, "ret", flat);
        }
    }

    let Ctx { mut divs, journeys, .. } = ctx;
    divs.sort_by(|a, b| {
        a.t0.total_cmp(&b.t0)
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| m.spans[a.span].id.cmp(&m.spans[b.span].id))
            .then_with(|| a.kind.cmp(b.kind))
    });
    divs.truncate(MAX_DIVERGENCES);
    let divergences: Vec<Value> = divs
        .iter()
        .map(|d| json!({ "path": d.path, "spanId": m.spans[d.span].id, "key": m.spans[d.span].key, "kind": d.kind, "before": d.before, "after": d.after, "reason": d.reason, "score": d.score }))
        .collect();
    let paths = journeys.len();
    let journeys: Vec<Value> = journeys.into_iter().filter(|(_, h)| h.len() >= 2).map(|(path, hops)| json!({ "path": path, "hops": hops })).collect();
    Some(json!({
        "journeys": journeys,
        "first": divergences.first().cloned().unwrap_or(Value::Null),
        "divergences": divergences,
        "stats": { "spans": m.spans.len(), "paths": paths, "skipped": m.skipped + base_model.map_or(0, |b| b.skipped) },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn never() -> bool {
        false
    }
    fn sp(id: &str, parent: Option<&str>, name: &str, t0: u64, args: Value, ret: Value) -> Value {
        json!({ "traceId": "t", "spanId": id, "parentId": parent, "kind": "function", "name": name, "fn": name, "file": "a.js", "t0": t0, "durMs": 1, "outcome": "ok", "args": args, "ret": ret })
    }
    fn obj(keys: &[&str]) -> Value {
        json!({ "t": "object", "n": keys.len(), "keys": keys })
    }
    fn run(spans: &[Value], base: Option<&[Value]>) -> Value {
        dataflow(spans, base, &never).unwrap()
    }
    fn kinds(r: &Value) -> Vec<String> {
        r["divergences"].as_array().unwrap().iter().map(|d| format!("{}:{}", d["path"].as_str().unwrap(), d["kind"].as_str().unwrap())).collect()
    }

    #[test]
    fn a_field_dropped_between_two_methods_is_the_first_divergence() {
        let spans = vec![
            sp("a", None, "handler", 1, json!([obj(&["email", "name"])]), Value::Null),
            sp("b", Some("a"), "handler", 2, json!([obj(&["name"])]), Value::Null),
        ];
        let r = run(&spans, None);
        assert_eq!(kinds(&r), ["arg0.email:disappeared"]);
        assert_eq!(r["first"]["key"], "a.js#handler");
        assert_eq!(r["first"]["before"], json!({ "t": "present" }));
        assert!(r["first"]["after"].is_null());
        // The surviving key forms a journey with a clean second hop; the container reports its lost key only as `keys` change.
        let j = r["journeys"].as_array().unwrap().iter().find(|j| j["path"] == "arg0.name").unwrap();
        assert_eq!(j["hops"].as_array().unwrap().len(), 2);
        assert!(j["hops"][1]["change"].is_null());
    }

    #[test]
    fn type_change_null_and_empty_are_divergences_but_value_and_appeared_are_not() {
        let p = json!({ "t": "object", "n": 4, "keys": ["age", "tags", "role", "id"], "props": { "age": { "t": "string", "n": 2, "v": "42" }, "tags": { "t": "array", "n": 3 }, "role": { "t": "string", "n": 5, "v": "admin" }, "id": { "t": "number", "v": 1 } } });
        let c = json!({ "t": "object", "n": 4, "keys": ["age", "tags", "role", "id"], "props": { "age": { "t": "number", "v": 42 }, "tags": { "t": "array", "n": 0 }, "role": { "t": "null" }, "id": { "t": "number", "v": 2 } } });
        let spans = vec![sp("a", None, "f", 1, json!([p]), Value::Null), sp("b", Some("a"), "f", 2, json!([c]), Value::Null)];
        let r = run(&spans, None);
        let ks = kinds(&r);
        assert!(ks.contains(&"arg0.age:type".to_string()) && ks.contains(&"arg0.role:became-null".to_string()) && ks.contains(&"arg0.tags:became-empty".to_string()));
        assert_eq!(ks.len(), 3, "the id value change is a hop change only");
        let id = r["journeys"].as_array().unwrap().iter().find(|j| j["path"] == "arg0.id").unwrap();
        assert_eq!(id["hops"][1]["change"], "value");
        // type (70) outranks null (65) which outranks empty (55) at the same start time.
        assert_eq!(r["first"]["path"], "arg0.age");
    }

    #[test]
    fn arrays_getting_shorter_and_lost_keys_at_depth_are_flagged() {
        let spans = vec![
            sp("a", None, "f", 1, json!([{ "t": "array", "n": 5 }]), json!({ "t": "array", "n": 1 })),
            sp("b", Some("a"), "f", 2, json!([{ "t": "array", "n": 2 }]), json!({ "t": "array", "n": 5 })),
        ];
        let r = run(&spans, None);
        assert_eq!(kinds(&r), ["ret:length", "arg0:length"]);
        let grow = vec![sp("a", None, "f", 1, json!([{ "t": "array", "n": 1 }]), Value::Null), sp("b", Some("a"), "f", 2, json!([{ "t": "array", "n": 9 }]), Value::Null)];
        assert!(run(&grow, None)["divergences"].as_array().unwrap().is_empty());
        // Four levels down, a lost key is reported as `keys` because the next level is not expanded.
        let deep = |keys: &[&str]| json!({ "t": "object", "n": 1, "keys": ["a"], "props": { "a": { "t": "object", "n": 1, "keys": ["b"], "props": { "b": { "t": "object", "n": 1, "keys": ["c"], "props": { "c": { "t": "object", "n": 1, "keys": ["d"], "props": { "d": obj(keys) } } } } } } } });
        let spans = vec![sp("a", None, "f", 1, json!([deep(&["x", "y"])]), Value::Null), sp("b", Some("a"), "f", 2, json!([deep(&["x"])]), Value::Null)];
        assert_eq!(kinds(&run(&spans, None)), ["arg0.a.b.c.d:keys"]);
    }

    #[test]
    fn a_return_changing_type_up_the_chain_and_wrappers_returning_less_are_told_apart() {
        let spans = vec![
            sp("a", None, "controller", 1, Value::Null, json!({ "t": "string", "n": 3 })),
            sp("b", Some("a"), "service", 2, Value::Null, json!({ "t": "number" })),
        ];
        assert_eq!(kinds(&run(&spans, None)), ["ret:type"]);
        let wrap = vec![
            sp("a", None, "controller", 1, Value::Null, obj(&["ok"])),
            sp("b", Some("a"), "service", 2, Value::Null, json!({ "t": "object", "n": 2, "keys": ["ok", "user"], "props": { "user": obj(&["id"]) } })),
        ];
        let r = run(&wrap, None);
        assert!(r["divergences"].as_array().unwrap().is_empty(), "a wrapper returning less than its callee is normal: {r}");
    }

    #[test]
    fn different_methods_are_not_compared_by_argument_position() {
        // A controller taking (req, res) calling a service taking (email, password): different parameters, not a flow.
        let spans = vec![
            sp("a", None, "controller", 1, json!([obj(&["body", "headers"]), obj(&["status"])]), Value::Null),
            sp("b", Some("a"), "service", 2, json!([{ "t": "string", "n": 5 }, { "t": "string", "n": 8 }]), Value::Null),
        ];
        let r = run(&spans, None);
        assert!(r["divergences"].as_array().unwrap().is_empty() && r["first"].is_null(), "{r}");
    }

    #[test]
    fn reasons_name_classes_and_do_not_dump_key_lists() {
        let inst = |class: &str, t: &str| json!({ "t": t, "n": 2, "keys": ["secretKey", "other"], "class": class });
        let spans = vec![sp("a", None, "f", 1, Value::Null, json!({ "t": "null" })), sp("b", Some("a"), "g", 2, Value::Null, inst("User", "object"))];
        let r = run(&spans, None);
        let reason = r["first"]["reason"].as_str().unwrap();
        assert!(reason.contains("User -> null") && !reason.contains("secretKey"), "{reason}");
    }

    #[test]
    fn captures_follow_the_same_name_in_call_order() {
        let log = |id: &str, t0: u64, shape: Value| json!({ "traceId": "t", "spanId": id, "parentId": "r", "kind": "logpoint", "name": "logpoint a.js:2", "file": "a.js", "t0": t0, "durMs": 0, "attrs": { "captures": { "items": shape } } });
        let spans = vec![sp("r", None, "run", 1, Value::Null, Value::Null), log("l1", 2, json!({ "t": "array", "n": 3 })), log("l2", 3, json!({ "t": "array", "n": 0 }))];
        let r = run(&spans, None);
        assert_eq!(kinds(&r), ["capture.items:became-empty"]);
        assert_eq!(r["journeys"][0]["hops"][1]["where"], "capture");
    }

    #[test]
    fn base_differences_are_vs_base_and_clean_runs_are_empty() {
        let mk = |user: Value, ret: Value| vec![sp("a", None, "login", 1, json!([user]), ret)];
        let base = mk(obj(&["email", "password"]), obj(&["token", "user"]));
        let same = run(&mk(obj(&["email", "password"]), obj(&["token", "user"])), Some(&base));
        assert!(same["divergences"].as_array().unwrap().is_empty() && same["first"].is_null());
        let other = mk(obj(&["email", "password"]), json!({ "t": "null" }));
        let r = run(&other, Some(&base));
        assert_eq!(kinds(&r), ["ret:vs-base"]);
        assert_eq!(r["first"]["before"]["t"], "object");
        assert!(r["first"]["reason"].as_str().unwrap().contains("base run"));
        // Different lengths and values are not differences from the base.
        let s = |n: u64| vec![sp("a", None, "f", 1, json!([{ "t": "string", "n": n, "v": "x" }]), Value::Null)];
        assert!(run(&s(9), Some(&s(3)))["divergences"].as_array().unwrap().is_empty());
        // Without a base the same run reports nothing across methods.
        assert!(run(&other, None)["divergences"].as_array().unwrap().is_empty());
        // A missing field inside the same method is reported against the base.
        let r = run(&mk(obj(&["email"]), obj(&["token", "user"])), Some(&base));
        assert_eq!(kinds(&r), ["arg0.password:vs-base"]);
    }

    #[test]
    fn errors_raise_the_score_and_first_is_the_earliest_start() {
        let mut late = sp("c", Some("a"), "late", 9, json!([{ "t": "string", "n": 4 }]), Value::Null);
        late["outcome"] = json!("error");
        let spans = vec![
            sp("a", None, "root", 1, json!([{ "t": "string", "n": 4 }]), Value::Null),
            sp("b", Some("a"), "root", 2, json!([{ "t": "number" }]), Value::Null),
            late,
        ];
        let r = run(&spans, None);
        // the re-entered `root` got a number where it held a string; its next span `late` is in error.
        assert_eq!(r["first"]["key"], "a.js#root");
        assert_eq!(r["first"]["score"], 95);
        assert_eq!(r["divergences"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn redacted_values_are_never_printed_and_malformed_input_is_skipped() {
        let secret = json!({ "t": "string", "n": 8, "v": "hunter22", "redacted": true });
        let spans = vec![
            sp("a", None, "f", 1, json!([secret]), Value::Null),
            sp("b", Some("a"), "f", 2, json!([{ "t": "string", "n": 8, "redacted": true }]), Value::Null),
            json!(7),
            json!({ "spanId": "x" }),
            json!({ "spanId": "y", "name": "n", "t0": "soon" }),
            sp("a", None, "dup", 3, Value::Null, Value::Null),
            sp("z", Some("ghost"), "orphan", 4, json!(["nope", { "t": 3 }, null]), json!("junk")),
        ];
        let r = run(&spans, None);
        assert!(!r.to_string().contains("hunter22"));
        assert_eq!(r["stats"]["skipped"], 4);
        assert_eq!(r["stats"]["spans"], 3);
        assert!(r["divergences"].as_array().unwrap().is_empty());
    }

    #[test]
    fn cycles_do_not_loop_output_is_order_independent_and_cancellation_works() {
        let spans = vec![
            sp("a", Some("b"), "x", 1, json!([obj(&["k"])]), Value::Null),
            sp("b", Some("a"), "y", 2, json!([obj(&[])]), Value::Null),
            sp("s", Some("s"), "me", 3, json!([obj(&["k"])]), Value::Null),
        ];
        let a = run(&spans, None);
        let b = run(&spans.iter().rev().cloned().collect::<Vec<_>>(), None);
        assert_eq!(a["stats"], b["stats"]);
        assert!(dataflow(&spans, None, &|| true).is_none());
    }
}
