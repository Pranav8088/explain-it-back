//! Reference resolution: turns "calls something named X", "imports './x'", "POSTs /api/y" into edges with a provenance.
//!
//! Same rules and the same labels as `src/knowledge/resolve.js` (the reference): a relationship is only "verified" when
//! syntax, imports or a framework rule prove it, a unique name match is "inferred", and several candidates are "ambiguous":
//! kept with their candidates, never picked. Input is the catalog as compact arrays (see `Catalog::from_json`).
use crate::text::rx;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const MAX_CANDIDATES: usize = 8;
const CODE_KINDS: &[&str] = &["function", "method", "component", "class", "interface", "type", "variable"];

fn confidence(p: &str) -> f64 {
    match p {
        "extracted" => 0.95,
        "import-resolved" | "type-resolved" => 0.9,
        "framework-rule" | "graphify-extracted" => 0.85,
        "framework-rule-partial" | "runtime-observed" => 0.6,
        "unique-symbol" => 0.65,
        "heuristic" => 0.4,
        "graphify-inferred" => 0.5,
        "runtime-correlated" => 0.5,
        _ => 0.0,
    }
}

// ---------------------------------------------------------------- paths (node:path posix)
fn normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let abs = p.starts_with('/');
    let trailing = p.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => match out.last() {
                Some(&l) if l != ".." => {
                    out.pop();
                }
                _ if !abs => out.push(".."),
                _ => {}
            },
            s => out.push(s),
        }
    }
    let mut r = out.join("/");
    if r.is_empty() {
        r = if abs { "/".into() } else { ".".into() };
        if trailing && !abs {
            r.push('/');
        }
        return r;
    }
    if abs {
        r.insert(0, '/');
    }
    if trailing {
        r.push('/');
    }
    r
}
fn join(a: &str, b: &str) -> String {
    normalize(&format!("{a}/{b}"))
}
fn dirname(p: &str) -> String {
    match p.rfind('/') {
        None => ".".into(),
        Some(0) => "/".into(),
        Some(i) => p[..i].to_string(),
    }
}

static NO_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(\.blade)?\.[^./]+$"));
static SCHEME: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(?:[a-z]+:|//|data:|#)"));
static REL: LazyLock<Regex> = LazyLock::new(|| rx(r"^\.\.?/"));
static LEAD_DOTS: LazyLock<Regex> = LazyLock::new(|| rx(r"^\.+"));
static HAS_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"\.\w+$"));
static DOTTED: LazyLock<Regex> = LazyLock::new(|| rx(r"^[\w.]+$"));
static KEEP_DOTS: LazyLock<Regex> = LazyLock::new(|| rx(r"\.(js|ts|h|hpp|php|rb|py|dart|go)$"));
static ALIAS: LazyLock<Regex> = LazyLock::new(|| rx(r"^(@/|~/)"));
static SEG_PARAM: LazyLock<Regex> = LazyLock::new(|| rx(r"^(:\w+|\{[^}]+\}|<[^>]+>|\[[^\]]+\]|\*.*|\$.*)$"));
static MARKUP_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.(html?|vue|svelte|astro|erb|ejs|hbs|njk|cshtml|razor)$"));
static DOC_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.(md|mdx|rst|adoc)$"));
static EXTERNAL_SPEC: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(node:|[a-z][\w+.-]*:)"));
static PROJECT_SPEC: LazyLock<Regex> = LazyLock::new(|| rx(r"^(\.|/|@/|~/)"));
static CODE_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.(m?[jt]sx?|cjs|py|rb|php|go|html?|vue|svelte)$"));
static HTML_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"\.(html?|vue|svelte)$"));
static VIRTUAL_ID: LazyLock<Regex> = LazyLock::new(|| rx(r"^(table|env|ext):"));

fn no_ext(p: &str) -> String {
    NO_EXT.replace(p, "").into_owned()
}

fn route_key(p: &str) -> Vec<String> {
    p.trim_end_matches('/').split('/').map(|s| if SEG_PARAM.is_match(s) { "*".to_string() } else { s.to_lowercase() }).collect()
}

/// How well a client URL matches a server route path: 0 none, 1 suffix match (mounted router), 2 exact.
pub fn route_match(client: &str, route: &str) -> u8 {
    let c = route_key(client);
    let r = route_key(route);
    let eq = |a: &[String], b: &[String]| a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x == y || x == "*" || y == "*");
    if eq(&c, &r) {
        return 2;
    }
    let r_tail = &r[1.min(r.len())..];
    if !r_tail.is_empty() && c.len() > r_tail.len() + 1 && r_tail[0] != "*" {
        let c_tail = &c[c.len() - r_tail.len()..];
        if r_tail[0] == c_tail[0] && eq(c_tail, r_tail) {
            return 1;
        }
    }
    0
}

pub enum PathHit {
    Path(String, &'static str),
    Ambiguous(Vec<String>),
}

pub struct PathResolver {
    set: HashSet<String>,
    by_stem: HashMap<String, Vec<String>>,
    by_last: HashMap<String, Vec<String>>,
}

impl PathResolver {
    pub fn new(paths: &[String]) -> Self {
        let mut r = PathResolver { set: paths.iter().cloned().collect(), by_stem: HashMap::new(), by_last: HashMap::new() };
        for p in paths {
            let stem = no_ext(p);
            r.add_stem(stem.clone(), p);
            let folder = ["/index", "/__init__", "/mod", "/main"].iter().find_map(|s| stem.strip_suffix(s)).map(str::to_string);
            if let Some(f) = folder {
                r.add_stem(f, p);
            }
        }
        r
    }
    fn add_stem(&mut self, stem: String, p: &str) {
        let last = stem.rsplit('/').next().unwrap_or("").to_string();
        let stems = self.by_last.entry(last).or_default();
        if !stems.contains(&stem) {
            stems.push(stem.clone());
        }
        self.by_stem.entry(stem).or_default().push(p.to_string());
    }
    fn suffix(&self, stem: &str) -> Vec<String> {
        let last = stem.rsplit('/').next().unwrap_or("");
        let mut out: Vec<String> = Vec::new();
        for k in self.by_last.get(last).into_iter().flatten().filter(|k| *k == stem || k.ends_with(&format!("/{stem}"))) {
            for p in &self.by_stem[k] {
                if !out.contains(p) {
                    out.push(p.clone());
                }
            }
        }
        out
    }
    fn from_stem(&self, stem: &str, prov: &'static str) -> Option<PathHit> {
        self.by_stem.get(stem).map(|h| PathHit::Path(h[0].clone(), prov))
    }

    pub fn resolve(&self, spec: &str, from: &str, markup: bool) -> Option<PathHit> {
        let spec = spec.trim();
        if spec.is_empty() || SCHEME.is_match(spec) {
            return None;
        }
        let dir = dirname(from);
        let relative = REL.is_match(spec) || (markup && !spec.starts_with('/') && !spec.starts_with('@'));
        if relative {
            let base = normalize(&join(&dir, spec.split(['?', '#']).next().unwrap_or("")));
            if self.set.contains(&base) {
                return Some(PathHit::Path(base, "extracted"));
            }
            return self.from_stem(&no_ext(&base), "extracted").or_else(|| self.from_stem(&base, "extracted"));
        }
        if from.ends_with(".py") && spec.starts_with('.') {
            let up = LEAD_DOTS.find(spec).map_or(0, |m| m.len()) - 1;
            let mut d = dir;
            for _ in 0..up {
                d = dirname(&d);
            }
            let rest = LEAD_DOTS.replace(spec, "").replace('.', "/");
            return self.from_stem(&normalize(&join(&d, &rest)), "extracted");
        }
        let mut s = spec.to_string();
        if let Some(r) = s.strip_prefix("@/") {
            s = format!("src/{r}");
        } else if let Some(r) = s.strip_prefix("~/") {
            s = r.to_string();
        }
        if let Some(r) = s.strip_prefix("crate::") {
            s = format!("src::{r}");
        }
        let s2 = s.replace("::", "/").replace('\\', "/");
        let aliased = s2 != spec && ALIAS.is_match(spec);
        let mut s = s2;
        if !s.contains('/') && !HAS_EXT.is_match(&s) {
            s = s.replace('.', "/");
        } else if DOTTED.is_match(&s) && !KEEP_DOTS.is_match(&s) {
            s = s.replace('.', "/");
        }
        let s = s.trim_start_matches('/').to_string();
        if self.set.contains(&s) {
            return Some(PathHit::Path(s, if aliased { "heuristic" } else { "extracted" }));
        }
        if let Some(exact) = self.by_stem.get(&no_ext(&s)).filter(|e| e.len() == 1) {
            return Some(PathHit::Path(exact[0].clone(), if aliased { "heuristic" } else { "import-resolved" }));
        }
        let ne = no_ext(&s);
        let parts: Vec<&str> = ne.split('/').collect();
        let mut n = parts.len();
        while n >= 1.max(parts.len().saturating_sub(2)) {
            let hits: Vec<String> = self.suffix(&parts[..n].join("/")).into_iter().filter(|p| p != from).collect();
            if hits.len() == 1 {
                return Some(PathHit::Path(hits[0].clone(), "heuristic"));
            }
            if hits.len() > 1 {
                return Some(PathHit::Ambiguous(hits.into_iter().take(MAX_CANDIDATES).collect()));
            }
            n -= 1;
        }
        None
    }
}

// ---------------------------------------------------------------- catalog
#[derive(Debug, Clone)]
pub struct Entity {
    pub id: String,
    pub kind: String,
    pub file: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub qname: String,
}

#[derive(Debug, Clone)]
struct Sym {
    id: String,
    name: String,
    kind: String,
    file: String,
    parent_id: Option<String>,
    parent_name: Option<String>,
}

pub struct Route {
    pub id: String,
    pub method: String,
    pub path: String,
}

/// What the C# analysis learned: (file, receiver, member) -> the type that really runs (None when two classes disagree).
#[derive(Default)]
pub struct TypeHints {
    pub by_key: HashMap<(String, String, String), Option<(String, String, String)>>,
}

impl TypeHints {
    fn lookup(&self, file: &str, receiver: &str, name: &str) -> Option<&(String, String, String)> {
        self.by_key.get(&(file.to_string(), receiver.to_string(), name.to_string())).and_then(|v| v.as_ref())
    }
}

#[derive(Default)]
pub struct Catalog {
    pub files: Vec<(String, String)>,
    pub entities: HashMap<String, Entity>,
    syms: HashMap<String, Vec<Sym>>,
    pub bindings: HashMap<String, Vec<(String, String, String)>>,
    pub imported: HashMap<String, Vec<String>>,
    pub routes: Vec<Route>,
    tables: HashMap<String, Vec<(String, String)>>,
    deps: HashMap<String, Vec<(String, String)>>,
    by_base: HashMap<String, Vec<String>>,
}

fn s(v: &Value, i: usize) -> String {
    v.get(i).and_then(Value::as_str).unwrap_or("").to_string()
}
fn so(v: &Value, i: usize) -> Option<String> {
    v.get(i).and_then(Value::as_str).map(str::to_string)
}

impl Catalog {
    /// `files [[path, kind]]`, `entities [[id, kind, file, parent_id, name, qname]]`, `bindings [[file, local, spec, imported]]`,
    /// `imported [[file, dstFile]]`, `routes [[id, file, method, path]]`, `tables [[id, name, file]]`, `deps [[id, name, file]]`.
    pub fn from_json(p: &Value) -> Catalog {
        let arr = |k: &str| p.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
        let mut c = Catalog::default();
        for f in arr("files") {
            c.files.push((s(&f, 0), s(&f, 1)));
        }
        for p in c.files.iter().map(|f| &f.0) {
            c.by_base.entry(p.rsplit('/').next().unwrap_or("").to_string()).or_default().push(p.clone());
        }
        for e in arr("entities") {
            let ent = Entity { id: s(&e, 0), kind: s(&e, 1), file: s(&e, 2), parent_id: so(&e, 3), name: s(&e, 4), qname: s(&e, 5) };
            if CODE_KINDS.contains(&ent.kind.as_str()) {
                let parent_name = if ent.kind == "method" && ent.qname.contains('.') {
                    let segs: Vec<&str> = ent.qname.split('.').collect();
                    segs.len().checked_sub(2).map(|i| segs[i].to_string())
                } else {
                    None
                };
                c.syms.entry(ent.name.clone()).or_default().push(Sym { id: ent.id.clone(), name: ent.name.clone(), kind: ent.kind.clone(), file: ent.file.clone(), parent_id: ent.parent_id.clone(), parent_name });
            }
            c.entities.insert(ent.id.clone(), ent);
        }
        for b in arr("bindings") {
            c.bindings.entry(s(&b, 0)).or_default().push((s(&b, 1), s(&b, 2), s(&b, 3)));
        }
        for i in arr("imported") {
            c.imported.entry(s(&i, 0)).or_default().push(s(&i, 1));
        }
        for r in arr("routes") {
            c.routes.push(Route { id: s(&r, 0), method: s(&r, 2), path: s(&r, 3) });
        }
        for t in arr("tables") {
            c.tables.entry(s(&t, 1).to_ascii_lowercase()).or_default().push((s(&t, 0), s(&t, 2)));
        }
        for d in arr("deps") {
            c.deps.entry(s(&d, 1)).or_default().push((s(&d, 0), s(&d, 2)));
        }
        c
    }
}

// ---------------------------------------------------------------- resolver
struct FileCtx {
    imported: HashSet<String>,
    /// local -> (spec, imported, resolved file)
    bindings: HashMap<String, (String, String, Option<String>)>,
}

pub struct Ref {
    pub id: i64,
    pub src: Option<String>,
    pub dst: Option<String>,
    pub typ: String,
    pub direction_in: bool,
    pub target_name: String,
    pub data: Value,
    pub provenance: Option<String>,
    pub origin_file: Option<String>,
}

impl Ref {
    pub fn from_json(v: &Value) -> Ref {
        let g = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Ref { id: v.get("id").and_then(Value::as_i64).unwrap_or(-1), src: g("src"), dst: g("dst"), typ: g("type").unwrap_or_default(), direction_in: g("direction").as_deref() == Some("in"), target_name: g("target_name").unwrap_or_default(), data: v.get("data").cloned().unwrap_or(Value::Null), provenance: g("provenance"), origin_file: g("origin_file") }
    }
}

struct Out {
    dst: Option<String>,
    status: &'static str,
    provenance: String,
    candidates: Option<Vec<String>>,
    why: Option<String>,
    virtual_: bool,
}

fn result(dst: &str, prov: &str) -> Out {
    Out { dst: Some(dst.to_string()), status: "resolved", provenance: prov.to_string(), candidates: None, why: None, virtual_: false }
}
fn ambiguous(ids: Vec<String>) -> Out {
    Out { dst: None, status: "ambiguous", provenance: "unresolved".into(), candidates: Some(ids.into_iter().take(MAX_CANDIDATES).collect()), why: None, virtual_: false }
}
fn unresolved(why: &str) -> Out {
    Out { dst: None, status: "unresolved", provenance: "unresolved".into(), candidates: None, why: Some(why.into()), virtual_: false }
}
fn external(why: Option<&str>) -> Out {
    Out { dst: None, status: "external", provenance: "unresolved".into(), candidates: None, why: why.map(str::to_string), virtual_: false }
}

pub struct Resolver<'a> {
    cat: &'a Catalog,
    paths: PathResolver,
    hints: Option<&'a TypeHints>,
    ctx: RefCell<HashMap<String, std::rc::Rc<FileCtx>>>,
    markup: HashSet<&'a str>,
}

fn kinds_for(t: &str) -> &'static [&'static str] {
    match t {
        "EXTENDS" | "IMPLEMENTS" => &["class", "interface", "type"],
        "RENDERS" => &["component", "function", "class"],
        "DOCUMENTS" => CODE_KINDS,
        _ => &["function", "method", "component", "class"],
    }
}

impl<'a> Resolver<'a> {
    pub fn new(cat: &'a Catalog, hints: Option<&'a TypeHints>) -> Self {
        let paths: Vec<String> = cat.files.iter().map(|f| f.0.clone()).collect();
        let markup = cat.files.iter().filter(|f| f.1 == "markup").map(|f| f.0.as_str()).collect();
        Resolver { cat, paths: PathResolver::new(&paths), hints, ctx: RefCell::new(HashMap::new()), markup }
    }

    fn is_markup(&self, f: &str) -> bool {
        self.markup.contains(f) || MARKUP_EXT.is_match(f)
    }
    fn resolved_spec(&self, file: &str, spec: &str) -> Option<String> {
        match self.paths.resolve(spec, file, self.is_markup(file)) {
            Some(PathHit::Path(p, _)) => Some(p),
            _ => None,
        }
    }
    fn ctx_of(&self, file: &str) -> std::rc::Rc<FileCtx> {
        if let Some(c) = self.ctx.borrow().get(file) {
            return c.clone();
        }
        let imported = self.cat.imported.get(file).map(|v| v.iter().cloned().collect()).unwrap_or_default();
        let mut bindings = HashMap::new();
        for (local, spec, imp) in self.cat.bindings.get(file).into_iter().flatten() {
            bindings.insert(local.clone(), (spec.clone(), imp.clone(), self.resolved_spec(file, spec)));
        }
        let c = std::rc::Rc::new(FileCtx { imported, bindings });
        self.ctx.borrow_mut().insert(file.to_string(), c.clone());
        c
    }
    fn entity(&self, id: Option<&str>) -> Option<&Entity> {
        id.filter(|i| !VIRTUAL_ID.is_match(i)).and_then(|i| self.cat.entities.get(i))
    }
    fn symbols(&self, name: &str) -> &[Sym] {
        self.cat.syms.get(name).map(Vec::as_slice).unwrap_or(&[])
    }

    fn resolve_name(&self, name: &str, file: &str, kinds: &[&str], receiver: Option<&str>, from_id: Option<&str>) -> Option<Out> {
        let mut cands: Vec<&Sym> = self.symbols(name).iter().filter(|c| kinds.contains(&c.kind.as_str()) && Some(c.id.as_str()) != from_id).collect();
        if cands.is_empty() {
            return None;
        }
        let ctx = self.ctx_of(file);
        let from = self.entity(from_id);
        if let Some(recv) = receiver.filter(|r| !r.is_empty() && *r != "this" && *r != "self") {
            // A typed language: the receiver's declared type (and the DI registration behind an interface) names the target.
            if let Some((tfile, ttype, via)) = self.hints.and_then(|h| h.lookup(file, recv, name)) {
                let typed: Vec<&&Sym> = cands.iter().filter(|c| &c.file == tfile && c.parent_name.as_deref() == Some(ttype)).collect();
                if typed.len() == 1 {
                    let mut o = result(&typed[0].id, "type-resolved");
                    o.why = Some(via.clone());
                    return Some(o);
                }
            }
            if let Some(Some(bfile)) = ctx.bindings.get(recv).map(|b| &b.2) {
                let in_module: Vec<&&Sym> = cands.iter().filter(|c| &c.file == bfile).collect();
                if in_module.len() == 1 {
                    return Some(result(&in_module[0].id, "import-resolved"));
                }
            }
            let cls: Vec<&&Sym> = cands.iter().filter(|c| c.parent_name.as_deref() == Some(recv)).collect();
            if cls.len() == 1 {
                let c = cls[0];
                let prov = if c.file == file { "extracted" } else if ctx.imported.contains(&c.file) { "import-resolved" } else { "unique-symbol" };
                return Some(result(&c.id, prov));
            }
            cands.retain(|c| c.kind == "method");
            if cands.is_empty() {
                return None;
            }
            if cands.len() == 1 {
                return Some(result(&cands[0].id, "unique-symbol"));
            }
            return Some(ambiguous(cands.iter().map(|c| c.id.clone()).collect()));
        }
        if matches!(receiver, Some("this") | Some("self")) {
            if let Some(from) = from {
                let own: Vec<&&Sym> = cands.iter().filter(|c| c.parent_id == from.parent_id && c.file == file).collect();
                if own.len() == 1 {
                    return Some(result(&own[0].id, "extracted"));
                }
            }
        }
        let local: Vec<&&Sym> = cands.iter().filter(|c| c.file == file).collect();
        let local_free: Vec<&&&Sym> = local.iter().filter(|c| c.kind != "method").collect();
        if local_free.len() == 1 {
            return Some(result(&local_free[0].id, "extracted"));
        }
        if local.len() == 1 {
            return Some(result(&local[0].id, "extracted"));
        }
        if let Some((_, imported, Some(bfile))) = ctx.bindings.get(name) {
            let want = if imported == "default" || imported == "*" { name } else { imported.as_str() };
            let hit: Vec<&&Sym> = cands.iter().filter(|c| &c.file == bfile && (c.name == want || imported == "default")).collect();
            if hit.len() == 1 {
                return Some(result(&hit[0].id, "import-resolved"));
            }
            let by_name: Vec<&Sym> = self.symbols(want).iter().filter(|c| &c.file == bfile && kinds.contains(&c.kind.as_str())).collect();
            if by_name.len() == 1 {
                return Some(result(&by_name[0].id, "import-resolved"));
            }
        }
        let via_import: Vec<&&Sym> = cands.iter().filter(|c| ctx.imported.contains(&c.file)).collect();
        if via_import.len() == 1 {
            return Some(result(&via_import[0].id, "import-resolved"));
        }
        if local.len() > 1 {
            return Some(ambiguous(local.iter().map(|c| c.id.clone()).collect()));
        }
        if via_import.len() > 1 {
            return Some(ambiguous(via_import.iter().map(|c| c.id.clone()).collect()));
        }
        if cands.len() == 1 {
            return Some(result(&cands[0].id, "unique-symbol"));
        }
        // Several definitions and nothing proves which one: ambiguous. Nearest first, for the reader.
        let dir = dirname(file);
        let mut sorted: Vec<&&Sym> = cands.iter().collect();
        sorted.sort_by_key(|c| std::cmp::Reverse((dirname(&c.file) == dir) as u8));
        Some(ambiguous(sorted.iter().map(|c| c.id.clone()).collect()))
    }

    fn resolve_request(&self, r: &Ref) -> Out {
        let d = &r.data;
        if d.get("external").and_then(Value::as_bool).unwrap_or(false) {
            let mut o = result(&r.target_name, "extracted");
            o.virtual_ = true;
            return o;
        }
        let method = d.get("method").and_then(Value::as_str).unwrap_or("").to_uppercase();
        let partial = d.get("partial").and_then(Value::as_bool).unwrap_or(false);
        let path = d.get("path").and_then(Value::as_str).unwrap_or("");
        let mut best: Vec<(&Route, u8)> = Vec::new();
        let mut best_score = 0.0f64;
        for rt in &self.cat.routes {
            if rt.method == "PAGE" {
                continue;
            }
            let m = route_match(&if partial { format!("{path}*") } else { path.to_string() }, &rt.path);
            if m == 0 {
                continue;
            }
            let weight = if rt.method == method { 2.0 } else if rt.method == "ANY" || method.is_empty() || method == "ANY" { 1.0 } else { 0.25 };
            let score = f64::from(m) * weight + rt.path.split('/').count() as f64 * 0.01;
            if score > best_score + 1e-9 {
                best_score = score;
                best = vec![(rt, m)];
            } else if (score - best_score).abs() < 1e-9 {
                best.push((rt, m));
            }
        }
        if best.is_empty() {
            return unresolved("no matching server route in this repository");
        }
        if best.len() > 1 {
            return ambiguous(best.iter().map(|b| b.0.id.clone()).collect());
        }
        let (rt, m) = best[0];
        let exact = m == 2 && (rt.method == method || rt.method == "ANY") && !partial;
        result(&rt.id, if exact { "framework-rule" } else { "framework-rule-partial" })
    }

    fn resolve_table(&self, r: &Ref) -> Out {
        let name = r.target_name.to_ascii_lowercase();
        let declared = self.cat.tables.get(&name).map(Vec::as_slice).unwrap_or(&[]);
        let prov = r.provenance.as_deref().unwrap_or("extracted");
        if declared.len() == 1 {
            return result(&declared[0].0, prov);
        }
        if declared.len() > 1 {
            return ambiguous(declared.iter().map(|t| t.0.clone()).collect());
        }
        let trimmed_s = name.strip_suffix('s').unwrap_or(&name).to_string();
        let ies = name.strip_suffix("ies").map(|b| format!("{b}y")).unwrap_or_else(|| name.clone());
        let y = name.strip_suffix('y').map(|b| format!("{b}ies")).unwrap_or_else(|| name.clone());
        let mut variants: Vec<String> = Vec::new();
        for v in [trimmed_s, format!("{name}s"), ies, y] {
            if !variants.contains(&v) {
                variants.push(v);
            }
        }
        let fuzzy: Vec<&(String, String)> = variants.iter().flat_map(|v| self.cat.tables.get(v).into_iter().flatten()).collect();
        if fuzzy.len() == 1 {
            return result(&fuzzy[0].0, "heuristic");
        }
        let mut o = result(&format!("table:{name}"), prov);
        o.virtual_ = true;
        o
    }

    fn resolve_path(&self, r: &Ref, anchor_file: &str, docs: bool) -> Out {
        let target = r.target_name.as_str();
        let suffix = target.strip_prefix("./").or_else(|| target.strip_prefix('/')).unwrap_or(target);
        let files: Vec<&String> = self.cat.by_base.get(suffix.rsplit('/').next().unwrap_or("")).into_iter().flatten().filter(|p| *p == suffix || p.ends_with(&format!("/{suffix}"))).filter(|f| !docs || DOC_EXT.is_match(f)).collect();
        let rel = normalize(&join(&dirname(anchor_file), target));
        let exact: Vec<&&String> = files.iter().filter(|f| f.as_str() == target || **f == &rel).collect();
        if exact.len() == 1 {
            return result(&format!("file:{}", exact[0]), "extracted");
        }
        if files.len() == 1 {
            return result(&format!("file:{}", files[0]), "heuristic");
        }
        if files.len() > 1 {
            return ambiguous(files.iter().map(|f| format!("file:{f}")).collect());
        }
        unresolved("no such file in the index")
    }

    fn resolve_inner(&self, r: &Ref) -> Out {
        let anchor_id = if r.direction_in { r.dst.as_deref() } else { r.src.as_deref() };
        let anchor = self.entity(anchor_id);
        let file = anchor.map(|a| a.file.clone()).filter(|f| !f.is_empty()).or_else(|| r.origin_file.clone()).unwrap_or_default();
        if anchor.is_none() && !anchor_id.is_some_and(|i| i.starts_with("file:")) {
            return unresolved("the code that holds this reference is gone");
        }
        match r.typ.as_str() {
            "IMPORTS" => {
                let spec = r.target_name.as_str();
                let hit = self.paths.resolve(spec, &file, self.is_markup(&file));
                let ext = EXTERNAL_SPEC.is_match(spec) || (!PROJECT_SPEC.is_match(spec) && !CODE_EXT.is_match(spec) && !(anchor.is_some_and(|a| a.kind == "file") && HTML_EXT.is_match(&file)));
                return match hit {
                    None if ext => external(Some("package or built-in module")),
                    None => unresolved("import not found in this repository (a file outside the indexed folder?)"),
                    Some(PathHit::Ambiguous(p)) => ambiguous(p.into_iter().map(|p| format!("file:{p}")).collect()),
                    Some(PathHit::Path(p, prov)) => result(&format!("file:{p}"), prov),
                };
            }
            "REQUESTS" => return self.resolve_request(r),
            "QUERIES" | "MODIFIES" => return self.resolve_table(r),
            "DOCUMENTS" if r.data.get("mention").and_then(Value::as_str) == Some("path") => return self.resolve_path(r, &file, r.direction_in),
            "USES" if r.target_name.starts_with("env:") => {
                let mut o = result(&r.target_name, "extracted");
                o.virtual_ = true;
                return o;
            }
            "USES" if r.target_name.starts_with("pkg:") => {
                let name = &r.target_name[4..];
                let Some(deps) = self.cat.deps.get(name).filter(|d| !d.is_empty()) else { return unresolved("not a declared dependency (standard library or undeclared)") };
                // Monorepos: the manifest closest to the importing file declares it.
                let depth = |d: &(String, String)| {
                    let dir = dirname(&d.1);
                    let prefix = if dir == "." { String::new() } else { format!("{dir}/") };
                    if file.starts_with(&prefix) { dir.len() as i64 } else { -1 }
                };
                let best = deps.iter().max_by_key(|d| depth(d)).unwrap();
                // JavaScript sorts descending and takes the first: on a tie the earliest wins.
                let best = deps.iter().find(|d| depth(d) == depth(best)).unwrap();
                return result(&best.0, if depth(best) >= 0 { "extracted" } else { "heuristic" });
            }
            _ => {}
        }
        let kinds = kinds_for(&r.typ);
        let receiver = r.data.get("receiver").and_then(Value::as_str);
        let from_id = if r.direction_in { None } else { r.src.as_deref() };
        let hit = self.resolve_name(&r.target_name, &file, kinds, receiver, from_id);
        let Some(mut hit) = hit else {
            // Nothing by that name in the repo: a library or built-in call. Only keep it when an import says it is ours.
            let ctx = self.ctx_of(&file);
            if let Some(b) = ctx.bindings.get(&r.target_name) {
                if let Some(f) = &b.2 {
                    return unresolved(&format!("imported from {f} but not found there"));
                }
                if PROJECT_SPEC.is_match(&b.0) {
                    return unresolved(&format!("imported from {}, which is not in the indexed code", b.0));
                }
            }
            return external(None);
        };
        if hit.status == "resolved" && (r.typ == "ROUTES_TO" || r.typ == "HANDLES") && (hit.provenance == "extracted" || hit.provenance == "import-resolved") {
            hit.provenance = "framework-rule".into();
        } else if hit.status == "resolved" && r.typ == "DOCUMENTS" && hit.provenance == "extracted" {
            hit.provenance = "heuristic".into();
        }
        hit
    }

    /// One resolution, placed the way `resolve.js` places it: an incoming reference keeps its own `dst` and gets the found end as `src`.
    pub fn resolve(&self, r: &Ref) -> Value {
        let o = self.resolve_inner(r);
        let (src, dst) = if r.direction_in { (o.dst.clone(), r.dst.clone()) } else { (r.src.clone(), o.dst.clone()) };
        let mut m = Map::new();
        m.insert("id".into(), json!(r.id));
        m.insert("src".into(), json!(src));
        m.insert("dst".into(), json!(dst));
        m.insert("status".into(), json!(o.status));
        m.insert("provenance".into(), json!(o.provenance));
        m.insert("confidence".into(), json!(confidence(&o.provenance)));
        m.insert("candidates".into(), json!(o.candidates));
        if let Some(w) = o.why {
            m.insert("why".into(), json!(w));
        }
        if o.virtual_ {
            m.insert("virtual".into(), json!(true));
        }
        Value::Object(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cat() -> Catalog {
        Catalog::from_json(&json!({
            "files": [["a.js", "file"], ["lib/b.js", "file"], ["lib/c.js", "file"]],
            "entities": [
                ["file:a.js", "file", "a.js", "dir:.", "a.js", "a.js"], ["file:lib/b.js", "file", "lib/b.js", "dir:lib", "b.js", "lib/b.js"],
                ["sym:a.js#main", "function", "a.js", "file:a.js", "main", "main"],
                ["sym:lib/b.js#helper", "function", "lib/b.js", "file:lib/b.js", "helper", "helper"],
                ["sym:lib/c.js#helper", "function", "lib/c.js", "file:lib/c.js", "helper", "helper"],
                ["sym:lib/c.js#only", "function", "lib/c.js", "file:lib/c.js", "only", "only"],
            ],
            "bindings": [["a.js", "helper", "./lib/b.js", "helper"]],
            "imported": [["a.js", "lib/b.js"]],
        }))
    }

    fn call(name: &str) -> Ref {
        Ref::from_json(&json!({ "id": 1, "src": "sym:a.js#main", "type": "CALLS", "target_name": name, "data": { "receiver": null }, "origin_file": "a.js" }))
    }

    #[test]
    fn import_binding_decides_between_two_helpers() {
        let c = cat();
        let r = Resolver::new(&c, None);
        let v = r.resolve(&call("helper"));
        assert_eq!(v["dst"], "sym:lib/b.js#helper");
        assert_eq!(v["provenance"], "import-resolved");
    }

    #[test]
    fn unique_symbol_is_inferred_and_unknown_is_external() {
        let c = cat();
        let r = Resolver::new(&c, None);
        assert_eq!(r.resolve(&call("only"))["provenance"], "unique-symbol");
        assert_eq!(r.resolve(&call("fetchSomething"))["status"], "external");
    }

    #[test]
    fn route_matching() {
        assert_eq!(route_match("/api/users/1", "/api/users/:id"), 2);
        assert_eq!(route_match("/api/subscribe", "/subscribe"), 1);
        assert_eq!(route_match("/x", "/y"), 0);
    }

    #[test]
    fn paths_normalize_like_node() {
        assert_eq!(join(".", "./x/../y.js"), "y.js");
        assert_eq!(normalize("a/b/../c/"), "a/c/");
        assert_eq!(dirname("a.js"), ".");
    }
}
