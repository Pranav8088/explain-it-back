//! Builds one file's knowledge-graph facts: the same model `src/knowledge/facts.js` returns (entities, local edges,
//! pending references, UI strings, chunks, import bindings), from the syntax in `syntax.rs` and the text patterns in `text.rs`.
//!
//! Redaction stays in Node: this crate never sees redacted text, so it sends line numbers instead of copying source
//! (`sig_line`, `hash_lines`, chunk `lines`) and Node fills the text from the redacted file. The few strings read straight
//! from the source (doc comments, UI text) are redacted by Node as well.
use crate::syntax::{self, Lang, Parsers, Raw, Raws};
use crate::text::{self, rx, Src};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const MAX_REFS_PER_SYMBOL: usize = 150;
const WINDOW: u32 = 60;
const MAX_BODY: u32 = 120;

static TEST_FILE: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)(^|/)(tests?|__tests__|spec|specs|e2e|cypress|playwright|fixtures?|mocks?)/|[._-](test|spec)\.[a-z]+$|(^|/)test_[^/]+\.py$|_test\.(go|py|rb|exs?)$"));
static SERVICE_PATH: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)(^|/)(services?|usecases?|use_cases|domain|business|managers?|interactors?)/"));
static DATA_PATH: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)(^|/)(db|dao|daos|repositor(?:y|ies)|models?|stores?|persistence|database|entities|schemas?|migrations?)/|(^|/)[\w-]*(store|repository|repo|dao|model|models|db|database)\.[a-z]+$"));
static CONTROLLER_PATH: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)(^|/)(controllers?|routes?|routers?|handlers?|endpoints?|api|views)/|(^|/)[\w-]*(routes?|controller|router|handlers?|views)\.[a-z]+$"));
static COMPONENT_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.(jsx|tsx|vue|svelte|astro)$"));
static SERVICE_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"Service\b"));
static DATA_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"(Repository|Repo|Dao|Store|Model)\b"));
static CONTROLLER_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"Controller\b"));
static DECORATOR_LINE: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*(@|#\[|\[)"));
static C_COMMENT: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*(//+|/\*+|\*/?|\*)\s?"));
static BLOCK_OPEN: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*/\*\*?"));
static ANNOTATION: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*@[\w.]+"));
static COMMENT_END: LazyLock<Regex> = LazyLock::new(|| rx(r"\*/\s*$"));
static EXT_HOST: LazyLock<Regex> = LazyLock::new(|| rx(r#"['"`]https?://([^/'"`:]+)"#));
static LOCAL_HOST: LazyLock<Regex> = LazyLock::new(|| rx(r"^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$"));
static UI_EVENT: LazyLock<Regex> = LazyLock::new(|| rx(r#"addEventListener\(\s*['"](\w+)|\bon([A-Za-z]+)\s*=|(?:@|v-on:)(\w+)|\((\w+)\)\s*=|on:(\w+)|\.(click|submit|change)\("#));
static FILE_HANDLER: LazyLock<Regex> = LazyLock::new(|| rx(r"^(default|GET|POST|PUT|PATCH|DELETE|handler|load|loader|action|Page)$"));
static ROUTE_VERB_CALL: LazyLock<Regex> = LazyLock::new(|| rx(r"^(get|post|put|patch|delete|all|route|use)$"));
static DECO_SKIP_HEAD: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(app|router|api|bp|blueprint)$"));
static DECO_SKIP_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(Get|Post|Put|Patch|Delete|RequestMapping|\w+Mapping|staticmethod|classmethod|property|override)$"));
static DECO_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*@([A-Za-z_][\w.]*)"));
static USE_GUARDS: LazyLock<Regex> = LazyLock::new(|| rx(r"@UseGuards\(\s*([\w.]+)"));
static PROJECT_SPEC: LazyLock<Regex> = LazyLock::new(|| rx(r"^(\.|/|@/|~/)"));
static PROJECT_EXT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.(js|mjs|cjs|ts|css|html?)$"));
static SCHEME_SPEC: LazyLock<Regex> = LazyLock::new(|| rx(r"^(node:|[a-z]+:)"));
static NON_COMMENT: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*(//|#|\*|/\*)"));

fn dirname(p: &str) -> &str {
    p.rfind('/').map_or(".", |i| &p[..i])
}
fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

struct Ent {
    id: String,
    kind: &'static str,
    name: String,
    qname: String,
    start: u32,
    end: u32,
    sig_line: Option<u32>,
    hash_lines: Option<(u32, u32)>,
    doc: String,
    parent_id: String,
    roles: Map<String, Value>,
    data: Map<String, Value>,
}

impl Ent {
    fn to_json(&self, path: &str, lang: &str) -> Value {
        json!({
            "id": self.id, "kind": self.kind, "name": self.name, "qname": self.qname,
            "start_line": self.start, "end_line": self.end, "sig_line": self.sig_line, "hash_lines": self.hash_lines.map(|(a, b)| json!([a, b])),
            "doc": self.doc, "parent_id": self.parent_id, "roles": self.roles, "provenance": "extracted",
            "file": path, "lang": lang, "origin_file": path, "data": self.data,
        })
    }
}

fn roles_for(kind: &str, qname: &str, path: &str, test_file: bool) -> Map<String, Value> {
    let mut r = Map::new();
    if test_file {
        r.insert("test".into(), json!("extracted"));
    }
    if kind == "component" {
        r.insert("component".into(), json!("heuristic"));
    }
    if SERVICE_PATH.is_match(path) || SERVICE_NAME.is_match(qname) {
        r.insert("service".into(), json!("heuristic"));
    }
    if DATA_PATH.is_match(path) || DATA_NAME.is_match(qname) {
        r.insert("data_access".into(), json!("heuristic"));
    }
    if CONTROLLER_PATH.is_match(path) || CONTROLLER_NAME.is_match(qname) {
        r.insert("controller".into(), json!("heuristic"));
    }
    r
}

fn dedupe(seen: &mut HashMap<String, u32>, id: String) -> String {
    let n = seen.entry(id.clone()).and_modify(|n| *n += 1).or_insert(1);
    if *n == 1 { id } else { format!("{id}~{n}") }
}

/// Leading comment lines above `idx` (0-based), the way `docComment` in indexer/extract.js reads them.
fn doc_comment(lines: &[&str], start: usize, skip_annotations: bool) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut i = start as isize - 1;
    while skip_annotations && i >= 0 && ANNOTATION.is_match(lines[i as usize]) {
        i -= 1;
    }
    while i >= 0 && out.len() < 12 {
        let l = lines[i as usize];
        if !C_COMMENT.is_match(l) && !BLOCK_OPEN.is_match(l) {
            break;
        }
        let t = C_COMMENT.replace(l, "");
        let t = COMMENT_END.replace(&t, "").trim().to_string();
        out.insert(0, t);
        i -= 1;
    }
    let joined = out.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    joined.chars().take(500).collect()
}

fn entity_kind(raw: &Raw, has_parent: bool, name: &str, path: &str) -> &'static str {
    match raw {
        Raw::Class => "class",
        Raw::Interface => "interface",
        Raw::Type => "type",
        Raw::Method => "method",
        Raw::Function if has_parent => "method",
        Raw::Function if COMPONENT_EXT.is_match(path) && name.as_bytes().first().is_some_and(u8::is_ascii_uppercase) => "component",
        Raw::Function => "function",
    }
}

fn is_callable(kind: &str) -> bool {
    !matches!(kind, "class" | "interface" | "type")
}

/// Facts for one JavaScript, TypeScript, TSX or C# file; `None` for any other extension (Node extracts those).
pub fn extract_facts(parsers: &mut Parsers, path: &str, source: &[u8]) -> Option<Value> {
    let lang = Lang::from_path(path)?;
    let source = source.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(source);
    let text = String::from_utf8_lossy(source);
    let raws = syntax::extract(parsers, lang, text.as_bytes())?;
    Some(assemble(path, lang, &text, raws))
}

fn assemble(path: &str, lang: Lang, text: &str, raws: Raws) -> Value {
    let src = Src::new(text);
    let lines = &src.lines;
    let nlines = lines.len() as u32;
    let test_file = TEST_FILE.is_match(path);
    let file_kind = if test_file { "test" } else { "file" };
    let lang_name = lang.graph_name();
    let file_id = format!("file:{path}");
    let dir_id = format!("dir:{}", dirname(path));

    let mut ids: HashMap<String, u32> = HashMap::new();
    let mut ents: Vec<Ent> = Vec::new();
    let mut edges: Vec<Value> = Vec::new();
    let mut refs: Vec<Value> = Vec::new();
    let mut ui: Vec<Value> = Vec::new();
    let mut chunks: Vec<Value> = Vec::new();

    let mut file_roles = roles_for("file", "", path, test_file);
    if test_file {
        file_roles.insert("test".into(), json!("extracted"));
    }
    ents.push(Ent { id: file_id.clone(), kind: file_kind, name: basename(path).to_string(), qname: path.to_string(), start: 1, end: nlines, sig_line: None, hash_lines: None, doc: String::new(), parent_id: dir_id.clone(), roles: file_roles, data: Map::new() });
    edges.push(json!({ "src": dir_id, "dst": file_id, "type": "CONTAINS", "provenance": "extracted", "line": null }));

    // ---------- symbols ----------
    let first_sym = ents.len();
    let mut sym_ent: Vec<usize> = Vec::new(); // sym index -> ents index
    for s in &raws.syms {
        let parent = s.parent.map(|p| &raws.syms[p]);
        let kind = entity_kind(&s.raw, parent.is_some(), &s.name, path);
        let qname = match parent {
            Some(p) => format!("{}.{}", p.name, s.name),
            None => s.name.clone(),
        };
        let id = dedupe(&mut ids, format!("sym:{path}#{qname}"));
        let doc_start = if lang == Lang::CSharp { s.start_line as usize - 1 } else { s.decl_line as usize - 1 };
        let doc = doc_comment(lines, doc_start, lang != Lang::CSharp);
        let mut data = Map::new();
        if is_callable(kind) {
            data.insert("params".into(), Value::Array(s.params.iter().map(|(n, t)| json!({ "name": n, "type": t })).collect()));
        }
        sym_ent.push(ents.len());
        ents.push(Ent { id, kind, name: s.name.clone(), qname: qname.clone(), start: s.start_line, end: s.end_line, sig_line: Some(s.decl_line), hash_lines: Some((s.start_line, s.end_line)), doc, parent_id: file_id.clone(), roles: roles_for(kind, &qname, path, test_file), data });
    }
    for (i, s) in raws.syms.iter().enumerate() {
        if let Some(p) = s.parent {
            ents[sym_ent[i]].parent_id = ents[sym_ent[p]].id.clone();
        }
    }
    let nsyms = raws.syms.len();
    for e in &ents[first_sym..first_sym + nsyms] {
        edges.push(json!({ "src": e.parent_id, "dst": e.id, "type": "CONTAINS", "provenance": "extracted", "line": e.start }));
    }
    let callable: Vec<usize> = (first_sym..first_sym + nsyms).filter(|&i| is_callable(ents[i].kind)).collect();
    // Innermost function/method containing a line.
    let enclosing = |ents: &[Ent], line: u32| -> Option<usize> {
        let mut best: Option<usize> = None;
        for &i in &callable {
            let e = &ents[i];
            if e.start <= line && e.end >= line && best.is_none_or(|b| (e.end - e.start) < (ents[b].end - ents[b].start)) {
                best = Some(i);
            }
        }
        best
    };

    // ---------- inheritance ----------
    for (i, s) in raws.syms.iter().enumerate() {
        let e = &ents[sym_ent[i]];
        if !matches!(e.kind, "class" | "interface") {
            continue;
        }
        for (ty, name, prov) in &s.bases {
            refs.push(json!({ "src": e.id, "type": ty, "target_name": name, "line": e.start, "provenance": prov }));
        }
    }

    // ---------- imports ----------
    let mut seen_specs = HashSet::new();
    let specs: Vec<&(String, u32)> = raws.imports.iter().filter(|(s, _)| seen_specs.insert(s.as_str())).collect();
    for (spec, ln) in &specs {
        refs.push(json!({ "src": file_id, "type": "IMPORTS", "target_name": spec, "line": ln, "data": { "spec": spec } }));
    }
    let mut bindings: Vec<(String, String, String)> = Vec::new();
    for b in &raws.bindings {
        match bindings.iter_mut().find(|x| x.0 == b.local) {
            Some(x) => *x = (b.local.clone(), b.spec.clone(), b.imported.clone()),
            None => bindings.push((b.local.clone(), b.spec.clone(), b.imported.clone())),
        }
    }
    let imports: Vec<Value> = bindings.iter().map(|(l, s, i)| json!({ "local": l, "spec": s, "imported": i })).collect();

    // ---------- calls, data access, environment, per callable ----------
    let mut test_calls = Vec::new();
    for &ei in &callable {
        let (start, end, si) = (ents[ei].start, ents[ei].end, ei - first_sym);
        if end - start > 2000 {
            continue;
        }
        let sym = &raws.syms[si];
        let cap = end.min(start + 1500);
        let body = src.slice(start, cap);
        let lo = raws.calls.partition_point(|c| c.byte < sym.start_byte);
        let mut seen = HashSet::new();
        let mut n = 0;
        let eid = ents[ei].id.clone();
        for c in raws.calls[lo..].iter().take_while(|c| c.byte < sym.end_byte) {
            if c.line > cap || (c.name == ents[ei].name && c.receiver.is_none()) {
                continue;
            }
            if !seen.insert((c.receiver.clone(), c.name.clone())) {
                continue;
            }
            n += 1;
            if n > MAX_REFS_PER_SYMBOL {
                break;
            }
            test_calls.push(json!({ "src": eid, "type": if test_file { "TESTS" } else { "CALLS" }, "target_name": c.name, "line": c.line, "data": { "receiver": c.receiver } }));
        }
        let strs: Vec<(String, u32)> = raws.strings.iter().filter(|s| s.start >= sym.start_byte && s.end <= sym.end_byte && s.line <= cap).map(|s| (text[s.start..s.end].to_string(), s.line)).collect();
        for d in text::data_access(&body, start, &strs) {
            refs_push_access(&mut refs, &eid, &d);
            if d.provenance == "extracted" {
                ents[ei].roles.insert("data_access".into(), json!("extracted"));
            } else if !ents[ei].roles.contains_key("data_access") {
                ents[ei].roles.insert("data_access".into(), json!("heuristic"));
            }
        }
        for (key, ln) in text::env_reads(&body, start) {
            refs.push(json!({ "src": eid, "type": "USES", "target_name": format!("env:{key}"), "line": ln, "provenance": "extracted", "data": { "config": key } }));
        }
        if text::sends_response(&body) {
            ents[ei].data.insert("sendsResponse".into(), json!(true));
        }
        if text::consumes_response(&body) {
            ents[ei].data.insert("consumesResponse".into(), json!(true));
        }
    }
    refs.extend(test_calls);

    // Bare-specifier imports: dependencies and external integrations.
    for (spec, ln) in &specs {
        if PROJECT_SPEC.is_match(spec) || PROJECT_EXT.is_match(spec) || SCHEME_SPEC.is_match(spec) {
            continue;
        }
        let pkg = if spec.starts_with('@') { spec.split('/').take(2).collect::<Vec<_>>().join("/") } else { spec.split('/').next().unwrap_or("").to_string() };
        if !pkg.is_empty() {
            refs.push(json!({ "src": file_id, "type": "USES", "target_name": format!("pkg:{pkg}"), "line": ln, "provenance": "extracted", "data": { "package": pkg } }));
        }
    }
    for (name, ln) in text::middleware(&src) {
        refs.push(json!({ "src": file_id, "type": "USES", "target_name": name, "line": ln, "data": { "role": "middleware" } }));
    }

    // ---------- routes ----------
    let file_routes = text::extract_routes(&src);
    let route_lines: HashSet<u32> = file_routes.iter().map(|r| r.line).collect();
    let mut all_routes: Vec<(String, String, u32, bool)> = file_routes.iter().map(|r| (r.method.clone(), r.path.clone(), r.line, false)).collect();
    if let Some((m, p)) = text::file_route(path) {
        all_routes.push((m, p, 1, true));
    }
    let sym_ids: Vec<usize> = (first_sym..first_sym + nsyms).collect();
    let mut route_ents: Vec<usize> = Vec::new();
    for (method, rpath, rline, file_based) in all_routes {
        let name = format!("{method} {rpath}");
        let id = dedupe(&mut ids, format!("route:{path}#{name}"));
        let line_text = src.line(rline);
        let mut data = Map::new();
        data.insert("method".into(), json!(method));
        data.insert("path".into(), json!(rpath));
        data.insert("fileBased".into(), json!(file_based));
        if method == "PAGE" {
            data.insert("page".into(), json!(true));
        }
        let mut roles = Map::new();
        roles.insert("controller".into(), json!("extracted"));
        let ri = ents.len();
        ents.push(Ent { id: id.clone(), kind: "route", name: name.clone(), qname: name, start: rline, end: rline, sig_line: Some(rline), hash_lines: Some((rline, rline)), doc: String::new(), parent_id: file_id.clone(), roles, data });
        route_ents.push(ri);
        edges.push(json!({ "src": file_id, "dst": id, "type": "CONTAINS", "provenance": "extracted", "line": rline }));
        if file_based {
            let h = sym_ids.iter().find(|&&i| FILE_HANDLER.is_match(&ents[i].name));
            if let Some(&h) = h {
                edges.push(json!({ "src": id, "dst": ents[h].id, "type": "ROUTES_TO", "provenance": "framework-rule", "line": ents[h].start, "data": { "role": "handler" } }));
            } else if let Some(&h) = sym_ids.first() {
                edges.push(json!({ "src": id, "dst": ents[h].id, "type": "ROUTES_TO", "provenance": "heuristic", "line": ents[h].start, "data": { "role": "handler", "note": "first function in a file-based route" } }));
            }
            continue;
        }
        if DECORATOR_LINE.is_match(line_text) {
            // Decorator / annotation route: the function it decorates (its attribute lines are inside its range) or the next one within a few lines.
            let h = sym_ids.iter().copied().find(|&i| {
                let (s, ri2) = (&raws.syms[i - first_sym], rline);
                is_callable(ents[i].kind) && ((s.start_line <= ri2 && ri2 < s.decl_line) || (s.start_line > ri2 && s.start_line <= ri2 + 6))
            });
            if let Some(h) = h {
                let hstart = ents[h].start;
                edges.push(json!({ "src": id, "dst": ents[h].id, "type": "ROUTES_TO", "provenance": "framework-rule", "line": hstart, "data": { "role": "handler" } }));
                // Other decorators on the same function are middleware (auth checks, guards, rate limits).
                let mut l = hstart as i64 - 1;
                while l >= (rline as i64 - 4).max(1) {
                    if l as u32 != rline {
                        let lt = src.line(l as u32);
                        if let Some(d) = DECO_NAME.captures(lt) {
                            let full = &d[1];
                            let name = full.rsplit('.').next().unwrap_or(full);
                            let head = full.split('.').next().unwrap_or(full);
                            if !(DECO_SKIP_HEAD.is_match(head) || DECO_SKIP_NAME.is_match(name)) {
                                let target = USE_GUARDS.captures(lt).map(|g| g[1].rsplit('.').next().unwrap_or("").to_string()).unwrap_or_else(|| name.to_string());
                                refs.push(json!({ "src": null, "dst": id, "direction": "in", "type": "HANDLES", "target_name": target, "line": l, "data": { "role": "middleware", "decorator": true } }));
                            }
                        }
                    }
                    l -= 1;
                }
            }
            continue;
        }
        let (names, inline) = text::registration_args(line_text);
        if inline {
            let end_idx = text::inline_end(lines, rline as usize - 1);
            let end_line = end_idx as u32 + 1;
            ents[ri].end = end_line;
            ents[ri].hash_lines = Some((rline, end_line));
            ents[ri].data.insert("inlineHandler".into(), json!(true));
            let mut seen = HashSet::new();
            for c in raws.calls.iter().filter(|c| c.line >= rline && c.line <= end_line) {
                if ROUTE_VERB_CALL.is_match(&c.name) && c.line == rline {
                    continue;
                }
                if seen.insert((c.receiver.clone(), c.name.clone())) {
                    refs.push(json!({ "src": id, "type": "CALLS", "target_name": c.name, "line": c.line, "data": { "receiver": c.receiver } }));
                }
            }
            let body = src.slice(rline, end_line);
            let strs: Vec<(String, u32)> = raws.strings.iter().filter(|s| s.line >= rline && s.line <= end_line).map(|s| (text[s.start..s.end].to_string(), s.line)).collect();
            for d in text::data_access(&body, rline, &strs) {
                refs_push_access(&mut refs, &id, &d);
            }
            if text::sends_response(&body) {
                ents[ri].data.insert("sendsResponse".into(), json!(true));
            }
            for n in &names {
                refs.push(json!({ "src": null, "dst": id, "direction": "in", "type": "HANDLES", "target_name": n.name, "line": rline, "data": { "role": "middleware", "receiver": n.receiver } }));
            }
        } else if let Some(handler) = names.last() {
            refs.push(json!({ "src": id, "type": "ROUTES_TO", "target_name": handler.name, "line": rline, "data": { "role": "handler", "receiver": handler.receiver } }));
            for n in &names[..names.len() - 1] {
                refs.push(json!({ "src": null, "dst": id, "direction": "in", "type": "HANDLES", "target_name": n.name, "line": rline, "data": { "role": "middleware", "receiver": n.receiver } }));
            }
        } else if let Some(enc) = enclosing(&ents, rline) {
            edges.push(json!({ "src": id, "dst": ents[enc].id, "type": "ROUTES_TO", "provenance": "heuristic", "line": rline, "data": { "role": "handler", "note": "registered inside this function; handler not named on the line" } }));
        }
    }

    // ---------- client-side HTTP calls ----------
    for c in text::client_calls(&src) {
        if route_lines.contains(&c.line) {
            continue;
        }
        let enc = enclosing(&ents, c.line).map(|i| ents[i].id.clone()).unwrap_or_else(|| file_id.clone());
        let host = EXT_HOST.captures(src.line(c.line)).map(|m| m[1].to_string());
        let external = host.as_ref().is_some_and(|h| !LOCAL_HOST.is_match(h));
        let target = if external { format!("ext:{}", host.clone().unwrap_or_default()) } else { format!("{} {}", if c.method.is_empty() { "ANY" } else { &c.method }, c.path) };
        let mut r = json!({ "src": enc, "type": "REQUESTS", "target_name": target, "line": c.line, "data": { "method": c.method, "path": c.path, "partial": c.partial, "external": external, "host": host } });
        if external {
            r["provenance"] = json!("extracted");
        }
        refs.push(r);
    }

    // ---------- UI: strings and wired handlers ----------
    let u = text::extract_ui(&src);
    for (t, ln) in &u.strings {
        ui.push(json!({ "line": ln, "text": t }));
    }
    let mut seen_ui = HashSet::new();
    for (handler, hline) in &u.handlers {
        if !seen_ui.insert(format!("{hline}:{handler}")) {
            continue;
        }
        let line_text = src.line(*hline);
        let event = UI_EVENT.captures(line_text).and_then(|c| (1..=6).find_map(|i| c.get(i)).map(|m| m.as_str().to_lowercase())).unwrap_or_else(|| "event".into());
        let label = u.strings.iter().find(|s| s.1 == *hline).map(|s| s.0.clone()).unwrap_or_else(|| handler.clone());
        let id = dedupe(&mut ids, format!("ui:{path}:{hline}:{handler}"));
        let selectors: Vec<&String> = u.strings.iter().filter(|s| s.1 == *hline).map(|s| &s.0).collect();
        let mut data = Map::new();
        data.insert("event".into(), json!(event));
        data.insert("label".into(), json!(label));
        data.insert("handler".into(), json!(handler));
        data.insert("selectors".into(), json!(selectors));
        ents.push(Ent { id: id.clone(), kind: "ui_event", name: format!("{event} {label}"), qname: format!("{event}:{label}"), start: *hline, end: *hline, sig_line: Some(*hline), hash_lines: Some((*hline, *hline)), doc: String::new(), parent_id: file_id.clone(), roles: Map::new(), data });
        let owner = enclosing(&ents, *hline);
        match owner {
            Some(o) => edges.push(json!({ "src": ents[o].id, "dst": id, "type": "RENDERS", "provenance": "extracted", "line": hline })),
            None => edges.push(json!({ "src": file_id, "dst": id, "type": "CONTAINS", "provenance": "extracted", "line": hline })),
        }
        refs.push(json!({ "src": id, "type": "TRIGGERS", "target_name": handler, "line": hline, "data": {} }));
    }
    // JSX: <Checkout ... /> renders the Checkout component.
    if COMPONENT_EXT.is_match(path) {
        let mut seen = HashSet::new();
        for (name, ln) in &raws.jsx {
            let owner = enclosing(&ents, *ln).map(|i| ents[i].id.clone());
            if !seen.insert(format!("{}:{name}", owner.as_deref().unwrap_or("undefined"))) {
                continue;
            }
            refs.push(json!({ "src": owner.unwrap_or_else(|| file_id.clone()), "type": "RENDERS", "target_name": name, "line": ln, "data": {} }));
        }
    }
    for (p, ln) in text::doc_mentions(&src) {
        refs.push(json!({ "src": null, "dst": file_id, "direction": "in", "type": "DOCUMENTS", "target_name": p, "line": ln, "data": { "mention": "path" } }));
    }
    for (table, ln) in text::model_tables(&src) {
        let owner = sym_ids.iter().rev().find(|&&i| ents[i].kind == "class" && ents[i].start <= ln && ents[i].end >= ln).copied();
        let id = dedupe(&mut ids, format!("table:{}@{path}", table.to_lowercase()));
        let mut data = Map::new();
        data.insert("declared".into(), json!(true));
        data.insert("via".into(), json!("model"));
        data.insert("model".into(), json!(owner.map(|o| ents[o].name.clone())));
        ents.push(Ent { id: id.clone(), kind: "db_table", name: table.to_lowercase(), qname: table.clone(), start: ln, end: ln, sig_line: Some(ln), hash_lines: Some((ln, ln)), doc: String::new(), parent_id: owner.map_or_else(|| file_id.clone(), |o| ents[o].id.clone()), roles: Map::new(), data });
        if let Some(o) = owner {
            edges.push(json!({ "src": ents[o].id, "dst": id, "type": "USES", "provenance": "extracted", "line": ln, "data": { "role": "model_table" } }));
        }
    }

    // ---------- chunks ----------
    let mut covered = vec![false; nlines as usize + 2];
    let mark = |covered: &mut Vec<bool>, a: u32, b: u32| {
        for l in a..=b.min(nlines + 1) {
            covered[l as usize] = true;
        }
    };
    for &i in &sym_ids {
        let e = &ents[i];
        if matches!(e.kind, "class" | "interface") {
            let members: Vec<String> = sym_ids.iter().filter(|&&m| ents[m].parent_id == e.id).map(|&m| format!("{} (line {})", ents[m].name, ents[m].start)).collect();
            if members.is_empty() {
                chunks.push(chunk(&format!("{}::0", e.id), &e.id, e.start, e.end, e.kind, &e.qname, (e.start, e.end.min(e.start - 1 + MAX_BODY)), None));
                mark(&mut covered, e.start, e.end);
            } else {
                chunks.push(chunk(&format!("{}::0", e.id), &e.id, e.start, e.end, e.kind, &e.qname, (e.start, e.end.min(e.start + 3)), Some(members.join(", "))));
            }
            continue;
        }
        mark(&mut covered, e.start, e.end);
        let total = e.end - e.start + 1;
        let size = MAX_BODY;
        let (mut part, mut start) = (0u32, e.start);
        while start <= e.end {
            let end = e.end.min(start + size - 1);
            let mut c = chunk(&format!("{}::{part}", e.id), &e.id, start, end, e.kind, &e.qname, (start, end), None);
            c["part"] = json!(part);
            c["parts"] = json!(total.div_ceil(size - 10));
            chunks.push(c);
            if end >= e.end {
                break;
            }
            part += 1;
            start += size - 10;
        }
    }
    for &ri in &route_ents {
        let r = &ents[ri];
        mark(&mut covered, r.start, r.end);
        chunks.push(chunk(&format!("{}::0", r.id), &r.id, r.start, r.end, "route", &r.name, (r.start, r.end), None));
    }
    // Module-level code no symbol covers (top-level wiring, scripts): windows.
    let mut start: Option<u32> = None;
    let flush = |chunks: &mut Vec<Value>, start: &mut Option<u32>, end: u32| {
        let Some(s) = start.take() else { return };
        if (s..=end).any(|l| {
            let t = src.line(l);
            !t.trim().is_empty() && !NON_COMMENT.is_match(t)
        }) {
            chunks.push(chunk(&format!("{file_id}::m{s}"), &file_id, s, end, "module", path, (s, end), None));
        }
    };
    for l in 1..=nlines {
        if covered[l as usize] {
            flush(&mut chunks, &mut start, l - 1);
            continue;
        }
        if start.is_none() {
            start = Some(l);
        }
        if l - start.unwrap() + 1 >= WINDOW {
            flush(&mut chunks, &mut start, l);
        }
    }
    flush(&mut chunks, &mut start, nlines);
    for c in chunks.iter_mut() {
        c["file"] = json!(path);
        c["lang"] = json!(lang_name);
        c["origin_file"] = json!(path);
    }

    let entities: Vec<Value> = ents.iter().map(|e| e.to_json(path, lang_name)).collect();
    let mut file = json!({ "path": path, "kind": file_kind, "lang": lang_name, "lines": nlines });
    if raws.has_errors {
        file["hasErrors"] = json!(true);
    }
    json!({ "file": file, "entities": entities, "edges": edges, "refs": refs, "ui": ui, "chunks": chunks, "imports": imports })
}

fn refs_push_access(refs: &mut Vec<Value>, src: &str, d: &text::Access) {
    refs.push(json!({ "src": src, "type": if d.write { "MODIFIES" } else { "QUERIES" }, "target_name": d.table, "line": d.line, "provenance": d.provenance, "data": { "via": d.via } }));
}

#[allow(clippy::too_many_arguments)]
fn chunk(id: &str, entity_id: &str, start: u32, end: u32, kind: &str, name: &str, lines: (u32, u32), members: Option<String>) -> Value {
    let mut c = json!({ "id": id, "entity_id": entity_id, "start_line": start, "end_line": end, "kind": kind, "name": name, "lines": [lines.0, lines.1] });
    if let Some(m) = members {
        c["members"] = json!(m);
    }
    c
}
