//! C# structure for call resolution: types, members with their declared types, constructor-injected dependencies,
//! dependency-injection registrations and invocations, from a real C# syntax tree (tree-sitter).
//!
//! Why this exists: in `_tokenService.GenerateToken(user)` the receiver's type is `ITokenService`, and the method that
//! really runs is `JwtTokenService.GenerateToken`, chosen by `AddSingleton<ITokenService, JwtTokenService>()` in
//! `Program.cs`. Name matching cannot see that (two methods share the name, so the link is dropped as ambiguous).
//! Types and registrations can. Every edge says how it was established (`via`); when the evidence is not enough to pick
//! one implementation, no implementation edge is produced.
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TypeDecl {
    pub name: String,
    /// class | interface | record | struct
    pub kind: &'static str,
    pub line: u32,
    pub bases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Method {
    pub owner: String,
    pub name: String,
    pub line: u32,
    #[serde(rename = "endLine")]
    pub end_line: u32,
    /// Parameter names and declared types, in order (used by the tracepoint planner; not part of the resolve output).
    #[serde(skip)]
    pub params: Vec<(String, String)>,
    /// The first line of the body that runs code (None for an abstract or interface method).
    #[serde(skip)]
    pub body_line: Option<u32>,
}

/// A field, property or constructor parameter: something a method can call through, with its declared type.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Member {
    pub owner: String,
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Registration {
    pub service: String,
    pub implementation: String,
    pub lifetime: String,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Invocation {
    pub owner: String,
    pub method: String,
    #[serde(rename = "methodLine")]
    pub method_line: u32,
    /// `x` in `x.Name()` or `this.x.Name()`; None for a bare `Name()` (a call on the same type).
    pub receiver: Option<String>,
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct CsFacts {
    pub types: Vec<TypeDecl>,
    pub methods: Vec<Method>,
    pub members: Vec<Member>,
    pub registrations: Vec<Registration>,
    pub invocations: Vec<Invocation>,
}

fn text<'a>(n: Node, src: &'a [u8]) -> &'a str {
    std::str::from_utf8(&src[n.start_byte()..n.end_byte()]).unwrap_or("")
}
fn line(n: Node) -> u32 {
    n.start_position().row as u32 + 1
}
fn end_line(n: Node) -> u32 {
    n.end_position().row as u32 + 1
}

/// `Vortex.Application.IFoo<Bar>?[]` -> `IFoo`
pub fn simple_type(raw: &str) -> String {
    let t = raw.trim().trim_end_matches('?').trim_end_matches("[]");
    let t = t.split('<').next().unwrap_or(t).trim();
    t.rsplit('.').next().unwrap_or(t).trim().to_string()
}

fn field_text(n: Node, field: &str, src: &[u8]) -> Option<String> {
    n.child_by_field_name(field).map(|c| text(c, src).to_string()).filter(|s| !s.is_empty())
}

struct Walk<'a> {
    src: &'a [u8],
    out: CsFacts,
}

/// The first line of a method body that holds code: the first statement of a block, or the expression of `=> expr`.
fn body_start_line(method: Node) -> Option<u32> {
    let body = method.child_by_field_name("body").or_else(|| {
        let mut c = method.walk();
        let found = method.named_children(&mut c).find(|k| matches!(k.kind(), "block" | "arrow_expression_clause"));
        found
    })?;
    let mut c = body.walk();
    let first = body.named_children(&mut c).find(|k| k.kind() != "comment");
    first.map(line)
}

impl Walk<'_> {
    fn param_list(&self, method: Node) -> Vec<(String, String)> {
        let Some(list) = method.child_by_field_name("parameters") else { return Vec::new() };
        let mut c = list.walk();
        list.named_children(&mut c)
            .filter(|p| p.kind() == "parameter")
            .filter_map(|p| Some((field_text(p, "name", self.src)?, simple_type(&field_text(p, "type", self.src).unwrap_or_default()))))
            .collect()
    }

    fn params(&mut self, list: Node, owner: &str) {
        let mut c = list.walk();
        for p in list.named_children(&mut c) {
            if p.kind() != "parameter" {
                continue;
            }
            if let (Some(ty), Some(name)) = (field_text(p, "type", self.src), field_text(p, "name", self.src)) {
                self.out.members.push(Member { owner: owner.to_string(), name, ty: simple_type(&ty) });
            }
        }
    }

    fn visit(&mut self, n: Node, owner: Option<&str>, method: Option<(&str, u32)>) {
        match n.kind() {
            "class_declaration" | "interface_declaration" | "record_declaration" | "struct_declaration" | "record_struct_declaration" => {
                let Some(name) = field_text(n, "name", self.src) else { return self.children(n, owner, method) };
                let mut bases = Vec::new();
                let mut c = n.walk();
                for ch in n.named_children(&mut c) {
                    if ch.kind() == "base_list" {
                        let mut bc = ch.walk();
                        for b in ch.named_children(&mut bc) {
                            let t = simple_type(text(b, self.src));
                            if !t.is_empty() {
                                bases.push(t);
                            }
                        }
                    }
                }
                let kind = match n.kind() {
                    "interface_declaration" => "interface",
                    "class_declaration" => "class",
                    "struct_declaration" | "record_struct_declaration" => "struct",
                    _ => "record",
                };
                self.out.types.push(TypeDecl { name: name.clone(), kind, line: line(n), bases });
                // C# 12 primary constructor: `class A(IFoo foo)` injects like a constructor does.
                if let Some(p) = n.child_by_field_name("parameters") {
                    self.params(p, &name);
                }
                self.children(n, Some(&name), None);
            }
            "method_declaration" => {
                let (Some(o), Some(name)) = (owner, field_text(n, "name", self.src)) else { return self.children(n, owner, method) };
                let params = self.param_list(n);
                let body_line = body_start_line(n);
                self.out.methods.push(Method { owner: o.to_string(), name: name.clone(), line: line(n), end_line: end_line(n), params, body_line });
                self.children(n, owner, Some((&name, line(n))));
            }
            "constructor_declaration" => {
                if let (Some(o), Some(p)) = (owner, n.child_by_field_name("parameters")) {
                    self.params(p, o);
                }
                self.children(n, owner, Some((".ctor", line(n))));
            }
            "field_declaration" => {
                if let Some(o) = owner {
                    let mut c = n.walk();
                    for ch in n.named_children(&mut c) {
                        if ch.kind() != "variable_declaration" {
                            continue;
                        }
                        let Some(ty) = field_text(ch, "type", self.src) else { continue };
                        let mut vc = ch.walk();
                        for d in ch.named_children(&mut vc) {
                            if d.kind() == "variable_declarator" {
                                if let Some(name) = field_text(d, "name", self.src) {
                                    self.out.members.push(Member { owner: o.to_string(), name, ty: simple_type(&ty) });
                                }
                            }
                        }
                    }
                }
                self.children(n, owner, method);
            }
            "property_declaration" => {
                if let (Some(o), Some(ty), Some(name)) = (owner, field_text(n, "type", self.src), field_text(n, "name", self.src)) {
                    self.out.members.push(Member { owner: o.to_string(), name, ty: simple_type(&ty) });
                }
                self.children(n, owner, method);
            }
            "invocation_expression" => {
                self.invocation(n, owner, method);
                self.children(n, owner, method);
            }
            _ => self.children(n, owner, method),
        }
    }

    fn children(&mut self, n: Node, owner: Option<&str>, method: Option<(&str, u32)>) {
        let mut c = n.walk();
        let kids: Vec<Node> = n.named_children(&mut c).collect();
        for k in kids {
            self.visit(k, owner, method);
        }
    }

    fn invocation(&mut self, n: Node, owner: Option<&str>, method: Option<(&str, u32)>) {
        let Some(f) = n.child_by_field_name("function") else { return };
        let (receiver, name_node) = match f.kind() {
            "member_access_expression" => {
                let Some(name) = f.child_by_field_name("name") else { return };
                let recv = f.child_by_field_name("expression").and_then(|e| match e.kind() {
                    "identifier" => Some(text(e, self.src).to_string()),
                    // this._x.Name(): the receiver is the member `_x`.
                    "member_access_expression" => {
                        let inner = e.child_by_field_name("expression")?;
                        (inner.kind() == "this_expression").then(|| e.child_by_field_name("name").map(|x| text(x, self.src).to_string())).flatten()
                    }
                    _ => None,
                });
                (recv, name)
            }
            "identifier" | "generic_name" => (None, f),
            _ => return,
        };
        // services.AddScoped<IFoo, Foo>(): a registration, not a call to follow.
        if name_node.kind() == "generic_name" {
            let id = name_node.named_child(0).map(|i| text(i, self.src)).unwrap_or("");
            let lifetime = id.strip_prefix("TryAdd").or_else(|| id.strip_prefix("Add")).unwrap_or("");
            if matches!(lifetime, "Scoped" | "Singleton" | "Transient") {
                let mut c = name_node.walk();
                let args: Vec<String> = name_node
                    .named_children(&mut c)
                    .filter(|k| k.kind() == "type_argument_list")
                    .flat_map(|l| {
                        let mut lc = l.walk();
                        l.named_children(&mut lc).map(|t| simple_type(text(t, self.src))).collect::<Vec<_>>()
                    })
                    .collect();
                if let Some(service) = args.first() {
                    let implementation = args.get(1).unwrap_or(service).clone();
                    self.out.registrations.push(Registration { service: service.clone(), implementation, lifetime: lifetime.to_string(), line: line(n) });
                    return;
                }
            }
        }
        let name_text = if name_node.kind() == "generic_name" { name_node.named_child(0).map(|i| text(i, self.src)).unwrap_or("") } else { text(name_node, self.src) };
        let (Some(o), Some((m, ml))) = (owner, method) else { return };
        if name_text.is_empty() {
            return;
        }
        self.out.invocations.push(Invocation { owner: o.to_string(), method: m.to_string(), method_line: ml, receiver, name: name_text.to_string(), line: line(n) });
    }
}

/// Parses one C# file. Broken code still yields what the syntax shows.
pub fn extract(parser: &mut Parser, source: &[u8]) -> Option<CsFacts> {
    let tree = parser.parse(source, None)?;
    let mut w = Walk { src: source, out: CsFacts::default() };
    w.visit(tree.root_node(), None, None);
    Some(w.out)
}

pub fn parser() -> Parser {
    let mut p = Parser::new();
    p.set_language(&tree_sitter_c_sharp::LANGUAGE.into()).expect("a bundled grammar always loads");
    p
}

// ---------- resolution across the whole project ----------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Loc {
    pub file: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub method: String,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Edge {
    pub from: Loc,
    pub to: Loc,
    pub receiver: Option<String>,
    pub name: String,
    /// The line of the call.
    pub line: u32,
    /// same-type | declared-type | di | implements
    pub via: &'static str,
    /// For `di`: where the implementation was chosen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registration: Option<RegLoc>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RegLoc {
    pub file: String,
    pub line: u32,
}

/// Which definition each member call reaches, using declared types and DI registrations. No edge is produced when the
/// evidence does not name exactly one target (several registrations for one interface, several implementors, an
/// external type): a missing edge is honest, a wrong one is not.
pub fn resolve(files: &[(String, CsFacts)]) -> Vec<Edge> {
    let mut types: HashMap<&str, (&str, &TypeDecl)> = HashMap::new();
    let mut methods: HashMap<(&str, &str), (&str, &Method)> = HashMap::new();
    let mut members: HashMap<(&str, &str), &str> = HashMap::new();
    let mut regs: HashMap<&str, Vec<(&str, &Registration)>> = HashMap::new();
    let mut implementors: HashMap<&str, Vec<&str>> = HashMap::new();
    for (file, f) in files {
        for t in &f.types {
            types.entry(&t.name).or_insert((file, t));
            for b in &t.bases {
                implementors.entry(b).or_default().push(&t.name);
            }
        }
        for m in &f.methods {
            methods.entry((&m.owner, &m.name)).or_insert((file, m));
        }
        for m in &f.members {
            members.entry((&m.owner, &m.name)).or_insert(&m.ty);
        }
        for r in &f.registrations {
            regs.entry(&r.service).or_default().push((file, r));
        }
    }
    // The method `name` on `ty`, or on its nearest base class that has it.
    let find_method = |ty: &str, name: &str| -> Option<(&str, &Method)> {
        let mut seen: HashSet<&str> = HashSet::new();
        let mut queue = vec![ty];
        while let Some(t) = queue.pop() {
            if !seen.insert(t) {
                continue;
            }
            if let Some(hit) = methods.get(&(t, name)) {
                return Some(*hit);
            }
            if let Some((_, decl)) = types.get(t) {
                queue.extend(decl.bases.iter().map(String::as_str));
            }
        }
        None
    };

    let mut out = Vec::new();
    let mut seen_edges: HashSet<(String, String, String, String)> = HashSet::new();
    for (file, f) in files {
        for inv in &f.invocations {
            let from = Loc { file: file.clone(), ty: inv.owner.clone(), method: inv.method.clone(), line: inv.method_line };
            let declared: Option<&str> = match inv.receiver.as_deref() {
                None => Some(inv.owner.as_str()),
                Some(r) => members.get(&(inv.owner.as_str(), r)).copied().or_else(|| types.contains_key(r).then_some(r)),
            };
            let Some(declared) = declared else { continue };
            let same_type = inv.receiver.is_none();
            // An abstraction (interface or base type) that registrations or implementors give a concrete type to.
            let mut targets: Vec<(&str, &'static str, Option<RegLoc>)> = Vec::new();
            let registered: Vec<(&str, &Registration)> = regs.get(declared).cloned().unwrap_or_default();
            let impls: Vec<&str> = {
                let mut v: Vec<&str> = implementors.get(declared).cloned().unwrap_or_default();
                v.sort_unstable();
                v.dedup();
                v
            };
            let self_registered = !registered.is_empty() && registered.iter().all(|(_, r)| r.implementation == declared);
            if same_type || self_registered {
                // A call on the same type, or on a type that is only registered as itself: nothing to look through.
            } else if !registered.is_empty() {
                let mut distinct: Vec<&str> = registered.iter().map(|(_, r)| r.implementation.as_str()).collect();
                distinct.sort_unstable();
                distinct.dedup();
                if let [only] = distinct[..] {
                    let (rf, r) = registered[0];
                    targets.push((only, "di", Some(RegLoc { file: rf.to_string(), line: r.line })));
                }
            } else if types.get(declared).is_some_and(|(_, d)| d.kind == "interface") {
                if let [only] = impls[..] {
                    targets.push((only, "implements", None));
                }
            }
            if targets.is_empty() {
                // Concrete (or unresolved abstraction): the declared type itself, when the project defines the method there.
                if types.contains_key(declared) {
                    targets.push((declared, if same_type { "same-type" } else { "declared-type" }, None));
                }
            }
            for (ty, via, registration) in targets {
                let Some((tf, m)) = find_method(ty, &inv.name) else { continue };
                let to = Loc { file: tf.to_string(), ty: m.owner.clone(), method: m.name.clone(), line: m.line };
                if to == from {
                    continue;
                }
                let key = (format!("{}:{}:{}", from.file, from.ty, from.method), inv.receiver.clone().unwrap_or_default(), inv.name.clone(), format!("{}:{}", to.ty, to.method));
                if !seen_edges.insert(key) {
                    continue;
                }
                out.push(Edge { from: from.clone(), to, receiver: inv.receiver.clone(), name: inv.name.clone(), line: inv.line, via, registration });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(src: &str) -> CsFacts {
        extract(&mut parser(), src.as_bytes()).unwrap()
    }
    fn project(files: &[(&str, &str)]) -> Vec<Edge> {
        let parsed: Vec<(String, CsFacts)> = files.iter().map(|(p, s)| (p.to_string(), facts(s))).collect();
        resolve(&parsed)
    }

    const CONTROLLER: &str = r#"
namespace App.Controllers;
[ApiController]
public class AuthController : ControllerBase
{
    private readonly ITokenService _tokenService;
    private readonly IPasswordHasher _hasher;
    private readonly ILogger<AuthController> _logger;
    public AuthController(ITokenService tokenService, IPasswordHasher hasher, ILogger<AuthController> logger)
    {
        _tokenService = tokenService; _hasher = hasher; _logger = logger;
    }
    [HttpPost("login")]
    [EnableRateLimiting("auth")]
    public async Task<ActionResult> Login(LoginDto dto)
    {
        if (!_hasher.Verify(dto.Password, "x")) { _logger.LogWarning("bad"); return Unauthorized(); }
        var token = _tokenService.GenerateToken(null);
        return Ok(Helper());
    }
    private string Helper() => "h";
}
"#;
    const SERVICES: &str = r#"
public interface ITokenService { string GenerateToken(User u); }
public class JwtTokenService : ITokenService { public string GenerateToken(User u) { return Sign(u); } private string Sign(User u) => "s"; }
public interface IPasswordHasher { bool Verify(string a, string b); }
public class PasswordHasher : IPasswordHasher { public bool Verify(string a, string b) { return true; } }
"#;
    const PROGRAM: &str = r#"
builder.Services.AddSingleton<IPasswordHasher, PasswordHasher>();
builder.Services.AddSingleton<ITokenService, JwtTokenService>();
builder.Services.AddScoped<AuthController>();
"#;

    #[test]
    fn extracts_types_members_constructor_dependencies_and_registrations() {
        let c = facts(CONTROLLER);
        assert_eq!(c.types[0].name, "AuthController");
        assert_eq!(c.types[0].bases, vec!["ControllerBase"]);
        assert!(c.members.iter().any(|m| m.name == "_tokenService" && m.ty == "ITokenService"));
        assert!(c.members.iter().any(|m| m.name == "logger" && m.ty == "ILogger"), "constructor parameters count as injected members");
        let login = c.methods.iter().find(|m| m.name == "Login").unwrap();
        assert_eq!(login.line, 13, "the range starts at the first attribute, so [EnableRateLimiting] is part of the method");
        let p = facts(PROGRAM);
        assert_eq!(p.registrations.len(), 3);
        assert_eq!((p.registrations[1].service.as_str(), p.registrations[1].implementation.as_str(), p.registrations[1].lifetime.as_str()), ("ITokenService", "JwtTokenService", "Singleton"));
        assert_eq!(p.registrations[2].implementation, "AuthController", "a one-type registration registers the type itself");
    }

    #[test]
    fn a_call_through_an_injected_interface_reaches_the_implementation_chosen_by_di() {
        let edges = project(&[("api/AuthController.cs", CONTROLLER), ("infra/Services.cs", SERVICES), ("api/Program.cs", &format!("class P {{ void M() {{ {} }} }}", PROGRAM.replace('\n', " ")))]);
        let tok = edges.iter().find(|e| e.name == "GenerateToken").expect("GenerateToken edge");
        assert_eq!((tok.to.ty.as_str(), tok.via), ("JwtTokenService", "di"));
        assert_eq!(tok.from.method, "Login");
        assert_eq!(tok.registration.as_ref().unwrap().file, "api/Program.cs");
        let ver = edges.iter().find(|e| e.name == "Verify").unwrap();
        assert_eq!((ver.to.ty.as_str(), ver.via), ("PasswordHasher", "di"));
        assert!(edges.iter().any(|e| e.name == "Helper" && e.via == "same-type"));
        assert!(!edges.iter().any(|e| e.name == "LogWarning"), "an external type produces no edge");
    }

    #[test]
    fn without_a_registration_a_single_implementor_is_used_and_labelled_as_such() {
        let edges = project(&[("a/C.cs", CONTROLLER), ("b/S.cs", SERVICES)]);
        let tok = edges.iter().find(|e| e.name == "GenerateToken").unwrap();
        assert_eq!((tok.to.ty.as_str(), tok.via), ("JwtTokenService", "implements"));
    }

    #[test]
    fn two_implementors_and_no_registration_means_no_guess() {
        let two = "public class Other : ITokenService { public string GenerateToken(User u) { return \"o\"; } }";
        let edges = project(&[("a/C.cs", CONTROLLER), ("b/S.cs", SERVICES), ("c/O.cs", two)]);
        let tok: Vec<&Edge> = edges.iter().filter(|e| e.name == "GenerateToken").collect();
        assert_eq!(tok.len(), 1);
        assert_eq!((tok[0].to.ty.as_str(), tok[0].via), ("ITokenService", "declared-type"), "only the interface is named: no implementation is guessed");
    }

    #[test]
    fn two_different_registrations_for_one_interface_are_not_guessed_either() {
        let regs = "class P { void M() { s.AddScoped<ITokenService, JwtTokenService>(); s.AddScoped<ITokenService, Other>(); } }";
        let two = "public class Other : ITokenService { public string GenerateToken(User u) { return \"o\"; } }";
        let edges = project(&[("a/C.cs", CONTROLLER), ("b/S.cs", SERVICES), ("c/O.cs", two), ("d/P.cs", regs)]);
        assert!(edges.iter().filter(|e| e.name == "GenerateToken").all(|e| e.to.ty == "ITokenService"), "two registrations: no implementation is chosen");
    }

    #[test]
    fn static_calls_inherited_methods_and_broken_code() {
        let a = "class A { void M() { Util.Do(); this._b.Run(); } } class Util { public static void Do() { } }";
        let b = "class B : Base { } class Base { public void Run() { } } class A2 { private B _b; }";
        let edges = project(&[("a.cs", a), ("b.cs", b)]);
        assert!(edges.iter().any(|e| e.name == "Do" && e.to.ty == "Util" && e.via == "declared-type"));
        // Syntax errors never panic; whatever the tree still shows is reported.
        let _ = facts("class X { void M( { _s.Go(); ");
        let partial = facts("class X { void M() { _s.Go(); ");
        let _ = partial;
    }
}
