//! What the syntax tree says about one file: symbols with exact ranges, calls with receivers, imports and the names they
//! bind, base types, string literals and JSX elements. Everything here comes from tree-sitter nodes, so a call inside a
//! string or a comment is never a call and a method body ends at its closing brace, not where indentation guesses.
use crate::text::{is_keyword, is_not_call};
use tree_sitter::{Language, Node, Parser};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    JavaScript,
    TypeScript,
    Tsx,
    CSharp,
}

impl Lang {
    pub fn from_path(path: &str) -> Option<Lang> {
        let ext = path.rsplit('.').next()?.to_ascii_lowercase();
        match ext.as_str() {
            "js" | "mjs" | "cjs" | "jsx" => Some(Lang::JavaScript),
            "ts" | "mts" | "cts" => Some(Lang::TypeScript),
            "tsx" => Some(Lang::Tsx),
            "cs" => Some(Lang::CSharp),
            _ => None,
        }
    }
    /// The language name the knowledge graph stores (TypeScript is "javascript" there, as the JavaScript extractor does).
    pub fn graph_name(self) -> &'static str {
        if self == Lang::CSharp { "csharp" } else { "javascript" }
    }
    fn language(self) -> Language {
        match self {
            Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Lang::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
        }
    }
}

/// One parser per language, reused across files. Not shared between threads.
#[derive(Default)]
pub struct Parsers {
    slots: [Option<Parser>; 4],
}

impl Parsers {
    pub fn get(&mut self, lang: Lang) -> &mut Parser {
        self.slots[lang as usize].get_or_insert_with(|| {
            let mut p = Parser::new();
            p.set_language(&lang.language()).expect("a bundled grammar always loads");
            p
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Raw {
    Function,
    Method,
    Class,
    Interface,
    Type,
}

#[derive(Debug, Clone)]
pub struct Sym {
    pub name: String,
    pub raw: Raw,
    /// First line of the declaration, attributes and decorators excluded (the signature line).
    pub decl_line: u32,
    /// First line including C# attributes.
    pub start_line: u32,
    pub end_line: u32,
    pub start_byte: usize,
    pub end_byte: usize,
    pub parent: Option<usize>,
    pub params: Vec<(String, String)>,
    /// (EXTENDS | IMPLEMENTS, name, provenance)
    pub bases: Vec<(&'static str, String, &'static str)>,
}

#[derive(Debug, Clone)]
pub struct Call {
    pub name: String,
    pub receiver: Option<String>,
    pub line: u32,
    pub byte: usize,
}

#[derive(Debug, Clone)]
pub struct StrLit {
    pub start: usize,
    pub end: usize,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct Binding {
    pub local: String,
    pub spec: String,
    pub imported: String,
}

#[derive(Default, Debug)]
pub struct Raws {
    pub syms: Vec<Sym>,
    pub calls: Vec<Call>,
    pub strings: Vec<StrLit>,
    /// (spec, line) in source order
    pub imports: Vec<(String, u32)>,
    pub bindings: Vec<Binding>,
    pub jsx: Vec<(String, u32)>,
    pub has_errors: bool,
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
    s.trim().trim_matches(|c| c == '"' || c == '\'' || c == '`').to_string()
}
fn field_text<'a>(n: Node, f: &str, src: &'a [u8]) -> Option<&'a str> {
    n.child_by_field_name(f).map(|c| text(c, src)).filter(|s| !s.is_empty())
}
fn children(n: Node) -> Vec<Node> {
    let mut c = n.walk();
    n.children(&mut c).collect()
}
fn is_ident(s: &str) -> bool {
    let mut it = s.chars();
    it.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$') && it.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}
/// `Foo<T>`, `a.b.Foo`, `mixin(B)` -> the simple name the JavaScript extractor would record, if it is one.
fn simple_name(raw: &str) -> Option<String> {
    let cut = raw.split(['<', '(']).next().unwrap_or("");
    let last = cut.rsplit('.').next().unwrap_or("").trim();
    (is_ident(last) && !last.contains('$')).then(|| last.to_string())
}

struct Ctx<'a> {
    src: &'a [u8],
    lang: Lang,
    out: Raws,
    /// enclosing class-like symbols: (node id, index in out.syms)
    classes: Vec<(usize, usize)>,
}

pub fn extract(parsers: &mut Parsers, lang: Lang, source: &[u8]) -> Option<Raws> {
    let tree = parsers.get(lang).parse(source, None)?;
    let root = tree.root_node();
    let mut ctx = Ctx { src: source, lang, out: Raws { has_errors: root.has_error(), ..Default::default() }, classes: Vec::new() };
    let mut cur = root.walk();
    loop {
        ctx.enter(cur.node());
        if cur.goto_first_child() {
            continue;
        }
        loop {
            ctx.exit(cur.node());
            if cur.goto_next_sibling() {
                break;
            }
            if !cur.goto_parent() {
                ctx.finish();
                return Some(ctx.out);
            }
        }
    }
}

impl Ctx<'_> {
    fn exit(&mut self, n: Node) {
        if self.classes.last().is_some_and(|c| c.0 == n.id()) {
            self.classes.pop();
        }
    }

    fn finish(&mut self) {
        self.out.calls.sort_by_key(|c| c.byte);
        // Symbols in declaration order (the JavaScript extractor reads lines top to bottom); parents were assigned while walking.
        let n = self.out.syms.len();
        let mut order: Vec<usize> = (0..n).collect();
        order.sort_by_key(|&i| (self.out.syms[i].decl_line, self.out.syms[i].start_byte));
        let mut rank = vec![0usize; n];
        for (r, &i) in order.iter().enumerate() {
            rank[i] = r;
        }
        let mut syms: Vec<Option<Sym>> = std::mem::take(&mut self.out.syms).into_iter().map(Some).collect();
        self.out.syms = order
            .iter()
            .map(|&i| {
                let mut s = syms[i].take().unwrap();
                s.parent = s.parent.map(|p| rank[p]);
                s
            })
            .collect();
    }

    fn push(&mut self, name: &str, raw: Raw, extent: Node, decl_line: u32, params: Vec<(String, String)>) -> usize {
        let idx = self.out.syms.len();
        let parent = self.classes.last().map(|c| c.1);
        self.out.syms.push(Sym { name: name.to_string(), raw, decl_line, start_line: if self.lang == Lang::CSharp { line(extent) } else { decl_line }, end_line: end_line(extent), start_byte: extent.start_byte(), end_byte: extent.end_byte(), parent, params, bases: Vec::new() });
        idx
    }

    fn enter(&mut self, n: Node) {
        match self.lang {
            Lang::CSharp => self.enter_cs(n),
            _ => self.enter_js(n),
        }
    }

    // ------------------------------------------------------------ JavaScript / TypeScript / TSX
    /// Row of the first child that is not a decorator (`@Injectable()` above `class X`).
    fn row_after_decorators(&self, n: Node) -> u32 {
        children(n).into_iter().find(|c| c.kind() != "decorator" && c.kind() != "comment").map_or(line(n), line)
    }
    fn outer<'t>(&self, n: Node<'t>) -> Node<'t> {
        match n.parent() {
            Some(p) if p.kind() == "export_statement" => p,
            _ => n,
        }
    }
    fn js_params(&self, f: Node) -> Vec<(String, String)> {
        let list = f.child_by_field_name("parameters").or_else(|| f.child_by_field_name("parameter"));
        let Some(list) = list else { return Vec::new() };
        if list.kind() == "identifier" {
            return vec![(text(list, self.src).to_string(), String::new())];
        }
        let mut out = Vec::new();
        for p in children(list).into_iter().filter(|p| p.is_named() && p.kind() != "comment") {
            let pat = p.child_by_field_name("pattern").or_else(|| p.child_by_field_name("left")).unwrap_or(p);
            let pat = if pat.kind() == "rest_pattern" { pat.named_child(0).unwrap_or(pat) } else { pat };
            let name = text(pat, self.src);
            let ty = p.child_by_field_name("type").map(|t| text(t, self.src).trim_start_matches(':').trim().to_string()).unwrap_or_default();
            out.push((if is_ident(name) { name.to_string() } else { "{…}".to_string() }, ty));
        }
        out
    }

    fn function_like(kind: &str) -> bool {
        matches!(kind, "arrow_function" | "function_expression" | "function" | "generator_function")
    }

    fn enter_js(&mut self, n: Node) {
        match n.kind() {
            "function_declaration" | "generator_function_declaration" => {
                if let Some(name) = field_text(n, "name", self.src) {
                    let ext = self.outer(n);
                    let params = self.js_params(n);
                    let decl = self.row_after_decorators(ext);
                    self.push(name, Raw::Function, ext, decl, params);
                }
            }
            "class_declaration" | "abstract_class_declaration" => {
                if let Some(name) = field_text(n, "name", self.src) {
                    let ext = self.outer(n);
                    let decl = self.row_after_decorators(ext);
                    let i = self.push(name, Raw::Class, ext, decl, Vec::new());
                    let bases = self.js_bases(n, true);
                    self.out.syms[i].bases = bases;
                    self.classes.push((n.id(), i));
                }
            }
            "interface_declaration" => {
                if let Some(name) = field_text(n, "name", self.src) {
                    let ext = self.outer(n);
                    let decl = self.row_after_decorators(ext);
                    let i = self.push(name, Raw::Interface, ext, decl, Vec::new());
                    let bases = self.js_bases(n, false);
                    self.out.syms[i].bases = bases;
                }
            }
            "type_alias_declaration" | "enum_declaration" => {
                if let Some(name) = field_text(n, "name", self.src) {
                    let ext = self.outer(n);
                    let decl = self.row_after_decorators(ext);
                    self.push(name, Raw::Type, ext, decl, Vec::new());
                }
            }
            "method_definition" => {
                let name = field_text(n, "name", self.src).unwrap_or("").trim_start_matches('#');
                if is_ident(name) && !is_keyword(name) {
                    let params = self.js_params(n);
                    let decl = self.row_after_decorators(n);
                    self.push(name, Raw::Method, n, decl, params);
                }
            }
            "public_field_definition" | "field_definition" => {
                // A class field holding a function (`handle = () => {}`): a method for the reader.
                let name = n.child_by_field_name("property").or_else(|| n.child_by_field_name("name")).map(|x| text(x, self.src).trim_start_matches('#')).unwrap_or("");
                if let Some(v) = n.child_by_field_name("value").filter(|v| Self::function_like(v.kind())) {
                    if is_ident(name) && !is_keyword(name) {
                        let params = self.js_params(v);
                        let decl = self.row_after_decorators(n);
                        self.push(name, Raw::Method, n, decl, params);
                    }
                }
            }
            "variable_declarator" => self.js_declarator(n),
            "call_expression" => self.js_call(n),
            "new_expression" => {
                if let Some(c) = n.child_by_field_name("constructor") {
                    match c.kind() {
                        "identifier" => self.add_call(text(c, self.src).to_string(), None, c),
                        "member_expression" => {
                            if let Some(p) = c.child_by_field_name("property") {
                                let receiver = self.member_receiver(c);
                                self.add_call(text(p, self.src).to_string(), receiver, p);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "import_statement" => self.js_import(n),
            "export_statement" => {
                if let Some(s) = n.child_by_field_name("source") {
                    self.out.imports.push((unquote(text(s, self.src)), line(n)));
                }
            }
            "string" | "template_string" => self.out.strings.push(StrLit { start: n.start_byte(), end: n.end_byte(), line: line(n) }),
            "jsx_opening_element" | "jsx_self_closing_element" => {
                if let Some(name) = n.child_by_field_name("name").filter(|x| x.kind() == "identifier") {
                    let t = text(name, self.src);
                    if t.as_bytes().first().is_some_and(u8::is_ascii_uppercase) {
                        self.out.jsx.push((t.to_string(), line(n)));
                    }
                }
            }
            _ => {}
        }
    }

    fn js_declarator(&mut self, n: Node) {
        let (Some(nm), Some(v)) = (n.child_by_field_name("name"), n.child_by_field_name("value")) else { return };
        if nm.kind() != "identifier" {
            // const { a, b: c } = require('x')
            if nm.kind() == "object_pattern" {
                self.js_require_pattern(nm, v);
            }
            return;
        }
        let name = text(nm, self.src);
        if v.kind() == "call_expression" && self.is_require(v) {
            if let Some(spec) = self.first_string_arg(v) {
                self.out.bindings.push(Binding { local: name.to_string(), spec, imported: "*".into() });
            }
        }
        let wrapped = v.kind() == "call_expression" && v.child_by_field_name("function").is_some_and(|f| matches!(text(f, self.src), "memo" | "forwardRef" | "useCallback" | "React.memo" | "React.forwardRef" | "React.useCallback"));
        if !(Self::function_like(v.kind()) || wrapped) {
            return;
        }
        let Some(stmt) = n.parent() else { return };
        let mut ext = if matches!(stmt.kind(), "lexical_declaration" | "variable_declaration") && stmt.named_child_count() == 1 { stmt } else { n };
        if ext.id() != n.id() {
            if let Some(p) = ext.parent().filter(|p| p.kind() == "export_statement") {
                ext = p;
            }
        }
        let params = if Self::function_like(v.kind()) { self.js_params(v) } else { Vec::new() };
        let decl = self.row_after_decorators(ext);
        self.push(name, Raw::Function, ext, decl, params);
    }

    fn js_require_pattern(&mut self, pat: Node, v: Node) {
        if v.kind() != "call_expression" || !self.is_require(v) {
            return;
        }
        let Some(spec) = self.first_string_arg(v) else { return };
        for p in children(pat) {
            match p.kind() {
                "shorthand_property_identifier_pattern" => {
                    let t = text(p, self.src).to_string();
                    self.out.bindings.push(Binding { local: t.clone(), spec: spec.clone(), imported: t });
                }
                "pair_pattern" => {
                    let key = field_text(p, "key", self.src).unwrap_or("");
                    let val = p.child_by_field_name("value").filter(|x| x.kind() == "identifier").map(|x| text(x, self.src)).unwrap_or("");
                    if is_ident(key) && !val.is_empty() {
                        self.out.bindings.push(Binding { local: val.to_string(), spec: spec.clone(), imported: key.to_string() });
                    }
                }
                _ => {}
            }
        }
    }

    fn is_require(&self, call: Node) -> bool {
        call.child_by_field_name("function").is_some_and(|f| f.kind() == "identifier" && text(f, self.src) == "require")
    }
    fn first_string_arg(&self, call: Node) -> Option<String> {
        let args = call.child_by_field_name("arguments")?;
        let s = children(args).into_iter().find(|x| x.is_named() && x.kind() != "comment")?;
        (s.kind() == "string" || s.kind() == "template_string").then(|| unquote(text(s, self.src)))
    }

    fn member_receiver(&self, member: Node) -> Option<String> {
        let o = member.child_by_field_name("object")?;
        match o.kind() {
            "identifier" | "this" | "super" => Some(text(o, self.src).to_string()),
            "member_expression" => field_text(o, "property", self.src).map(str::to_string),
            _ => None,
        }
    }

    fn add_call(&mut self, name: String, receiver: Option<String>, at: Node) {
        if name.is_empty() || is_not_call(&name) {
            return;
        }
        self.out.calls.push(Call { name, receiver, line: line(at), byte: at.start_byte() });
    }

    fn js_call(&mut self, n: Node) {
        let Some(mut f) = n.child_by_field_name("function") else { return };
        // `await a.b<T>(x)` parses with the await inside the function field (a grammar quirk with type arguments).
        while f.kind() == "await_expression" {
            let Some(inner) = f.named_child(0) else { return };
            f = inner;
        }
        match f.kind() {
            "identifier" => {
                let name = text(f, self.src);
                if name == "require" {
                    if let Some(spec) = self.first_string_arg(n) {
                        self.out.imports.push((spec, line(n)));
                    }
                    return;
                }
                self.add_call(name.to_string(), None, f);
            }
            "import" => {
                if let Some(spec) = self.first_string_arg(n) {
                    self.out.imports.push((spec, line(n)));
                }
            }
            "member_expression" => {
                if let Some(p) = f.child_by_field_name("property") {
                    let receiver = self.member_receiver(f);
                    self.add_call(text(p, self.src).trim_start_matches('#').to_string(), receiver, p);
                }
            }
            _ => {}
        }
    }

    fn js_import(&mut self, n: Node) {
        let Some(s) = n.child_by_field_name("source") else {
            // import x = require('y')
            for c in children(n) {
                if c.kind() == "import_require_clause" {
                    if let Some(s) = c.child_by_field_name("source") {
                        let spec = unquote(text(s, self.src));
                        if let Some(id) = children(c).into_iter().find(|x| x.kind() == "identifier") {
                            self.out.bindings.push(Binding { local: text(id, self.src).to_string(), spec: spec.clone(), imported: "*".into() });
                        }
                        self.out.imports.push((spec, line(n)));
                    }
                }
            }
            return;
        };
        let spec = unquote(text(s, self.src));
        self.out.imports.push((spec.clone(), line(n)));
        for clause in children(n).into_iter().filter(|c| c.kind() == "import_clause") {
            for part in children(clause) {
                match part.kind() {
                    "identifier" => self.out.bindings.push(Binding { local: text(part, self.src).to_string(), spec: spec.clone(), imported: "default".into() }),
                    "namespace_import" => {
                        if let Some(id) = children(part).into_iter().find(|x| x.kind() == "identifier") {
                            self.out.bindings.push(Binding { local: text(id, self.src).to_string(), spec: spec.clone(), imported: "*".into() });
                        }
                    }
                    "named_imports" => {
                        for sp in children(part).into_iter().filter(|x| x.kind() == "import_specifier") {
                            let imported = field_text(sp, "name", self.src).unwrap_or("");
                            let local = field_text(sp, "alias", self.src).unwrap_or(imported);
                            if is_ident(local) && is_ident(imported) {
                                self.out.bindings.push(Binding { local: local.to_string(), spec: spec.clone(), imported: imported.to_string() });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    /// Base types of a class or interface: (EXTENDS | IMPLEMENTS, name, provenance).
    fn js_bases(&self, n: Node, class: bool) -> Vec<(&'static str, String, &'static str)> {
        let mut out = Vec::new();
        let mut add = |kind: &'static str, t: &str| {
            if let Some(nm) = simple_name(t) {
                out.push((kind, nm, "extracted"));
            }
        };
        for c in children(n) {
            match c.kind() {
                "class_heritage" => {
                    let kids = children(c);
                    if kids.iter().any(|k| k.kind() == "extends_clause" || k.kind() == "implements_clause") {
                        for k in kids {
                            match k.kind() {
                                "extends_clause" => {
                                    for v in children(k).into_iter().filter(|x| x.is_named() && x.kind() != "type_arguments") {
                                        add("EXTENDS", text(v, self.src));
                                    }
                                }
                                "implements_clause" => {
                                    for v in children(k).into_iter().filter(|x| x.is_named()) {
                                        add("IMPLEMENTS", text(v, self.src));
                                    }
                                }
                                _ => {}
                            }
                        }
                    } else if let Some(v) = kids.into_iter().find(|x| x.is_named()) {
                        add("EXTENDS", text(v, self.src)); // plain JavaScript: `class A extends B`
                    }
                }
                "extends_type_clause" if !class => {
                    for v in children(c).into_iter().filter(|x| x.is_named()) {
                        add("EXTENDS", text(v, self.src));
                    }
                }
                _ => {}
            }
        }
        out
    }

    // ------------------------------------------------------------ C#
    fn cs_params(&self, n: Node) -> Vec<(String, String)> {
        let Some(list) = n.child_by_field_name("parameters") else { return Vec::new() };
        children(list)
            .into_iter()
            .filter(|p| p.kind() == "parameter")
            .filter_map(|p| Some((field_text(p, "name", self.src)?.to_string(), field_text(p, "type", self.src).unwrap_or("").to_string())))
            .collect()
    }

    fn cs_decl_line(&self, n: Node) -> u32 {
        children(n).into_iter().find(|c| c.kind() != "attribute_list" && c.kind() != "comment").map_or(line(n), line)
    }

    fn cs_receiver(&self, e: Node) -> Option<String> {
        match e.kind() {
            "identifier" | "predefined_type" => Some(text(e, self.src).to_string()),
            "this_expression" => Some("this".into()),
            "base_expression" => Some("base".into()),
            "member_access_expression" => e.child_by_field_name("name").and_then(|nm| self.cs_simple(nm)),
            _ => None,
        }
    }
    fn cs_cond_receiver(&self, e: Node) -> Option<String> {
        if e.kind() == "conditional_access_expression" {
            return children(e).into_iter().rev().find(|c| c.kind() == "member_binding_expression").and_then(|b| b.child_by_field_name("name")).and_then(|x| self.cs_simple(x));
        }
        self.cs_receiver(e)
    }
    fn cs_simple(&self, nm: Node) -> Option<String> {
        match nm.kind() {
            "identifier" => Some(text(nm, self.src).to_string()),
            "generic_name" => children(nm).into_iter().find(|c| c.kind() == "identifier").map(|c| text(c, self.src).to_string()),
            _ => None,
        }
    }

    fn enter_cs(&mut self, n: Node) {
        match n.kind() {
            "class_declaration" | "struct_declaration" | "record_declaration" | "record_struct_declaration" | "interface_declaration" | "enum_declaration" => {
                let Some(name) = field_text(n, "name", self.src) else { return };
                let raw = match n.kind() {
                    "interface_declaration" => Raw::Interface,
                    "enum_declaration" => Raw::Type,
                    _ => Raw::Class,
                };
                let decl = self.cs_decl_line(n);
                let i = self.push(name, raw.clone(), n, decl, Vec::new());
                if raw != Raw::Type {
                    let bases = self.cs_bases(n);
                    self.out.syms[i].bases = bases;
                }
                self.classes.push((n.id(), i));
            }
            // Only declarations with a body: the same members the JavaScript extractor lists (an interface or abstract member has none).
            "method_declaration" | "constructor_declaration" | "destructor_declaration" | "local_function_statement" => {
                let Some(name) = field_text(n, "name", self.src) else { return };
                if n.child_by_field_name("body").is_none() {
                    return;
                }
                let params = self.cs_params(n);
                let decl = self.cs_decl_line(n);
                self.push(name.trim_start_matches('~'), Raw::Method, n, decl, params);
            }
            "invocation_expression" => {
                let Some(f) = n.child_by_field_name("function") else { return };
                let (name, receiver, at) = match f.kind() {
                    "identifier" => (Some(text(f, self.src).to_string()), None, f),
                    "generic_name" => (self.cs_simple(f), None, f),
                    "member_access_expression" => {
                        let nm = f.child_by_field_name("name");
                        (nm.and_then(|x| self.cs_simple(x)), f.child_by_field_name("expression").and_then(|e| self.cs_receiver(e)), nm.unwrap_or(f))
                    }
                    "conditional_access_expression" => {
                        // `a?.B()` / `a?.b?.C()`: the call is the member binding at the end of the chain; the object is what precedes it.
                        let bind = children(f).into_iter().rev().find(|c| c.kind() == "member_binding_expression");
                        let nm = bind.and_then(|b| b.child_by_field_name("name"));
                        let cond = f.child_by_field_name("condition").and_then(|e| self.cs_cond_receiver(e));
                        (nm.and_then(|x| self.cs_simple(x)), cond, nm.unwrap_or(f))
                    }
                    "member_binding_expression" => {
                        let nm = f.child_by_field_name("name");
                        let cond = n.parent().filter(|p| p.kind() == "conditional_access_expression").and_then(|p| p.child_by_field_name("condition"));
                        (nm.and_then(|x| self.cs_simple(x)), cond.and_then(|e| self.cs_receiver(e)), nm.unwrap_or(f))
                    }
                    _ => (None, None, f),
                };
                if let Some(nm) = name {
                    self.add_call(nm, receiver, at);
                }
            }
            "object_creation_expression" => {
                if let Some(t) = n.child_by_field_name("type") {
                    let (name, receiver) = match t.kind() {
                        "qualified_name" => (t.child_by_field_name("name").and_then(|x| self.cs_simple(x)), t.child_by_field_name("qualifier").and_then(|q| self.cs_receiver(q).or_else(|| if q.kind() == "qualified_name" { q.child_by_field_name("name").and_then(|x| self.cs_simple(x)) } else { None }))),
                        _ => (self.cs_simple(t), None),
                    };
                    if let Some(nm) = name {
                        self.add_call(nm, receiver, t);
                    }
                }
            }
            "using_directive" => {
                if !children(n).iter().any(|c| c.kind() == "=") && n.child_by_field_name("name").is_none() {
                    if let Some(nm) = children(n).into_iter().rev().find(|c| matches!(c.kind(), "identifier" | "qualified_name")) {
                        self.out.imports.push((text(nm, self.src).to_string(), line(n)));
                    }
                }
            }
            "string_literal" | "verbatim_string_literal" | "raw_string_literal" | "interpolated_string_expression" => {
                self.out.strings.push(StrLit { start: n.start_byte(), end: n.end_byte(), line: line(n) })
            }
            _ => {}
        }
    }

    fn cs_bases(&self, n: Node) -> Vec<(&'static str, String, &'static str)> {
        let Some(list) = children(n).into_iter().find(|c| c.kind() == "base_list") else { return Vec::new() };
        let mut names = Vec::new();
        for t in children(list).into_iter().filter(|c| c.is_named() && c.kind() != "comment") {
            let raw = match t.kind() {
                "primary_constructor_base_type" => t.child_by_field_name("type").map(|x| text(x, self.src)).unwrap_or(""),
                _ => text(t, self.src),
            };
            if let Some(nm) = simple_name(raw.split('<').next().unwrap_or(raw)) {
                names.push(nm);
            }
        }
        // C#: "IFoo" is an interface by convention; later entries are interfaces. Guesses: heuristic (same rule as the JavaScript extractor).
        names.into_iter().enumerate().map(|(i, nm)| (if nm.len() > 1 && nm.starts_with('I') && nm.as_bytes()[1].is_ascii_uppercase() || i > 0 { "IMPLEMENTS" } else { "EXTENDS" }, nm, "heuristic")).collect()
    }
}

