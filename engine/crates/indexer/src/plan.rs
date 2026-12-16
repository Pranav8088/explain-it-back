//! Static tracepoint planner: from an entry function, follow the code (calls resolved through same-file definitions,
//! imports, `this`, declared C# types and dependency-injection registrations), then choose where a non-pausing tracepoint
//! gives the most information and which variables it should read.
//!
//! The rule that shapes everything here: a link is only followed when the code proves it. Dynamic dispatch, external
//! libraries and ambiguous names go to `skipped` with a reason; they are never guessed. Secret-looking and personal
//! variable names are never offered as captures.
use crate::csharp::{self, CsFacts};
use crate::{Lang, Parsers};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;
use tree_sitter::Node as TsNode;

pub const DEFAULT_DEPTH: u32 = 4;
pub const MAX_DEPTH: u32 = 8;
pub const DEFAULT_POINTS: usize = 8;
pub const MAX_POINTS: usize = 8;
const MAX_CHAIN: usize = 40;
const MAX_SKIPPED: usize = 40;
const MAX_CAPTURE: usize = 8;
const MAX_PARAMS: usize = 12;

// ---------------------------------------------------------------- public input / output

#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub file: String,
    pub line: Option<u32>,
    /// `login`, or `AuthController.Login` (type and method).
    pub func: Option<String>,
    /// Functions that run before the entry on the same route (Express-style middleware): they are planned too.
    pub middleware: Vec<Entry>,
}

#[derive(Debug, Clone)]
pub struct Options {
    pub max_depth: u32,
    pub max_points: usize,
}

impl Default for Options {
    fn default() -> Self {
        Options { max_depth: DEFAULT_DEPTH, max_points: DEFAULT_POINTS }
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ChainItem {
    #[serde(rename = "fn")]
    pub func: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub ty: Option<String>,
    pub file: String,
    pub line: u32,
    #[serde(rename = "endLine")]
    pub end_line: u32,
    pub depth: u32,
    pub via: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Point {
    pub file: String,
    pub line: u32,
    pub name: String,
    pub capture: Vec<String>,
    /// Parameters whose names look secret or personal: still watched, but by TYPE only (`{t, redacted: true}`: no length,
    /// no keys, no value). Names only here, never values.
    #[serde(rename = "typeOnly", skip_serializing_if = "Vec::is_empty")]
    pub type_only: Vec<String>,
    pub reason: String,
    pub role: &'static str,
    pub depth: u32,
}

#[derive(Debug, Serialize, PartialEq, Clone)]
pub struct Skip {
    #[serde(rename = "fn")]
    pub func: String,
    pub why: String,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct Stats {
    pub files: usize,
    pub functions: usize,
    pub edges: usize,
    pub visited: usize,
    pub ms: u64,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct Plan {
    pub chain: Vec<ChainItem>,
    pub points: Vec<Point>,
    pub skipped: Vec<Skip>,
    pub notes: Vec<String>,
    pub stats: Stats,
}

// ---------------------------------------------------------------- what counts as project code

/// Project source only: never dependencies, build output, generated or test code.
pub fn is_project_path(rel: &str) -> bool {
    let p = rel.replace('\\', "/");
    let lower = p.to_ascii_lowercase();
    const SKIP_DIRS: [&str; 18] = [
        "node_modules", "bin", "obj", "dist", "build", "out", "target", ".next", ".nuxt", ".git", "coverage", "vendor", "__tests__", "tests", "test", "spec", "specs", "e2e",
    ];
    let mut segs: Vec<&str> = lower.split('/').collect();
    let file = segs.pop().unwrap_or("");
    if segs.iter().any(|s| SKIP_DIRS.contains(s) || s.ends_with(".tests") || s.ends_with(".test")) {
        return false;
    }
    !(file.ends_with(".d.ts")
        || file.contains(".min.")
        || file.contains(".test.")
        || file.contains(".spec.")
        || file.ends_with("tests.cs")
        || file.ends_with("test.cs"))
}

/// Same idea as isSensitiveKey in the Node side: a variable whose name looks secret or personal is captured by type only.
pub fn is_sensitive_name(name: &str) -> bool {
    const WORDS: [&str; 40] = [
        "password", "passwd", "pass", "pwd", "passphrase", "secret", "secrets", "token", "tokens", "key", "keys", "auth", "authorization", "cookie", "cookies",
        "session", "credential", "credentials", "cred", "creds", "bearer", "jwt", "ssn", "card", "cvv", "iban", "passport", "email", "mail", "phone", "mobile",
        "otp", "pin", "salt", "hash", "dob", "birthday", "address", "apikey", "signature",
    ];
    words_of(name).iter().any(|w| WORDS.contains(&w.as_str()) || w.starts_with("passw") || w.starts_with("secret") || w.starts_with("credential") || w.starts_with("token"))
}

fn words_of(name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for ch in name.chars() {
        if !ch.is_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            prev_lower = false;
            continue;
        }
        if ch.is_uppercase() && prev_lower && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        prev_lower = ch.is_lowercase() || ch.is_ascii_digit();
        cur.extend(ch.to_lowercase());
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

// Too common to link across files by name alone (same list, in spirit, as COMMON_NAMES in src/indexer/build.js).
const COMMON_NAMES: &str = "get set has put add run call apply bind push pop map filter reduce find foreach some every join split save load init start stop open close send emit on off once then catch finally log error warn info debug trace update delete create remove insert render handle handler process parse format tostring valueof main test describe it expect next done resolve reject query exec execute fetch request read write print len str int list dict append extend items keys values sort reverse copy clone clear reset size count length index slice splice concat includes indexof match replace trim lower upper encode decode serialize deserialize validate check use connect disconnect listen dispatch subscribe unsubscribe setstate usestate useeffect usememo usecallback useref json text status sleep wait require import export default new super";

fn is_common(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    COMMON_NAMES.split(' ').any(|c| c == l)
}

const JS_GLOBALS: [&str; 34] = [
    "Number", "String", "Boolean", "Array", "Object", "Symbol", "BigInt", "Promise", "Error", "TypeError", "Date", "RegExp", "Map", "Set", "WeakMap", "parseInt", "parseFloat",
    "isNaN", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "fetch", "require", "encodeURIComponent", "decodeURIComponent", "atob", "btoa", "structuredClone",
    "queueMicrotask", "JSON", "Math", "console", "Buffer",
];
const IGNORED_RECEIVERS: [&str; 22] = [
    "console", "JSON", "Math", "Object", "Array", "Promise", "process", "Buffer", "Date", "Number", "String", "window", "document", "res", "req", "response", "request", "reply",
    "Reflect", "Symbol", "Intl", "globalThis",
];

// ---------------------------------------------------------------- JS / TS / TSX facts

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub name: String,
    pub ty: String,
}

#[derive(Debug, Clone)]
pub struct Func {
    pub name: String,
    pub owner: Option<String>,
    pub line: u32,
    pub end_line: u32,
    pub body_line: Option<u32>,
    pub params: Vec<Param>,
}

#[derive(Debug, Clone)]
pub struct PCall {
    pub func: usize,
    pub name: String,
    pub member: bool,
    pub object: Option<String>,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct Binding {
    pub local: String,
    pub spec: String,
    /// The exported name, `default`, or `*` (the whole module).
    pub imported: String,
}

#[derive(Debug, Default)]
pub struct JsFacts {
    pub funcs: Vec<Func>,
    pub calls: Vec<PCall>,
    pub bindings: Vec<Binding>,
    pub stars: Vec<String>,
    pub default_export: Option<String>,
}

fn txt<'a>(n: TsNode, src: &'a [u8]) -> &'a str {
    std::str::from_utf8(&src[n.byte_range()]).unwrap_or("")
}
fn ln(n: TsNode) -> u32 {
    n.start_position().row as u32 + 1
}
fn end_ln(n: TsNode) -> u32 {
    n.end_position().row as u32 + 1
}
fn unquote(s: &str) -> String {
    s.trim_matches(|c| c == '"' || c == '\'' || c == '`').to_string()
}
fn is_fn_kind(k: &str) -> bool {
    matches!(k, "arrow_function" | "function_expression" | "function" | "generator_function")
}

struct JsWalk<'a> {
    src: &'a [u8],
    f: JsFacts,
}

impl JsWalk<'_> {
    fn pattern_names(&self, n: TsNode, out: &mut Vec<String>) {
        match n.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => out.push(txt(n, self.src).to_string()),
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(l) = n.child_by_field_name("left") {
                    self.pattern_names(l, out);
                }
            }
            "pair_pattern" => {
                if let Some(v) = n.child_by_field_name("value") {
                    self.pattern_names(v, out);
                }
            }
            "required_parameter" | "optional_parameter" => {
                if let Some(p) = n.child_by_field_name("pattern").or_else(|| n.named_child(0)) {
                    self.pattern_names(p, out);
                }
            }
            "object_pattern" | "array_pattern" | "rest_pattern" => {
                let mut c = n.walk();
                let kids: Vec<TsNode> = n.named_children(&mut c).collect();
                for k in kids {
                    self.pattern_names(k, out);
                }
            }
            _ => {}
        }
    }

    fn params_of(&self, f: TsNode) -> Vec<Param> {
        let mut out = Vec::new();
        let one = |p: TsNode, out: &mut Vec<Param>, this: &Self| {
            let mut names = Vec::new();
            this.pattern_names(p, &mut names);
            let ty = p.child_by_field_name("type").map(|t| txt(t, this.src).trim_start_matches(':').trim().to_string()).unwrap_or_default();
            let single = names.len() == 1 && matches!(p.kind(), "required_parameter" | "optional_parameter" | "identifier");
            for n in names {
                if n != "this" {
                    out.push(Param { name: n, ty: if single { ty.clone() } else { String::new() } });
                }
            }
        };
        if let Some(list) = f.child_by_field_name("parameters") {
            let mut c = list.walk();
            let kids: Vec<TsNode> = list.named_children(&mut c).filter(|k| k.kind() != "comment").collect();
            for k in kids {
                one(k, &mut out, self);
            }
        } else if let Some(p) = f.child_by_field_name("parameter") {
            one(p, &mut out, self);
        }
        out.truncate(MAX_PARAMS);
        out
    }

    fn add_func(&mut self, name: &str, owner: Option<String>, at: TsNode, f: TsNode) -> usize {
        let body_line = f.child_by_field_name("body").and_then(|b| {
            if b.kind() == "statement_block" {
                let mut c = b.walk();
                let first = b.named_children(&mut c).find(|k| k.kind() != "comment").map(ln);
                first
            } else {
                Some(ln(b))
            }
        });
        let params = self.params_of(f);
        self.f.funcs.push(Func { name: name.to_string(), owner, line: ln(at), end_line: end_ln(f), body_line, params });
        self.f.funcs.len() - 1
    }

    fn rec(&mut self, n: TsNode, cur: Option<usize>, class: &Option<String>) {
        let mut c = n.walk();
        let kids: Vec<TsNode> = n.children(&mut c).collect();
        for k in kids {
            self.visit(k, cur, class);
        }
    }

    fn require_bindings(&mut self, pattern: TsNode, value: TsNode) -> bool {
        if value.kind() != "call_expression" {
            return false;
        }
        let is_require = value.child_by_field_name("function").is_some_and(|f| f.kind() == "identifier" && txt(f, self.src) == "require");
        let spec = value.child_by_field_name("arguments").and_then(|a| {
            let mut c = a.walk();
            let s = a.named_children(&mut c).find(|x| x.kind() == "string").map(|x| unquote(txt(x, self.src)));
            s
        });
        let (true, Some(spec)) = (is_require, spec) else { return false };
        match pattern.kind() {
            "identifier" => self.f.bindings.push(Binding { local: txt(pattern, self.src).to_string(), spec, imported: "*".into() }),
            "object_pattern" => {
                let mut c = pattern.walk();
                let kids: Vec<TsNode> = pattern.named_children(&mut c).collect();
                for k in kids {
                    match k.kind() {
                        "shorthand_property_identifier_pattern" => {
                            let nm = txt(k, self.src).to_string();
                            self.f.bindings.push(Binding { local: nm.clone(), spec: spec.clone(), imported: nm });
                        }
                        "pair_pattern" => {
                            let key = k.child_by_field_name("key").map(|x| txt(x, self.src).to_string());
                            let val = k.child_by_field_name("value").filter(|v| v.kind() == "identifier").map(|x| txt(x, self.src).to_string());
                            if let (Some(key), Some(val)) = (key, val) {
                                self.f.bindings.push(Binding { local: val, spec: spec.clone(), imported: key });
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        true
    }

    fn visit(&mut self, n: TsNode, cur: Option<usize>, class: &Option<String>) {
        match n.kind() {
            "export_statement" => {
                let mut c = n.walk();
                let kids: Vec<TsNode> = n.children(&mut c).collect();
                let source = n.child_by_field_name("source").map(|s| unquote(txt(s, self.src)));
                let is_default = kids.iter().any(|k| k.kind() == "default");
                for k in &kids {
                    match k.kind() {
                        "export_clause" => {
                            if let Some(spec) = &source {
                                let mut cc = k.walk();
                                let specs: Vec<TsNode> = k.named_children(&mut cc).filter(|x| x.kind() == "export_specifier").collect();
                                for sp in specs {
                                    let name = sp.child_by_field_name("name").map(|x| txt(x, self.src).to_string()).unwrap_or_default();
                                    let alias = sp.child_by_field_name("alias").map(|x| txt(x, self.src).to_string()).unwrap_or_else(|| name.clone());
                                    if !name.is_empty() {
                                        self.f.bindings.push(Binding { local: alias, spec: spec.clone(), imported: name });
                                    }
                                }
                            }
                        }
                        "function_declaration" | "generator_function_declaration" | "class_declaration" if is_default => {
                            self.f.default_export = k.child_by_field_name("name").map(|x| txt(x, self.src).to_string());
                        }
                        "identifier" if is_default => self.f.default_export = Some(txt(*k, self.src).to_string()),
                        _ => {}
                    }
                }
                if source.is_some() && !kids.iter().any(|k| k.kind() == "export_clause") {
                    self.f.stars.extend(source);
                }
                for k in kids {
                    self.visit(k, cur, class);
                }
            }
            "import_statement" => {
                let Some(spec) = n.child_by_field_name("source").map(|s| unquote(txt(s, self.src))) else { return };
                let mut c = n.walk();
                let clauses: Vec<TsNode> = n.named_children(&mut c).filter(|x| x.kind() == "import_clause").collect();
                for cl in clauses {
                    let mut cc = cl.walk();
                    let kids: Vec<TsNode> = cl.named_children(&mut cc).collect();
                    for k in kids {
                        match k.kind() {
                            "identifier" => self.f.bindings.push(Binding { local: txt(k, self.src).to_string(), spec: spec.clone(), imported: "default".into() }),
                            "namespace_import" => {
                                let mut nc = k.walk();
                                let id = k.named_children(&mut nc).find(|x| x.kind() == "identifier").map(|x| txt(x, self.src).to_string());
                                if let Some(local) = id {
                                    self.f.bindings.push(Binding { local, spec: spec.clone(), imported: "*".into() });
                                }
                            }
                            "named_imports" => {
                                let mut nc = k.walk();
                                let specs: Vec<TsNode> = k.named_children(&mut nc).filter(|x| x.kind() == "import_specifier").collect();
                                for sp in specs {
                                    let name = sp.child_by_field_name("name").map(|x| txt(x, self.src).to_string()).unwrap_or_default();
                                    let alias = sp.child_by_field_name("alias").map(|x| txt(x, self.src).to_string()).unwrap_or_else(|| name.clone());
                                    if !name.is_empty() {
                                        self.f.bindings.push(Binding { local: alias, spec: spec.clone(), imported: name });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            "function_declaration" | "generator_function_declaration" => {
                let name = n.child_by_field_name("name").map(|x| txt(x, self.src).to_string()).unwrap_or_default();
                if name.is_empty() {
                    return self.rec(n, cur, class);
                }
                let idx = self.add_func(&name, None, n, n);
                self.rec(n, Some(idx), class);
            }
            "class_declaration" | "abstract_class_declaration" => {
                let name = n.child_by_field_name("name").map(|x| txt(x, self.src).to_string());
                self.rec(n, cur, &name);
            }
            "method_definition" => {
                let name = n.child_by_field_name("name").map(|x| txt(x, self.src).trim_start_matches('#').to_string()).unwrap_or_default();
                if name.is_empty() || name.starts_with('[') {
                    return self.rec(n, cur, class);
                }
                let idx = self.add_func(&name, class.clone(), n, n);
                self.rec(n, Some(idx), class);
            }
            "field_definition" | "public_field_definition" => {
                let name = n.child_by_field_name("property").or_else(|| n.child_by_field_name("name")).map(|x| txt(x, self.src).to_string()).unwrap_or_default();
                match n.child_by_field_name("value").filter(|v| is_fn_kind(v.kind())) {
                    Some(v) if !name.is_empty() => {
                        let idx = self.add_func(&name, class.clone(), n, v);
                        self.rec(v, Some(idx), class);
                    }
                    _ => self.rec(n, cur, class),
                }
            }
            "variable_declarator" => {
                let name_node = n.child_by_field_name("name");
                let value = n.child_by_field_name("value");
                match (name_node, value) {
                    (Some(nm), Some(v)) if nm.kind() == "identifier" && is_fn_kind(v.kind()) => {
                        let idx = self.add_func(&txt(nm, self.src).to_string(), None, n, v);
                        self.rec(v, Some(idx), class);
                    }
                    (Some(nm), Some(v)) if self.require_bindings(nm, v) => {}
                    _ => self.rec(n, cur, class),
                }
            }
            "assignment_expression" => {
                let left = n.child_by_field_name("left");
                let right = n.child_by_field_name("right");
                match (left, right) {
                    (Some(l), Some(r)) if is_fn_kind(r.kind()) && matches!(l.kind(), "identifier" | "member_expression") => {
                        let name = if l.kind() == "member_expression" { l.child_by_field_name("property").map(|p| txt(p, self.src)).unwrap_or("") } else { txt(l, self.src) }.to_string();
                        if name.is_empty() {
                            return self.rec(n, cur, class);
                        }
                        let idx = self.add_func(&name, None, n, r);
                        self.rec(r, Some(idx), class);
                    }
                    _ => self.rec(n, cur, class),
                }
            }
            "pair" => {
                let key = n.child_by_field_name("key");
                let value = n.child_by_field_name("value");
                match (key, value) {
                    (Some(k), Some(v)) if is_fn_kind(v.kind()) && matches!(k.kind(), "property_identifier" | "string") => {
                        let idx = self.add_func(&unquote(txt(k, self.src)), None, n, v);
                        self.rec(v, Some(idx), class);
                    }
                    _ => self.rec(n, cur, class),
                }
            }
            "call_expression" => {
                if let (Some(from), Some(f)) = (cur, n.child_by_field_name("function")) {
                    match f.kind() {
                        "identifier" if txt(f, self.src) != "require" => {
                            self.f.calls.push(PCall { func: from, name: txt(f, self.src).to_string(), member: false, object: None, line: ln(n) });
                        }
                        "member_expression" => {
                            if let Some(p) = f.child_by_field_name("property") {
                                let object = f.child_by_field_name("object").filter(|o| matches!(o.kind(), "identifier" | "this")).map(|o| txt(o, self.src).to_string());
                                self.f.calls.push(PCall { func: from, name: txt(p, self.src).to_string(), member: true, object, line: ln(n) });
                            }
                        }
                        _ => {}
                    }
                }
                self.rec(n, cur, class);
            }
            _ => self.rec(n, cur, class),
        }
    }
}

/// Functions with their parameters and first body line, calls attributed to the innermost named function, and the import graph.
pub fn extract_js(parsers: &mut Parsers, path: &str, source: &[u8]) -> Option<JsFacts> {
    let lang = Lang::from_path(path)?;
    let tree = parsers.get(lang).parse(source, None)?;
    let mut w = JsWalk { src: source, f: JsFacts::default() };
    w.visit(tree.root_node(), None, &None);
    Some(w.f)
}

// ---------------------------------------------------------------- the call graph

#[derive(Debug, Clone)]
struct GNode {
    file: String,
    name: String,
    owner: Option<String>,
    line: u32,
    end_line: u32,
    body_line: Option<u32>,
    params: Vec<Param>,
    cs: bool,
}

impl GNode {
    fn display(&self) -> String {
        match &self.owner {
            Some(o) => format!("{o}.{}", self.name),
            None => self.name.clone(),
        }
    }
}

enum Res {
    Hit(usize, &'static str),
    Skip(String),
    /// A method call on a receiver whose type the code does not show: counted, not listed.
    Unknown,
    Ignore,
}

#[derive(Default)]
struct Graph {
    nodes: Vec<GNode>,
    edges: Vec<Vec<(usize, &'static str)>>,
    unresolved: Vec<Vec<Skip>>,
    unknown_receivers: Vec<u32>,
}

struct JsFile {
    path: String,
    facts: JsFacts,
    base: usize,
}

fn join_norm(dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if dir.is_empty() { Vec::new() } else { dir.split('/').collect() };
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}

const EXTS: [&str; 8] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

struct JsGraph<'a> {
    files: &'a [JsFile],
    by_path: HashMap<&'a str, usize>,
    /// (file path, name) -> node ids of functions that are not methods
    top: HashMap<(&'a str, &'a str), Vec<usize>>,
    /// (file path, name) -> node ids of methods
    methods: HashMap<(&'a str, &'a str), Vec<usize>>,
    by_name: HashMap<&'a str, Vec<usize>>,
    nodes: &'a [GNode],
}

enum Look {
    Found(usize),
    Ambiguous,
    Missing,
}

impl<'a> JsGraph<'a> {
    fn resolve_spec(&self, from: &str, spec: &str) -> Option<&'a str> {
        let dir = from.rsplit_once('/').map(|x| x.0).unwrap_or("");
        let mut bases: Vec<String> = Vec::new();
        if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
            bases.push(join_norm(dir, spec)?);
        } else if let Some(r) = spec.strip_prefix("@/").or_else(|| spec.strip_prefix("~/")) {
            bases.push(r.to_string());
            bases.push(format!("src/{r}"));
        } else if spec.starts_with("src/") || spec.starts_with("app/") || spec.starts_with("lib/") {
            bases.push(spec.to_string());
        } else {
            return None;
        }
        for b in bases {
            let mut cands: Vec<String> = vec![b.clone()];
            for e in EXTS {
                cands.push(format!("{b}{e}"));
            }
            if let Some(stem) = [".js", ".jsx", ".mjs", ".cjs"].iter().find_map(|e| b.strip_suffix(e)) {
                for e in [".ts", ".tsx", ".mts", ".cts"] {
                    cands.push(format!("{stem}{e}"));
                }
            }
            for e in EXTS {
                cands.push(format!("{b}/index{e}"));
            }
            if let Some(hit) = cands.iter().find_map(|c| self.by_path.get_key_value(c.as_str()).map(|(k, _)| *k)) {
                return Some(hit);
            }
        }
        None
    }

    fn lookup_export(&self, file: &str, name: &str, depth: u32) -> Look {
        if let Some(v) = self.top.get(&(file, name)) {
            return if v.len() == 1 { Look::Found(v[0]) } else { Look::Ambiguous };
        }
        if depth >= 4 {
            return Look::Missing;
        }
        let Some(&fi) = self.by_path.get(file) else { return Look::Missing };
        let f = &self.files[fi];
        if let Some(b) = f.facts.bindings.iter().find(|b| b.local == name) {
            if let Some(t) = self.resolve_spec(file, &b.spec) {
                return match b.imported.as_str() {
                    "default" => self.default_of(t),
                    "*" => Look::Missing,
                    imp => self.lookup_export(t, imp, depth + 1),
                };
            }
        }
        for s in &f.facts.stars {
            if let Some(t) = self.resolve_spec(file, s) {
                if let Look::Found(id) = self.lookup_export(t, name, depth + 1) {
                    return Look::Found(id);
                }
            }
        }
        Look::Missing
    }

    fn default_of(&self, file: &str) -> Look {
        let Some(&fi) = self.by_path.get(file) else { return Look::Missing };
        if let Some(d) = &self.files[fi].facts.default_export {
            if let Some(v) = self.top.get(&(file, d.as_str())) {
                return if v.len() == 1 { Look::Found(v[0]) } else { Look::Ambiguous };
            }
        }
        let tops: Vec<usize> = (0..self.files[fi].facts.funcs.len()).map(|i| self.files[fi].base + i).filter(|&id| self.nodes[id].owner.is_none()).collect();
        match tops[..] {
            [only] => Look::Found(only),
            _ => Look::Missing,
        }
    }

    fn resolve(&self, fi: usize, from: usize, c: &PCall) -> Res {
        let file = &self.files[fi];
        let path = file.path.as_str();
        let node = &self.nodes[from];
        let label = |o: Option<&str>| match o {
            Some(o) => format!("{o}.{}", c.name),
            None => c.name.clone(),
        };
        if node.params.iter().any(|p| p.name == c.name) && !c.member {
            return Res::Ignore; // calling a callback that was passed in (next, done, cb)
        }
        // A method call on a receiver whose type the code does not show: only worth a line when the project defines that name.
        let unique_global = |this: &Self| -> Res {
            if c.name.len() < 3 || is_common(&c.name) {
                return Res::Unknown;
            }
            match this.by_name.get(c.name.as_str()) {
                Some(v) => Res::Skip(format!("{}: the receiver's type is not visible in the code; the project defines {} in {} place(s)", label(c.object.as_deref()), c.name, v.len())),
                None => Res::Unknown,
            }
        };
        if !c.member {
            if JS_GLOBALS.contains(&c.name.as_str()) {
                return Res::Ignore;
            }
            if let Some(v) = self.top.get(&(path, c.name.as_str())) {
                return if v.len() == 1 { Res::Hit(v[0], "same-file") } else { Res::Skip(format!("{}: {} definitions in this file; which one runs is not decidable from the code", c.name, v.len())) };
            }
            if let Some(b) = file.facts.bindings.iter().find(|b| b.local == c.name) {
                return match self.resolve_spec(path, &b.spec) {
                    None => Res::Skip(format!("{}: external library ({})", c.name, b.spec)),
                    Some(t) => {
                        let look = match b.imported.as_str() {
                            "default" => self.default_of(t),
                            "*" => Look::Missing,
                            imp => self.lookup_export(t, imp, 0),
                        };
                        match look {
                            Look::Found(id) => Res::Hit(id, "import"),
                            Look::Ambiguous => Res::Skip(format!("{}: ambiguous, several definitions in {t}", c.name)),
                            Look::Missing => Res::Skip(format!("{}: imported from {t} but no definition was found there (dynamic export?)", c.name)),
                        }
                    }
                };
            }
            if c.name.len() >= 3 && !is_common(&c.name) {
                match self.by_name.get(c.name.as_str()).map(Vec::as_slice) {
                    Some([only]) => return Res::Hit(*only, "unique-name"),
                    Some(many) if many.len() > 1 => return Res::Skip(format!("{}: ambiguous, {} definitions in the project and none imported here", c.name, many.len())),
                    _ => {}
                }
            } else if is_common(&c.name) {
                return Res::Skip(format!("{}: common library name, not linked by name alone", c.name));
            }
            return Res::Skip(format!("{}: not defined in the project (a global, a dynamic call or an external library)", c.name));
        }
        // obj.name(...)
        let Some(obj) = c.object.as_deref() else { return unique_global(self) };
        if IGNORED_RECEIVERS.contains(&obj) {
            return Res::Ignore;
        }
        if obj == "this" {
            if let Some(owner) = &node.owner {
                let hits: Vec<usize> = self.methods.get(&(path, c.name.as_str())).into_iter().flatten().copied().filter(|&id| self.nodes[id].owner.as_ref() == Some(owner)).collect();
                if let [only] = hits[..] {
                    return Res::Hit(only, "this");
                }
            }
            return Res::Skip(format!("{}: method not found on this class (inherited or set at run time)", label(Some("this"))));
        }
        if let Some(b) = file.facts.bindings.iter().find(|b| b.local == obj) {
            let Some(t) = self.resolve_spec(path, &b.spec) else {
                return Res::Skip(format!("{}: external library ({})", label(Some(obj)), b.spec));
            };
            if b.imported == "default" || b.imported == "*" {
                match self.lookup_export(t, &c.name, 0) {
                    Look::Found(id) => return Res::Hit(id, "import"),
                    Look::Ambiguous => return Res::Skip(format!("{}: ambiguous, several definitions in {t}", label(Some(obj)))),
                    Look::Missing => {}
                }
            }
            let owner = if b.imported == "default" || b.imported == "*" { None } else { Some(b.imported.as_str()) };
            let hits: Vec<usize> = self.methods.get(&(t, c.name.as_str())).into_iter().flatten().copied().filter(|&id| owner.is_none_or(|o| self.nodes[id].owner.as_deref() == Some(o))).collect();
            return match hits[..] {
                [only] => Res::Hit(only, "import"),
                [] => Res::Skip(format!("{}: {t} has no function or method named {}", label(Some(obj)), c.name)),
                _ => Res::Skip(format!("{}: ambiguous, several methods named {} in {t}", label(Some(obj)), c.name)),
            };
        }
        if obj.chars().next().is_some_and(char::is_uppercase) {
            let hits: Vec<usize> = self.methods.get(&(path, c.name.as_str())).into_iter().flatten().copied().filter(|&id| self.nodes[id].owner.as_deref() == Some(obj)).collect();
            if let [only] = hits[..] {
                return Res::Hit(only, "same-file");
            }
        }
        unique_global(self)
    }
}

// ---------------------------------------------------------------- C# graph

fn build_cs(files: &[(String, CsFacts)], g: &mut Graph) -> usize {
    let mut ids: HashMap<(&str, &str, &str, u32), usize> = HashMap::new();
    for (path, f) in files {
        for m in &f.methods {
            let id = g.nodes.len();
            g.nodes.push(GNode {
                file: path.clone(),
                name: m.name.clone(),
                owner: Some(m.owner.clone()),
                line: m.line,
                end_line: m.end_line,
                body_line: m.body_line,
                params: m.params.iter().map(|(n, t)| Param { name: n.clone(), ty: t.clone() }).collect(),
                cs: true,
            });
            g.edges.push(Vec::new());
            g.unresolved.push(Vec::new());
            g.unknown_receivers.push(0);
            ids.insert((path.as_str(), m.owner.as_str(), m.name.as_str(), m.line), id);
        }
    }
    let edges = csharp::resolve(files);
    let mut resolved: HashSet<(usize, Option<&str>, &str)> = HashSet::new();
    let mut count = 0;
    for e in &edges {
        let (Some(&a), Some(&b)) = (ids.get(&(e.from.file.as_str(), e.from.ty.as_str(), e.from.method.as_str(), e.from.line)), ids.get(&(e.to.file.as_str(), e.to.ty.as_str(), e.to.method.as_str(), e.to.line))) else { continue };
        if !g.edges[a].iter().any(|(t, _)| *t == b) {
            g.edges[a].push((b, e.via));
            count += 1;
        }
        resolved.insert((a, e.receiver.as_deref(), e.name.as_str()));
    }
    // What could not be followed, with the reason the facts give.
    let mut types: HashMap<&str, &csharp::TypeDecl> = HashMap::new();
    let mut members: HashMap<(&str, &str), &str> = HashMap::new();
    let mut regs: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut implementors: HashMap<&str, usize> = HashMap::new();
    for (_, f) in files {
        for t in &f.types {
            types.entry(&t.name).or_insert(t);
            for b in &t.bases {
                *implementors.entry(b).or_default() += 1;
            }
        }
        for m in &f.members {
            members.entry((&m.owner, &m.name)).or_insert(&m.ty);
        }
        for r in &f.registrations {
            regs.entry(&r.service).or_default().insert(&r.implementation);
        }
    }
    for (path, f) in files {
        for inv in &f.invocations {
            let Some(&from) = ids.get(&(path.as_str(), inv.owner.as_str(), inv.method.as_str(), inv.method_line)) else { continue };
            if resolved.contains(&(from, inv.receiver.as_deref(), inv.name.as_str())) {
                continue;
            }
            let Some(recv) = inv.receiver.as_deref() else {
                g.unknown_receivers[from] += 1; // a bare call: a base-class or framework helper (Ok(), BadRequest())
                continue;
            };
            let label = format!("{recv}.{}", inv.name);
            let declared = members.get(&(inv.owner.as_str(), recv)).copied();
            let why = match declared {
                None if types.contains_key(recv) => format!("{label}: the method was not found on {recv} (inherited from a library type?)"),
                None => {
                    g.unknown_receivers[from] += 1;
                    continue;
                }
                Some(ty) if types.get(ty).is_some_and(|t| t.kind == "interface") && regs.get(ty).is_some_and(|r| r.len() > 1) => {
                    format!("{label}: ambiguous, {ty} is registered with {} different implementations", regs[ty].len())
                }
                Some(ty) if types.get(ty).is_some_and(|t| t.kind == "interface") && !regs.contains_key(ty) && implementors.get(ty).copied().unwrap_or(0) != 1 => {
                    match implementors.get(ty).copied().unwrap_or(0) {
                        0 => format!("{label}: no implementation of {ty} is registered or declared in the project (external or dynamic)"),
                        n => format!("{label}: ambiguous, {n} classes implement {ty} and none is registered"),
                    }
                }
                Some(ty) if types.contains_key(ty) => format!("{label}: {ty} has no method {} in the project (inherited from a library type?)", inv.name),
                Some(ty) => format!("{label}: external library ({ty})"),
            };
            g.unresolved[from].push(Skip { func: label, why });
        }
    }
    count
}

// ---------------------------------------------------------------- choosing points

fn is_request_param(p: &Param) -> bool {
    let n = p.name.to_ascii_lowercase();
    let t = p.ty.to_ascii_lowercase();
    matches!(n.as_str(), "req" | "request" | "body" | "dto" | "payload" | "input" | "ctx" | "context" | "event" | "command" | "form")
        || t.ends_with("dto")
        || t.ends_with("request")
        || t.ends_with("command")
        || t.ends_with("input")
        || t.ends_with("payload")
}

const NOISE_PARAMS: [&str; 10] = ["next", "cb", "callback", "done", "res", "response", "reply", "resolve", "reject", "_"];
const NOISE_TYPES: [&str; 3] = ["CancellationToken", "ILogger", "IServiceProvider"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Entry,
    Middleware,
    Service,
    Data,
    Other,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Role::Entry => "entry",
            Role::Middleware => "middleware",
            Role::Service => "service",
            Role::Data => "data",
            Role::Other => "other",
        }
    }
}

/// `helper`: reached from the same type or file (a private step inside a bigger unit), so its file and owner say nothing new about its role.
fn role_of(n: &GNode, depth_zero_entry: bool, seeded_middleware: bool, helper: bool) -> Role {
    if depth_zero_entry {
        return Role::Entry;
    }
    if seeded_middleware {
        return Role::Middleware;
    }
    let mut words: HashSet<String> = HashSet::new();
    for seg in n.file.split('/') {
        words.extend(words_of(seg.rsplit_once('.').map(|x| x.0).unwrap_or(seg)));
    }
    if let Some(o) = &n.owner {
        words.extend(words_of(o));
    }
    const DATA: [&str; 17] = [
        "repository", "repositories", "repo", "repos", "db", "database", "dal", "dao", "query", "queries", "prisma", "sequelize", "mongo", "mongoose", "sql", "orm", "persistence",
    ];
    const MIDDLEWARE: [&str; 6] = ["middleware", "middlewares", "filter", "filters", "guard", "interceptor"];
    const SERVICE: [&str; 9] = ["service", "services", "usecase", "usecases", "manager", "interactor", "domain", "logic", "rules"];
    let verb = words_of(&n.name).into_iter().next().unwrap_or_default();
    if (!helper && DATA.iter().any(|d| words.contains(*d))) || matches!(verb.as_str(), "find" | "save" | "insert" | "persist" | "select" | "upsert") {
        Role::Data
    } else if helper {
        Role::Other
    } else if MIDDLEWARE.iter().any(|d| words.contains(*d)) {
        Role::Middleware
    } else if SERVICE.iter().any(|d| words.contains(*d)) {
        Role::Service
    } else {
        Role::Other
    }
}

fn captures(n: &GNode) -> (Vec<String>, Vec<String>) {
    let mut keep = Vec::new();
    let mut type_only = Vec::new();
    for p in &n.params {
        if NOISE_PARAMS.contains(&p.name.as_str()) || NOISE_TYPES.iter().any(|t| p.ty.starts_with(t)) {
            continue;
        }
        if is_sensitive_name(&p.name) {
            if type_only.len() < MAX_CAPTURE && !type_only.contains(&p.name) {
                type_only.push(p.name.clone());
            }
        } else if keep.len() < MAX_CAPTURE && !keep.contains(&p.name) {
            keep.push(p.name.clone());
        }
    }
    (keep, type_only)
}

fn norm(p: &str) -> String {
    p.replace('\\', "/").trim_start_matches("./").to_string()
}

// ---------------------------------------------------------------- the planner

/// Plans tracepoints from `entry` over `sources` (relative path, bytes). `cancelled` is polled between files.
pub fn plan(sources: &[(String, Vec<u8>)], entry: &Entry, opts: &Options, cancelled: &dyn Fn() -> bool) -> Result<Plan, String> {
    let started = Instant::now();
    let max_depth = opts.max_depth.min(MAX_DEPTH);
    let max_points = opts.max_points.clamp(1, MAX_POINTS);
    let entry_file = norm(&entry.file);
    let mut parsers = Parsers::default();
    let mut cs_parser = csharp::parser();
    let mut js_files: Vec<JsFile> = Vec::new();
    let mut cs_files: Vec<(String, CsFacts)> = Vec::new();
    let mut ordered: Vec<&(String, Vec<u8>)> = sources.iter().collect();
    ordered.sort_by(|a, b| a.0.cmp(&b.0));
    let mut parsed = 0usize;
    for (path, bytes) in ordered {
        if cancelled() {
            return Err("cancelled".into());
        }
        let path = norm(path);
        if !is_project_path(&path) && path != entry_file {
            continue;
        }
        if path.to_ascii_lowercase().ends_with(".cs") {
            if let Some(f) = csharp::extract(&mut cs_parser, bytes) {
                cs_files.push((path, f));
                parsed += 1;
            }
        } else if let Some(facts) = extract_js(&mut parsers, &path, bytes) {
            js_files.push(JsFile { path, facts, base: 0 });
            parsed += 1;
        }
    }

    let mut g = Graph::default();
    for jf in &mut js_files {
        jf.base = g.nodes.len();
        for f in &jf.facts.funcs {
            g.nodes.push(GNode { file: jf.path.clone(), name: f.name.clone(), owner: f.owner.clone(), line: f.line, end_line: f.end_line, body_line: f.body_line, params: f.params.clone(), cs: false });
            g.edges.push(Vec::new());
            g.unresolved.push(Vec::new());
            g.unknown_receivers.push(0);
        }
    }
    let mut edge_count = 0usize;
    {
        let nodes = std::mem::take(&mut g.nodes);
        let mut jg = JsGraph { files: &js_files, by_path: HashMap::new(), top: HashMap::new(), methods: HashMap::new(), by_name: HashMap::new(), nodes: &nodes };
        for (i, jf) in js_files.iter().enumerate() {
            jg.by_path.insert(jf.path.as_str(), i);
            for (k, f) in jf.facts.funcs.iter().enumerate() {
                let id = jf.base + k;
                let map = if f.owner.is_none() { &mut jg.top } else { &mut jg.methods };
                map.entry((jf.path.as_str(), f.name.as_str())).or_default().push(id);
                jg.by_name.entry(f.name.as_str()).or_default().push(id);
            }
        }
        for (fi, jf) in js_files.iter().enumerate() {
            if cancelled() {
                return Err("cancelled".into());
            }
            let mut seen: HashSet<(usize, usize)> = HashSet::new();
            for c in &jf.facts.calls {
                let from = jf.base + c.func;
                match jg.resolve(fi, from, c) {
                    Res::Hit(to, via) => {
                        if to != from && seen.insert((from, to)) {
                            g.edges[from].push((to, via));
                            edge_count += 1;
                        }
                    }
                    Res::Skip(why) => {
                        let (func, why) = why.split_once(": ").map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or((c.name.clone(), why.clone()));
                        g.unresolved[from].push(Skip { func, why });
                    }
                    Res::Unknown => g.unknown_receivers[from] += 1,
                    Res::Ignore => {}
                }
            }
        }
        g.nodes = nodes;
    }
    edge_count += build_cs(&cs_files, &mut g);

    // ----- entry and walk
    let find = |e: &Entry| -> Option<usize> {
        let file = norm(&e.file);
        let in_file: Vec<usize> = (0..g.nodes.len()).filter(|&i| g.nodes[i].file == file).collect();
        if let Some(f) = &e.func {
            let (owner, name) = match f.rsplit_once('.') {
                Some((o, n)) => (Some(o.rsplit('.').next().unwrap_or(o)), n),
                None => (None, f.as_str()),
            };
            let named: Vec<usize> = in_file.iter().copied().filter(|&i| g.nodes[i].name == name && owner.is_none_or(|o| g.nodes[i].owner.as_deref() == Some(o))).collect();
            if let Some(line) = e.line {
                if let Some(best) = named.iter().copied().min_by_key(|&i| (g.nodes[i].line as i64 - line as i64).abs()) {
                    return Some(best);
                }
            } else if let Some(&first) = named.first() {
                return Some(first);
            }
        }
        let line = e.line?;
        in_file.into_iter().filter(|&i| g.nodes[i].line <= line && g.nodes[i].end_line >= line).min_by_key(|&i| g.nodes[i].end_line - g.nodes[i].line)
    };
    let mut plan = Plan::default();
    plan.stats = Stats { files: parsed, functions: g.nodes.len(), edges: edge_count, visited: 0, ms: 0 };
    let Some(entry_id) = find(entry) else {
        plan.notes.push(format!("the entry function was not found in {} (is the file a project source file, and does the name or line match a function?)", entry.file));
        plan.stats.ms = started.elapsed().as_millis() as u64;
        return Ok(plan);
    };
    let mut depth_of: HashMap<usize, u32> = HashMap::new();
    let mut via_of: HashMap<usize, String> = HashMap::new();
    let mut parent_of: HashMap<usize, usize> = HashMap::new();
    let mut order: Vec<usize> = Vec::new();
    let mut queue: VecDeque<usize> = VecDeque::new();
    let mut middleware_ids: HashSet<usize> = HashSet::new();
    for m in &entry.middleware {
        match find(m) {
            Some(id) if id != entry_id && !depth_of.contains_key(&id) => {
                depth_of.insert(id, 0);
                via_of.insert(id, "route middleware".into());
                middleware_ids.insert(id);
                order.push(id);
                queue.push_back(id);
            }
            Some(_) => {}
            None => plan.skipped.push(Skip { func: m.func.clone().unwrap_or_else(|| m.file.clone()), why: format!("route middleware not found in {}", m.file) }),
        }
    }
    depth_of.insert(entry_id, 0);
    via_of.insert(entry_id, "entry".into());
    order.push(entry_id);
    queue.push_back(entry_id);
    let mut cut_by_depth = false;
    let mut truncated = false;
    while let Some(id) = queue.pop_front() {
        let d = depth_of[&id];
        for &(to, via) in &g.edges[id] {
            if depth_of.contains_key(&to) {
                continue;
            }
            if d >= max_depth {
                cut_by_depth = true;
                continue;
            }
            if order.len() >= MAX_CHAIN {
                truncated = true;
                continue;
            }
            depth_of.insert(to, d + 1);
            via_of.insert(to, via.to_string());
            parent_of.insert(to, id);
            order.push(to);
            queue.push_back(to);
        }
    }
    if cut_by_depth {
        plan.notes.push(format!("stopped at depth {max_depth}: deeper calls were not followed (raise maxDepth, up to {MAX_DEPTH})"));
    }
    if truncated {
        plan.notes.push(format!("the chain was cut at {MAX_CHAIN} functions"));
    }

    // ----- chain, skipped, notes
    let mut unknown = 0u32;
    let mut seen_skips: HashSet<(String, String)> = HashSet::new();
    for &id in &order {
        let n = &g.nodes[id];
        plan.chain.push(ChainItem { func: n.display(), ty: n.owner.clone(), file: n.file.clone(), line: n.line, end_line: n.end_line, depth: depth_of[&id], via: via_of[&id].clone() });
        unknown += g.unknown_receivers[id];
        for s in &g.unresolved[id] {
            if plan.skipped.len() < MAX_SKIPPED && seen_skips.insert((s.func.clone(), s.why.clone())) {
                plan.skipped.push(s.clone());
            }
        }
    }
    if unknown > 0 {
        plan.notes.push(format!("{unknown} call(s) on receivers whose type the code does not show (library objects, base-class helpers, dynamic values) were not followed"));
    }
    if g.nodes[entry_id].cs {
        plan.notes.push("C#: attributes, middleware, filters and model binding are not modelled; only calls written in the method bodies are followed".into());
    }

    // ----- points
    let is_helper = |id: usize| matches!(via_of.get(&id).map(String::as_str), Some("same-type" | "this" | "same-file")) && parent_of.get(&id).is_some_and(|p| g.nodes[*p].file == g.nodes[id].file);
    struct Cand {
        id: usize,
        role: Role,
        score: i64,
        capture: Vec<String>,
        type_only: Vec<String>,
    }
    let mut cands: Vec<Cand> = Vec::new();
    for &id in &order {
        let n = &g.nodes[id];
        let Some(_) = n.body_line else {
            plan.skipped.push(Skip { func: n.display(), why: "no tracepoint: the function has no body that runs code (abstract, interface or empty)".into() });
            continue;
        };
        let role = role_of(n, id == entry_id, middleware_ids.contains(&id), is_helper(id));
        let (capture, type_only) = captures(n);
        let req = n.params.iter().any(is_request_param);
        let base: i64 = match role {
            Role::Entry => 1000,
            Role::Middleware => 450,
            Role::Service => 350,
            Role::Data => 400,
            Role::Other => 100,
        };
        let score = base + if req && role != Role::Entry { 300 } else { 0 } - 10 * i64::from(depth_of[&id]) - if n.params.is_empty() { 20 } else { 0 } - if capture.is_empty() && type_only.is_empty() { 60 } else { 0 } - if is_helper(id) { 120 } else { 0 };
        cands.push(Cand { id, role, score, capture, type_only });
    }
    cands.sort_by(|a, b| b.score.cmp(&a.score).then(depth_of[&a.id].cmp(&depth_of[&b.id])).then(a.id.cmp(&b.id)));
    let callee_data: HashMap<usize, String> = order
        .iter()
        .filter_map(|&id| {
            let to = g.edges[id].iter().map(|e| e.0).find(|t| depth_of.contains_key(t) && role_of(&g.nodes[*t], false, false, is_helper(*t)) == Role::Data)?;
            Some((id, g.nodes[to].display()))
        })
        .collect();
    // Two functions can share a first body line (a helper defined on the line a function starts with): one tracepoint per line,
    // because the target refuses a second breakpoint at the same location.
    let mut at_line: std::collections::HashSet<(String, u32)> = std::collections::HashSet::new();
    cands.retain(|c| {
        let n = &g.nodes[c.id];
        at_line.insert((n.file.clone(), n.body_line.unwrap_or(n.line)))
    });
    for c in cands.into_iter().take(max_points) {
        let n = &g.nodes[c.id];
        let req_names: Vec<String> = n.params.iter().filter(|p| is_request_param(p)).map(|p| p.name.clone()).collect();
        let caller = parent_of.get(&c.id).map(|p| g.nodes[*p].display());
        let from = caller.as_deref().map(|s| format!(", called from {s}")).unwrap_or_default();
        let shown = |names: &[String]| names.iter().filter(|x| !is_sensitive_name(x)).cloned().collect::<Vec<_>>().join(", ");
        let reason = match c.role {
            Role::Entry if !req_names.is_empty() => format!("where the request enters: it receives the request ({})", shown(&req_names)),
            Role::Entry => "where the request enters: the first thing that runs for this route".to_string(),
            Role::Middleware if !req_names.is_empty() => format!("runs before the handler and receives the request ({})", shown(&req_names)),
            Role::Middleware => format!("runs before the handler{from}"),
            Role::Data => format!("reads or writes stored data{from}"),
            _ => match callee_data.get(&c.id) {
                Some(d) => format!("calls the data layer ({d}){from}"),
                None if !req_names.is_empty() => format!("receives the request data ({}){from}", shown(&req_names)),
                None if c.role == Role::Service => format!("business logic{from}"),
                None => format!("a step on the path{from}"),
            },
        };
        let d = depth_of[&c.id];
        plan.points.push(Point { file: n.file.clone(), line: n.body_line.unwrap_or(n.line), name: n.display(), capture: c.capture, type_only: c.type_only, reason, role: c.role.name(), depth: d });
    }
    plan.stats.visited = order.len();
    plan.stats.ms = started.elapsed().as_millis() as u64;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(files: &[(&str, &str)]) -> Vec<(String, Vec<u8>)> {
        files.iter().map(|(p, s)| (p.to_string(), s.as_bytes().to_vec())).collect()
    }
    fn run(files: &[(&str, &str)], entry: Entry, depth: u32) -> Plan {
        plan(&src(files), &entry, &Options { max_depth: depth, max_points: 8 }, &|| false).unwrap()
    }
    fn at(file: &str, func: &str) -> Entry {
        Entry { file: file.into(), func: Some(func.into()), ..Default::default() }
    }
    fn names(p: &Plan) -> Vec<String> {
        p.chain.iter().map(|c| c.func.clone()).collect()
    }

    #[test]
    fn extracts_parameter_names_for_js_ts_and_csharp() {
        let js = extract_js(&mut Parsers::default(), "a.js", b"export async function f(a, { b, c: d }, [e], ...rest) {\n  return 1;\n}\nconst g = (x = 1) => x;\nclass K { m(req, res) {\n  go();\n} }\nconst h = y => y;\n").unwrap();
        let p = |n: &str| js.funcs.iter().find(|f| f.name == n).unwrap().params.iter().map(|p| p.name.clone()).collect::<Vec<_>>();
        assert_eq!(p("f"), ["a", "b", "d", "e", "rest"]);
        assert_eq!(p("g"), ["x"]);
        assert_eq!(p("m"), ["req", "res"]);
        assert_eq!(p("h"), ["y"]);
        let f = js.funcs.iter().find(|f| f.name == "f").unwrap();
        assert_eq!((f.line, f.body_line), (1, Some(2)));
        assert_eq!(js.funcs.iter().find(|f| f.name == "m").unwrap().body_line, Some(6));
        let ts = extract_js(&mut Parsers::default(), "a.ts", b"export function login(dto: LoginDto, flag?: boolean): void {\n  save(dto);\n}\n").unwrap();
        assert_eq!(ts.funcs[0].params, vec![Param { name: "dto".into(), ty: "LoginDto".into() }, Param { name: "flag".into(), ty: "boolean".into() }]);
        let cs = csharp::extract(&mut csharp::parser(), b"class A {\n  public IActionResult Login(LoginDto dto, int n)\n  {\n    // note\n    return Ok();\n  }\n  public int Expr(int x) => x + 1;\n  public abstract void Nope(int y);\n}\n").unwrap();
        let m = |n: &str| cs.methods.iter().find(|m| m.name == n).unwrap();
        assert_eq!(m("Login").params, vec![("dto".to_string(), "LoginDto".to_string()), ("n".to_string(), "int".to_string())]);
        assert_eq!(m("Login").body_line, Some(5));
        assert_eq!(m("Expr").body_line, Some(7));
        assert_eq!(m("Nope").body_line, None);
    }

    const APP: [(&str, &str); 5] = [
        ("server/routes.js", "import { login } from './controllers/auth.js';\nexport function register(r) { r.post('/login', login); }\n"),
        ("server/controllers/auth.js", "import { authenticate } from '../services';\nexport async function login(req, res) {\n  const { email } = req.body;\n  const r = await authenticate(email, req.body.password);\n  res.json(r);\n}\n"),
        ("server/services/index.js", "export { authenticate } from './authService.js';\n"),
        ("server/services/authService.ts", "import { findUser } from '@/server/db/userRepository';\nexport async function authenticate(email: string, password: string) {\n  const u = await findUser(email);\n  return u;\n}\n"),
        ("src/server/db/userRepository.ts", "export async function findUser(email: string) {\n  return db.get(email);\n}\n"),
    ];

    #[test]
    fn follows_imports_through_extensions_index_files_barrels_and_aliases() {
        let p = run(&APP, at("server/controllers/auth.js", "login"), 4);
        assert_eq!(names(&p), ["login", "authenticate", "findUser"], "{:?}", p.skipped);
        assert_eq!(p.chain[1].via, "import");
        assert_eq!(p.chain[2].depth, 2);
        let login = &p.points[0];
        assert_eq!((login.role, login.line, login.capture.clone()), ("entry", 3, vec!["req".to_string()]));
        assert!(p.points.iter().any(|x| x.name == "findUser" && x.role == "data"));
    }

    #[test]
    fn depth_limit_is_respected_and_reported() {
        let p = run(&APP, at("server/controllers/auth.js", "login"), 1);
        assert_eq!(names(&p), ["login", "authenticate"]);
        assert!(p.notes.iter().any(|n| n.contains("stopped at depth 1")), "{:?}", p.notes);
    }

    #[test]
    fn sensitive_names_are_captured_by_type_only() {
        let p = run(&APP, at("server/controllers/auth.js", "login"), 4);
        let auth = p.points.iter().find(|x| x.name == "authenticate").unwrap();
        assert!(auth.capture.is_empty());
        assert_eq!(auth.type_only, ["email", "password"]);
        assert!(p.points.iter().all(|x| x.capture.iter().all(|c| !is_sensitive_name(c))));
        for bad in ["password", "userPassword", "access_token", "apiKey", "sessionId", "authHeader", "creditCard", "ssn", "clientSecret", "emailAddress", "cookie"] {
            assert!(is_sensitive_name(bad), "{bad}");
        }
        for ok in ["req", "user", "items", "keyword", "total", "order", "id", "monkey"] {
            assert!(!is_sensitive_name(ok), "{ok}");
        }
    }

    #[test]
    fn two_functions_on_one_line_get_one_tracepoint() {
        // `part` is defined on the first body line of `issue`: the target refuses two breakpoints at one location.
        let files = [("a.js", "import { issue } from './b.js';\nexport function run(req) {\n  issue(req.u);\n}\n"), ("b.js", "export function issue(user) {\n  const part = (o) => o;\n  return part(user);\n}\n")];
        let p = run(&files, at("a.js", "run"), 3);
        let mut seen = std::collections::HashSet::new();
        assert!(p.points.iter().all(|x| seen.insert((x.file.clone(), x.line))), "{:?}", p.points.iter().map(|x| (&x.name, x.line)).collect::<Vec<_>>());
    }

    #[test]
    fn unresolved_calls_are_skipped_with_a_reason_never_guessed() {
        let files = [
            ("a.js", "import jwt from 'jsonwebtoken';\nimport { dup } from './b.js';\nexport function run(req) {\n  jwt.sign(req.x);\n  helper();\n  save();\n  other.thing();\n  dup();\n  mystery();\n}\nfunction helper() {}\n"),
            ("b.js", "export function dup() {}\nexport function dup2() {}\n"),
            ("c.js", "export function mystery() {}\n"),
            ("d.js", "export function mystery() {}\n"),
        ];
        let p = run(&files, at("a.js", "run"), 3);
        assert_eq!(names(&p), ["run", "helper", "dup"]);
        let why = |f: &str| p.skipped.iter().find(|s| s.func == f).map(|s| s.why.clone()).unwrap_or_default();
        assert!(why("jwt.sign").contains("external library (jsonwebtoken)"), "{:?}", p.skipped);
        assert!(why("save").contains("common library name"));
        assert!(why("mystery").contains("ambiguous"));
    }

    #[test]
    fn non_project_files_are_never_followed() {
        assert!(!is_project_path("node_modules/x/index.js") && !is_project_path("src/a.test.ts") && !is_project_path("Api/bin/Debug/a.cs") && !is_project_path("dist/a.js") && !is_project_path("tests/a.js"));
        assert!(is_project_path("src/server/a.ts") && is_project_path("Api/Controllers/AuthController.cs"));
        let files = [
            ("a.js", "import { util } from './node_modules/lib/index.js';\nimport { t } from './a.test.js';\nexport function run(x) { util(x); t(x); }\n"),
            ("node_modules/lib/index.js", "export function util() {}\n"),
            ("a.test.js", "export function t() {}\n"),
        ];
        let p = run(&files, at("a.js", "run"), 3);
        assert_eq!(names(&p), ["run"]);
    }

    #[test]
    fn this_and_class_calls_resolve_within_the_class() {
        let files = [("s.js", "export class Svc {\n  a(x) { return this.b(x); }\n  b(y) { return this.c(y); }\n  c(z) { return z; }\n}\nclass Other { b() {} }\n")];
        let p = run(&files, at("s.js", "Svc.a"), 4);
        assert_eq!(names(&p), ["Svc.a", "Svc.b", "Svc.c"]);
        assert_eq!(p.chain[1].via, "this");
    }

    #[test]
    fn middleware_is_planned_before_the_entry_and_the_entry_is_ranked_first() {
        let files = [("r.js", "export function rate(req, res, next) {\n  next();\n}\nexport function handler(req, res) {\n  res.json({});\n}\n")];
        let entry = Entry { file: "r.js".into(), func: Some("handler".into()), line: None, middleware: vec![at("r.js", "rate")] };
        let p = run(&files, entry, 2);
        assert_eq!(names(&p), ["rate", "handler"]);
        assert_eq!(p.points[0].role, "entry");
        assert_eq!(p.points[1].role, "middleware");
        assert_eq!(p.points[1].capture, ["req"]);
    }

    const CS: [(&str, &str); 4] = [
        ("Api/Controllers/AuthController.cs", "public class AuthController : ControllerBase\n{\n    private readonly ITokenService _tokenService;\n    private readonly ILogger<AuthController> _logger;\n    public AuthController(ITokenService tokenService, ILogger<AuthController> logger) { _tokenService = tokenService; _logger = logger; }\n    [HttpPost(\"login\")]\n    public IActionResult Login(LoginDto dto)\n    {\n        _logger.LogInformation(\"x\");\n        var t = _tokenService.GenerateToken(dto.Name);\n        return Ok(t);\n    }\n}\n"),
        ("Application/ITokenService.cs", "public interface ITokenService { string GenerateToken(string user); }\n"),
        ("Infrastructure/JwtTokenService.cs", "public class JwtTokenService : ITokenService\n{\n    private readonly IUserRepository _repo;\n    public JwtTokenService(IUserRepository repo) { _repo = repo; }\n    public string GenerateToken(string user)\n    {\n        var u = _repo.FindByName(user);\n        return u;\n    }\n}\npublic interface IUserRepository { string FindByName(string n); }\npublic class UserRepository : IUserRepository { public string FindByName(string n) { return n; } }\n"),
        ("Api/Program.cs", "services.AddScoped<ITokenService, JwtTokenService>();\nservices.AddScoped<IUserRepository, UserRepository>();\n"),
    ];

    #[test]
    fn csharp_di_chain_reaches_the_implementation() {
        let p = run(&CS, at("Api/Controllers/AuthController.cs", "AuthController.Login"), 4);
        assert_eq!(names(&p), ["AuthController.Login", "JwtTokenService.GenerateToken", "UserRepository.FindByName"], "{:?} {:?}", p.skipped, p.notes);
        assert_eq!(p.chain[1].via, "di");
        assert_eq!(p.chain[2].via, "di");
        let login = &p.points[0];
        assert_eq!((login.role, login.line, login.capture.clone()), ("entry", 9, vec!["dto".to_string()]));
        assert!(p.points.iter().any(|x| x.name == "UserRepository.FindByName" && x.role == "data"));
        assert!(p.skipped.iter().any(|s| s.func == "_logger.LogInformation" && s.why.contains("external library (ILogger)")), "{:?}", p.skipped);
    }

    #[test]
    fn missing_entry_is_reported_not_guessed() {
        let p = run(&APP, at("server/controllers/auth.js", "nope"), 4);
        assert!(p.chain.is_empty() && p.points.is_empty());
        assert!(p.notes[0].contains("entry function was not found"));
    }
}
