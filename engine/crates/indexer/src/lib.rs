//! Syntax-aware extraction with tree-sitter: symbols with exact ranges, imports, exports and call sites.
//!
//! Scope today: JavaScript (.js .mjs .cjs .jsx), TypeScript (.ts .mts .cts) and TSX. Not here yet: routes, HTTP client
//! calls, UI facts and call RESOLUTION (which definition a call reaches): those stay with the JavaScript indexer, so the
//! knowledge graph's provenance rules keep deciding what is verified and what is guessed. This crate reports what the
//! syntax says, nothing more.
pub mod csharp;
pub mod plan;
use serde::Serialize;
use tree_sitter::{Language, Node, Parser};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    JavaScript,
    TypeScript,
    Tsx,
}

impl Lang {
    pub fn from_path(path: &str) -> Option<Lang> {
        let ext = path.rsplit('.').next()?.to_ascii_lowercase();
        match ext.as_str() {
            "js" | "mjs" | "cjs" | "jsx" => Some(Lang::JavaScript),
            "ts" | "mts" | "cts" => Some(Lang::TypeScript),
            "tsx" => Some(Lang::Tsx),
            _ => None,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Lang::JavaScript => "javascript",
            Lang::TypeScript => "typescript",
            Lang::Tsx => "tsx",
        }
    }
    fn language(self) -> Language {
        match self {
            Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        }
    }
}

/// One parser per language, reused across files (parsers are cheap to reuse and not cheap to build). Not shared between threads.
#[derive(Default)]
pub struct Parsers {
    js: Option<Parser>,
    ts: Option<Parser>,
    tsx: Option<Parser>,
}

impl Parsers {
    fn get(&mut self, lang: Lang) -> &mut Parser {
        let slot = match lang {
            Lang::JavaScript => &mut self.js,
            Lang::TypeScript => &mut self.ts,
            Lang::Tsx => &mut self.tsx,
        };
        slot.get_or_insert_with(|| {
            let mut p = Parser::new();
            p.set_language(&lang.language()).expect("a bundled grammar always loads");
            p
        })
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Symbol {
    pub name: String,
    /// function | class | method | property (a function stored in an object literal) | interface | type | enum
    pub kind: &'static str,
    pub line: u32,
    #[serde(rename = "endLine")]
    pub end_line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(rename = "async", skip_serializing_if = "std::ops::Not::not")]
    pub is_async: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub generator: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub exported: bool,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Import {
    pub spec: String,
    pub line: u32,
    /// import | require | dynamic | reexport
    pub kind: &'static str,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Export {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Call {
    /// The enclosing named function, or "<module>" at the top level.
    pub from: String,
    pub name: String,
    pub line: u32,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub member: bool,
    /// For `obj.method()`: `obj` when it is a plain identifier or `this`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct FileIndex {
    pub path: String,
    pub lang: &'static str,
    pub lines: u32,
    pub symbols: Vec<Symbol>,
    pub imports: Vec<Import>,
    pub exports: Vec<Export>,
    pub calls: Vec<Call>,
    /// The file has syntax errors: what was found is still reported, but the list may be incomplete.
    #[serde(rename = "hasErrors", skip_serializing_if = "std::ops::Not::not")]
    pub has_errors: bool,
}

struct Ctx<'a> {
    src: &'a [u8],
    out: FileIndex,
    func: Vec<String>,
    class: Option<String>,
}

fn text<'a>(n: Node, src: &'a [u8]) -> &'a str {
    std::str::from_utf8(&src[n.byte_range()]).unwrap_or("")
}
fn line(n: Node) -> u32 {
    n.start_position().row as u32 + 1
}
fn end_line(n: Node) -> u32 {
    n.end_position().row as u32 + 1
}
fn unquote(s: &str) -> String {
    s.trim_matches(|c| c == '"' || c == '\'' || c == '`').to_string()
}
fn is_function_like(kind: &str) -> bool {
    matches!(kind, "arrow_function" | "function_expression" | "function" | "generator_function")
}
fn has_child_kind(n: Node, kind: &str) -> bool {
    let mut c = n.walk();
    let found = n.children(&mut c).any(|x| x.kind() == kind);
    found
}

impl Ctx<'_> {
    fn symbol(&mut self, name: &str, kind: &'static str, at: Node, body: Node, parent: Option<String>, exported: bool) {
        if name.is_empty() {
            return;
        }
        self.out.symbols.push(Symbol {
            name: name.to_string(), kind, line: line(at), end_line: end_line(body), parent,
            is_async: has_child_kind(body, "async") || has_child_kind(at, "async"),
            generator: body.kind().contains("generator") || at.kind().contains("generator"),
            exported,
        });
    }

    fn current(&self) -> String {
        self.func.last().cloned().unwrap_or_else(|| "<module>".to_string())
    }

    fn visit(&mut self, n: Node, exported: bool) {
        match n.kind() {
            "export_statement" => {
                let mut c = n.walk();
                let kids: Vec<Node> = n.children(&mut c).collect();
                let src_node = n.child_by_field_name("source");
                if let Some(s) = src_node {
                    self.out.imports.push(Import { spec: unquote(text(s, self.src)), line: line(n), kind: "reexport" });
                }
                for k in kids {
                    match k.kind() {
                        "export_clause" => {
                            let mut cc = k.walk();
                            for spec in k.children(&mut cc).filter(|x| x.kind() == "export_specifier") {
                                let nm = spec.child_by_field_name("alias").or_else(|| spec.child_by_field_name("name")).map(|x| text(x, self.src)).unwrap_or("");
                                self.out.exports.push(Export { name: nm.to_string(), line: line(spec) });
                            }
                        }
                        "identifier" => self.out.exports.push(Export { name: text(k, self.src).to_string(), line: line(k) }),
                        _ => self.visit(k, true),
                    }
                }
            }
            "function_declaration" | "generator_function_declaration" => {
                let name = n.child_by_field_name("name").map(|x| text(x, self.src).to_string()).unwrap_or_default();
                if exported { self.out.exports.push(Export { name: name.clone(), line: line(n) }); }
                self.symbol(&name, "function", n, n, None, exported);
                self.func.push(name);
                self.children(n);
                self.func.pop();
            }
            "class_declaration" | "abstract_class_declaration" => {
                let name = n.child_by_field_name("name").map(|x| text(x, self.src).to_string()).unwrap_or_default();
                if exported { self.out.exports.push(Export { name: name.clone(), line: line(n) }); }
                self.symbol(&name, "class", n, n, None, exported);
                let saved = self.class.replace(name);
                self.children(n);
                self.class = saved;
            }
            "method_definition" => {
                let name = n.child_by_field_name("name").map(|x| text(x, self.src).trim_start_matches('#').to_string()).unwrap_or_default();
                if !name.starts_with('[') {
                    let parent = self.class.clone();
                    self.symbol(&name, "method", n, n, parent, false);
                    self.func.push(name);
                    self.children(n);
                    self.func.pop();
                } else {
                    self.children(n);
                }
            }
            "field_definition" | "public_field_definition" => {
                let name = n.child_by_field_name("property").or_else(|| n.child_by_field_name("name")).map(|x| text(x, self.src).to_string()).unwrap_or_default();
                match n.child_by_field_name("value").filter(|v| is_function_like(v.kind())) {
                    Some(v) => {
                        let parent = self.class.clone();
                        self.symbol(&name, "method", n, v, parent, false);
                        self.func.push(name);
                        self.children(v);
                        self.func.pop();
                    }
                    None => self.children(n),
                }
            }
            "variable_declarator" => {
                let name_node = n.child_by_field_name("name");
                let value = n.child_by_field_name("value");
                match (name_node, value) {
                    (Some(nm), Some(v)) if nm.kind() == "identifier" && is_function_like(v.kind()) => {
                        let name = text(nm, self.src).to_string();
                        if exported { self.out.exports.push(Export { name: name.clone(), line: line(n) }); }
                        self.symbol(&name, "function", n, v, None, exported);
                        self.func.push(name);
                        self.children(v);
                        self.func.pop();
                    }
                    (Some(nm), Some(v)) if nm.kind() == "identifier" && matches!(v.kind(), "class" | "class_expression") => {
                        let name = text(nm, self.src).to_string();
                        if exported { self.out.exports.push(Export { name: name.clone(), line: line(n) }); }
                        self.symbol(&name, "class", n, v, None, exported);
                        let saved = self.class.replace(name);
                        self.children(v);
                        self.class = saved;
                    }
                    _ => self.children(n),
                }
            }
            "assignment_expression" => {
                let left = n.child_by_field_name("left");
                let right = n.child_by_field_name("right");
                match (left, right) {
                    (Some(l), Some(r)) if is_function_like(r.kind()) && matches!(l.kind(), "identifier" | "member_expression") => {
                        let name = if l.kind() == "member_expression" { l.child_by_field_name("property").map(|p| text(p, self.src)).unwrap_or("") } else { text(l, self.src) }.to_string();
                        self.symbol(&name, "function", n, r, None, false);
                        self.func.push(name);
                        self.children(r);
                        self.func.pop();
                    }
                    _ => self.children(n),
                }
            }
            "pair" => {
                let key = n.child_by_field_name("key");
                let value = n.child_by_field_name("value");
                match (key, value) {
                    (Some(k), Some(v)) if is_function_like(v.kind()) && matches!(k.kind(), "property_identifier" | "string") => {
                        let name = unquote(text(k, self.src));
                        self.symbol(&name, "property", n, v, None, false);
                        self.func.push(name);
                        self.children(v);
                        self.func.pop();
                    }
                    _ => self.children(n),
                }
            }
            "interface_declaration" | "type_alias_declaration" | "enum_declaration" => {
                let name = n.child_by_field_name("name").map(|x| text(x, self.src).to_string()).unwrap_or_default();
                let kind = match n.kind() { "interface_declaration" => "interface", "type_alias_declaration" => "type", _ => "enum" };
                if exported { self.out.exports.push(Export { name: name.clone(), line: line(n) }); }
                self.symbol(&name, kind, n, n, None, exported);
                self.children(n);
            }
            "import_statement" => {
                if let Some(s) = n.child_by_field_name("source") {
                    self.out.imports.push(Import { spec: unquote(text(s, self.src)), line: line(n), kind: "import" });
                }
            }
            "call_expression" => {
                if let Some(f) = n.child_by_field_name("function") {
                    let args = n.child_by_field_name("arguments");
                    let first_str = args.and_then(|a| { let mut c = a.walk(); let found = a.named_children(&mut c).find(|x| x.kind() == "string").map(|x| unquote(text(x, self.src))); found });
                    match f.kind() {
                        "identifier" => {
                            let name = text(f, self.src);
                            if name == "require" { if let Some(s) = first_str { self.out.imports.push(Import { spec: s, line: line(n), kind: "require" }); } }
                            else { let from = self.current(); self.out.calls.push(Call { from, name: name.to_string(), line: line(n), member: false, object: None }); }
                        }
                        "import" => { if let Some(s) = first_str { self.out.imports.push(Import { spec: s, line: line(n), kind: "dynamic" }); } }
                        "member_expression" => {
                            if let Some(p) = f.child_by_field_name("property") {
                                let object = f.child_by_field_name("object").filter(|o| matches!(o.kind(), "identifier" | "this")).map(|o| text(o, self.src).to_string());
                                let from = self.current();
                                self.out.calls.push(Call { from, name: text(p, self.src).to_string(), line: line(n), member: true, object });
                            }
                        }
                        _ => {}
                    }
                }
                self.children(n);
            }
            _ => self.children(n),
        }
    }

    fn children(&mut self, n: Node) {
        let mut c = n.walk();
        let kids: Vec<Node> = n.children(&mut c).collect();
        for k in kids {
            self.visit(k, false);
        }
    }
}

/// Parses one file. `None` when the language is not supported.
pub fn index_source(parsers: &mut Parsers, path: &str, source: &[u8]) -> Option<FileIndex> {
    let lang = Lang::from_path(path)?;
    let tree = parsers.get(lang).parse(source, None)?;
    let root = tree.root_node();
    let mut ctx = Ctx { src: source, out: FileIndex { path: path.to_string(), lang: lang.name(), lines: source.iter().filter(|&&b| b == b'\n').count() as u32 + 1, has_errors: root.has_error(), ..Default::default() }, func: Vec::new(), class: None };
    ctx.visit(root, false);
    Some(ctx.out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn idx(path: &str, src: &str) -> FileIndex { index_source(&mut Parsers::default(), path, src.as_bytes()).unwrap() }

    #[test]
    fn finds_functions_classes_methods_and_their_exact_lines() {
        let f = idx("a.js", "import { x } from './x.js';\nexport async function load(a) {\n  return x(a);\n}\nconst arrow = (n) => {\n  return n;\n};\nclass Box {\n  constructor() {}\n  open() { return load(1); }\n  static make() { return new Box(); }\n}\nmodule.exports.helper = function () { arrow(1); };\nconst o = { run() { return 1; }, go: () => 2 };\n");
        let names: Vec<(&str, &str, u32)> = f.symbols.iter().map(|s| (s.name.as_str(), s.kind, s.line)).collect();
        assert!(names.contains(&("load", "function", 2)));
        assert!(names.contains(&("arrow", "function", 5)));
        assert!(names.contains(&("Box", "class", 8)));
        assert!(names.contains(&("open", "method", 10)));
        assert!(names.contains(&("make", "method", 11)));
        assert!(names.contains(&("helper", "function", 13)));
        assert!(names.contains(&("run", "method", 14)));
        assert!(names.contains(&("go", "property", 14)));
        let load = f.symbols.iter().find(|s| s.name == "load").unwrap();
        assert!(load.is_async && load.exported);
        assert_eq!((load.line, load.end_line), (2, 4));
        assert_eq!(f.symbols.iter().find(|s| s.name == "open").unwrap().parent.as_deref(), Some("Box"));
    }

    #[test]
    fn imports_exports_and_calls() {
        let f = idx("b.mjs", "import a from 'a';\nimport 'side';\nconst b = require('b');\nexport { x as y };\nexport const z = 1;\nexport * from './all.js';\nasync function f() { const m = await import('dyn'); a.go(); this.stop(); helper(); }\n");
        let specs: Vec<(&str, &str)> = f.imports.iter().map(|i| (i.spec.as_str(), i.kind)).collect();
        assert_eq!(specs, vec![("a", "import"), ("side", "import"), ("b", "require"), ("./all.js", "reexport"), ("dyn", "dynamic")]);
        assert!(f.exports.iter().any(|e| e.name == "y"));
        let calls: Vec<(&str, &str, bool, Option<&str>)> = f.calls.iter().map(|c| (c.from.as_str(), c.name.as_str(), c.member, c.object.as_deref())).collect();
        assert!(calls.contains(&("f", "go", true, Some("a"))));
        assert!(calls.contains(&("f", "stop", true, Some("this"))));
        assert!(calls.contains(&("f", "helper", false, None)));
    }

    #[test]
    fn typescript_and_tsx() {
        let f = idx("c.ts", "export interface User { id: number }\ntype Id = string;\nenum Color { Red }\nexport class Repo<T> {\n  find(id: Id): T | null { return null; }\n}\nexport const load = async (id: string): Promise<User> => { return { id: 1 }; };\n");
        let k: Vec<(&str, &str)> = f.symbols.iter().map(|s| (s.name.as_str(), s.kind)).collect();
        for want in [("User", "interface"), ("Id", "type"), ("Color", "enum"), ("Repo", "class"), ("find", "method"), ("load", "function")] { assert!(k.contains(&want), "{want:?} in {k:?}"); }
        assert!(idx("d.tsx", "export function App() { return <div onClick={() => go()}/>; }\n").symbols.iter().any(|s| s.name == "App"));
    }

    #[test]
    fn broken_code_still_reports_what_it_can_and_says_it_is_incomplete() {
        let f = idx("e.js", "function ok() { return 1; }\nfunction broken( {\n");
        assert!(f.has_errors);
        assert!(f.symbols.iter().any(|s| s.name == "ok"));
    }

    #[test]
    fn unsupported_extension_is_none() { assert!(index_source(&mut Parsers::default(), "x.py", b"def f(): pass").is_none()); }
}
