//! Text-pattern facts: HTTP routes, client calls, UI strings and handlers, data access, environment reads.
//!
//! These are heuristics over source text (a route is "a call that looks like `app.get('/x', handler)`"), not syntax, so
//! they are ported one to one from `src/indexer/extract.js` and `src/knowledge/facts.js` and must give the same answers
//! (the parity test runs both on real files). Facts that need real structure (symbols, calls, imports) are in `syntax.rs`.
//! Patterns are written the way the JavaScript ones are; `rx` makes `\w`, `\d` and `\b` ASCII-only like JavaScript's.
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

/// Compiles a JavaScript-style pattern: `\w`, `\W`, `\d` and `\b` mean ASCII, as they do in JavaScript.
pub fn rx(p: &str) -> Regex {
    let mut out = String::with_capacity(p.len() + 16);
    let mut in_class = false;
    let mut it = p.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\\' => match it.next() {
                Some('w') => out.push_str(if in_class { "A-Za-z0-9_" } else { "[A-Za-z0-9_]" }),
                Some('W') => out.push_str("[^A-Za-z0-9_]"),
                Some('d') => out.push_str(if in_class { "0-9" } else { "[0-9]" }),
                Some('b') if !in_class => out.push_str("(?-u:\\b)"),
                Some(n) => {
                    out.push('\\');
                    out.push(n);
                }
                None => out.push('\\'),
            },
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                if it.peek() == Some(&'^') {
                    out.push('^');
                    it.next();
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            _ => out.push(c),
        }
    }
    Regex::new(&out).unwrap_or_else(|e| panic!("bad pattern {p}: {e}"))
}

/// The source split into lines the way the JavaScript side does (`split(/\r?\n/)`), with a way back from a byte offset to a line.
pub struct Src<'a> {
    pub text: &'a str,
    pub lines: Vec<&'a str>,
    nl: Vec<usize>,
}

impl<'a> Src<'a> {
    pub fn new(text: &'a str) -> Self {
        let lines = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        let nl = text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i).collect();
        Src { text, lines, nl }
    }
    /// 1-based line of a byte offset.
    pub fn line_at(&self, idx: usize) -> u32 {
        self.nl.partition_point(|&p| p < idx) as u32 + 1
    }
    pub fn line(&self, n: u32) -> &'a str {
        self.lines.get((n as usize).wrapping_sub(1)).copied().unwrap_or("")
    }
    /// Lines `from..=to` (1-based) joined with `\n`.
    pub fn slice(&self, from: u32, to: u32) -> String {
        let a = (from as usize).saturating_sub(1).min(self.lines.len());
        let b = (to as usize).min(self.lines.len()).max(a);
        self.lines[a..b].join("\n")
    }
}

const KEYWORDS: &[&str] = &["if", "for", "while", "switch", "catch", "return", "function", "new", "else", "do", "try", "with", "sizeof", "typeof", "await", "yield", "throw", "case", "elif", "when", "match", "loop", "foreach", "using", "lock", "synchronized", "super", "this", "constructor"];
pub fn is_keyword(n: &str) -> bool {
    KEYWORDS.contains(&n)
}
const NOT_CALLS: &[&str] = &["async", "require", "import", "super", "print", "println", "printf", "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "range", "isinstance", "console", "typeof", "instanceof", "assert", "expect", "describe", "it", "test"];
pub fn is_not_call(n: &str) -> bool {
    NOT_CALLS.contains(&n) || is_keyword(n) || n.as_bytes().first().is_some_and(u8::is_ascii_digit)
}

fn word_before(text: &str, idx: usize, extra: &str) -> bool {
    text[..idx].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || extra.contains(c))
}

// ---------------------------------------------------------------- routes
struct RouteRe {
    re: Regex,
    named: bool,
    swap: bool,
    method: Option<&'static str>,
    prefix: Option<&'static str>,
}
fn route_re(p: &str, swap: bool, method: Option<&'static str>, prefix: Option<&'static str>) -> RouteRe {
    RouteRe { re: rx(p), named: false, swap, method, prefix }
}
static ROUTE_RES: LazyLock<Vec<RouteRe>> = LazyLock::new(|| {
    vec![
        RouteRe { re: rx(r#"(?i)(?P<recv>[A-Za-z_$][\w$]*)\.(?P<verb>get|post|put|patch|delete|all)\(\s*['"`](?P<path>[^'"`]+)['"`]\s*(?P<comma>,)?"#), named: true, swap: false, method: None, prefix: None },
        route_re(r#"@(Get|Post|Put|Patch|Delete)(?:Mapping)?\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*['"]([^'"]*)['"]"#, false, None, None),
        route_re(r#"@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?['"]([^'"]+)['"](?:[^)]*method\s*=\s*RequestMethod\.(\w+))?"#, true, None, None),
        route_re(r#"@\w+\.route\(\s*['"]([^'"]+)['"](?:[^)]*methods\s*=\s*\[\s*['"](\w+))?"#, true, None, None),
        route_re(r#"@\w+\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]"#, false, None, None),
        route_re(r#"\b(?:re_)?path\(\s*r?['"]\^?([^'"$]*)\$?['"]\s*,"#, false, Some("ANY"), Some("/")),
        route_re(r#"\[Http(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)""#, false, None, None),
        route_re(r#"\.(?:HandleFunc|Handle)\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"]+)""#, false, None, None),
        route_re(r#"\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*"(/[^"]*)""#, false, None, None),
        route_re(r#"(?m)^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]"#, false, None, None),
        route_re(r#"Route::(get|post|put|patch|delete|any)\(\s*['"]([^'"]+)['"]"#, false, None, None),
        route_re(r#"\.route\(\s*"([^"]+)"\s*,\s*(get|post|put|patch|delete)"#, true, None, None),
        route_re(r#"#\[(get|post|put|patch|delete)\(\s*"([^"]+)""#, false, None, None),
        route_re(r#"(?m)^\s*(get|post|put|patch|delete)\s+"([^"]+)"\s*,"#, false, None, None),
    ]
});
static FILE_PREFIX: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        rx(r#"APIRouter\([^)]*?prefix\s*=\s*['"]([^'"]+)['"]"#),
        rx(r#"Blueprint\([^)]*?url_prefix\s*=\s*['"]([^'"]+)['"]"#),
        rx(r#"@Controller\(\s*['"]([^'"]+)['"]"#),
        rx(r#"@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?['"]([^'"]+)['"][^)]*\)\s*(?:\n\s*@\w+(?:\([^)]*\))?)*\s*\n?\s*(?:public\s+|final\s+|abstract\s+)*class\b"#),
        rx(r#"\[Route\(\s*"([^"\[\]]+)"\s*\)\]\s*(?:\[[^\]]+\]\s*)*(?:public\s+)?(?:sealed\s+)?class\b"#),
    ]
});
static SERVER_FILE: LazyLock<Regex> = LazyLock::new(|| rx(r#"\b(?:require\(\s*|from\s+)['"](?:express|fastify|koa|@koa/router|koa-router|hono|restify|@hapi/hapi|polka|h3|elysia|@nestjs/[\w-]+|next/server)['"]|\bexpress\.Router\(|\bRouter\(\s*\)|\(\s*req\s*,\s*res\b|\(\s*request\s*,\s*reply\b"#));
static ROUTER_DECL: LazyLock<Regex> = LazyLock::new(|| rx(r#"\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>]+\s*)?=\s*(?:await\s+)?(?:express\.Router|Router|express|new\s+(?:express\.)?Router|new\s+Hono|new\s+Koa|new\s+Elysia|Fastify|fastify|polka)\s*\("#));
static SERVER_RECEIVERS: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(?:app|router|fastify|hono|server)$"));
static NAMED_SERVER: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^[\w$]*(?:router|routes|app|server)$"));
static AMBIGUOUS_RECEIVERS: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(?:api|r|route|routes)$"));
static ROUTE_CHAIN: LazyLock<Regex> = LazyLock::new(|| rx(r#"(?i)([A-Za-z_$][\w$]*)\.route\(\s*['"`]([^'"`]+)['"`]\s*\)((?:\s*\.\s*(?:get|post|put|patch|delete|all)\s*\([^;]{0,400}?\))+)"#));
static CHAIN_VERB: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\.\s*(get|post|put|patch|delete|all)\s*\(([^()]*)\)"));
static IDENT_PATH: LazyLock<Regex> = LazyLock::new(|| rx(r"^[A-Za-z_$][\w$.]*$"));

pub struct Route {
    pub method: String,
    pub path: String,
    pub line: u32,
}

struct Found {
    verb: Option<String>,
    path: String,
    index: usize,
    prefix: Option<&'static str>,
}

pub fn extract_routes(src: &Src) -> Vec<Route> {
    let text = src.text;
    let mut file_prefix = String::new();
    let mut prefix_line = 0u32;
    for re in FILE_PREFIX.iter() {
        if let Some(c) = re.captures(text) {
            let m = c.get(0).unwrap();
            let p = format!("/{}", &c[1]);
            let p = rx(r"/+").replace_all(&p, "/").into_owned();
            file_prefix = p.strip_suffix('/').unwrap_or(&p).to_string();
            prefix_line = src.line_at(m.start());
            break;
        }
    }
    let server_file = SERVER_FILE.is_match(text);
    let routers: HashSet<&str> = ROUTER_DECL.captures_iter(text).filter_map(|c| c.get(1)).map(|m| m.as_str()).collect();
    let server_receiver = |name: &str| SERVER_RECEIVERS.is_match(name) || routers.contains(name) || (server_file && (NAMED_SERVER.is_match(name) || AMBIGUOUS_RECEIVERS.is_match(name)));

    let mut found: Vec<Found> = Vec::new();
    for r in ROUTE_RES.iter() {
        for c in r.re.captures_iter(text) {
            let whole = c.get(0).unwrap();
            let (mut verb, mut path): (Option<String>, String);
            if r.named {
                if word_before(text, whole.start(), "") || !c.name("comma").is_some() || !server_receiver(&c["recv"]) {
                    continue;
                }
                verb = Some(c["verb"].to_string());
                path = c["path"].to_string();
            } else {
                let g = |i: usize| c.get(i).map(|m| m.as_str().to_string());
                if r.swap {
                    verb = g(2);
                    path = g(1).unwrap_or_default();
                } else {
                    verb = g(1);
                    path = g(2).unwrap_or_default();
                }
                if let Some(m) = r.method {
                    verb = Some(m.to_string());
                    path = g(1).unwrap_or_default();
                }
            }
            found.push(Found { verb, path, index: whole.start(), prefix: r.prefix });
        }
    }
    let mut handler_of: Vec<(usize, Option<String>)> = Vec::new();
    for c in ROUTE_CHAIN.captures_iter(text) {
        let whole = c.get(0).unwrap();
        if word_before(text, whole.start(), "") || !server_receiver(&c[1]) {
            continue;
        }
        for v in CHAIN_VERB.captures_iter(&c[3]) {
            let handler = v[2].split(',').map(str::trim).filter(|a| IDENT_PATH.is_match(a)).last().and_then(|a| a.rsplit('.').next()).map(str::to_string);
            handler_of.push((found.len(), handler));
            found.push(Found { verb: Some(v[1].to_string()), path: c[2].to_string(), index: whole.start(), prefix: None });
        }
    }
    let mut order: Vec<usize> = (0..found.len()).collect();
    order.sort_by_key(|&i| found[i].index); // stable: source order, whichever pattern found the route
    let mut seen = HashSet::new();
    let mut routes = Vec::new();
    for i in order {
        let f = &found[i];
        let mut path = f.path.clone();
        let line = src.line_at(f.index);
        if line == prefix_line {
            continue;
        }
        if let Some(p) = f.prefix {
            if !path.starts_with('/') {
                path = format!("{p}{path}");
            }
        }
        if !path.starts_with('/') && !path.starts_with('*') {
            path = format!("/{path}");
        }
        if !file_prefix.is_empty() && !path.starts_with(&format!("{file_prefix}/")) && path != file_prefix {
            let tail = if path == "/" { "" } else { path.as_str() };
            let joined = format!("{file_prefix}{tail}");
            path = if joined.is_empty() { "/".into() } else { joined };
        }
        let v = f.verb.clone().filter(|v| !v.is_empty()).unwrap_or_else(|| "ANY".into()).to_uppercase();
        if !seen.insert(format!("{line}:{v}:{path}")) {
            continue;
        }
        routes.push(Route { method: v, path, line });
    }
    let _ = handler_of; // JavaScript keeps `handlerName` on the route but facts.js never reads it
    routes
}

/// File-system routing (Next.js, Nuxt, SvelteKit, Remix, Astro): the path is the route.
pub fn file_route(path: &str) -> Option<(String, String)> {
    static PAGES: LazyLock<Regex> = LazyLock::new(|| rx(r"(?:^|/)(?:src/)?pages/(.+)\.(?:jsx?|tsx?|vue|astro|svelte|mdx?)$"));
    static APP: LazyLock<Regex> = LazyLock::new(|| rx(r"(?:^|/)(?:src/)?app/(.*?)/?(page|route)\.(?:jsx?|tsx?)$"));
    static KIT: LazyLock<Regex> = LazyLock::new(|| rx(r"(?:^|/)src/routes/(.*?)/?\+(page|server)\.(?:svelte|js|ts)$"));
    static INDEX: LazyLock<Regex> = LazyLock::new(|| rx(r"(^|/)index$"));
    static SPLAT: LazyLock<Regex> = LazyLock::new(|| rx(r"\[\.\.\.(\w+)\]"));
    static PARAM: LazyLock<Regex> = LazyLock::new(|| rx(r"\[(\w+)\]"));
    static GROUP: LazyLock<Regex> = LazyLock::new(|| rx(r"^\(.*\)$"));
    let params = |s: &str| PARAM.replace_all(&SPLAT.replace_all(s, "*"), ":$1").into_owned();
    if let Some(c) = PAGES.captures(path) {
        let rest = INDEX.replace(&c[1], "").into_owned();
        let r = format!("/{}", params(&rest));
        let method = if c[1].starts_with("api/") { "ANY" } else { "PAGE" };
        return Some((method.into(), if r == "/" { "/".into() } else { r.trim_end_matches('/').to_string() }));
    }
    if let Some(c) = APP.captures(path) {
        let joined: Vec<&str> = c[1].split('/').filter(|s| !GROUP.is_match(s)).collect();
        let r = format!("/{}", params(&joined.join("/")));
        let r = r.trim_end_matches('/');
        return Some((if &c[2] == "route" { "ANY" } else { "PAGE" }.into(), if r.is_empty() { "/".into() } else { r.to_string() }));
    }
    if let Some(c) = KIT.captures(path) {
        let r = format!("/{}", PARAM.replace_all(&c[1], ":$1"));
        let r = r.trim_end_matches('/');
        return Some((if &c[2] == "server" { "ANY" } else { "PAGE" }.into(), if r.is_empty() { "/".into() } else { r.to_string() }));
    }
    None
}

// ---------------------------------------------------------------- client calls
pub struct ClientCall {
    pub method: String,
    pub path: String,
    pub line: u32,
    pub partial: bool,
}
struct ClientRe {
    re: Regex,
    url: usize,
    method: usize,
    lookbehind: bool,
    fetch: bool,
}
static CLIENT_RES: LazyLock<Vec<ClientRe>> = LazyLock::new(|| {
    let c = |p: &str, url, method, lookbehind, fetch| ClientRe { re: rx(p), url, method, lookbehind, fetch };
    vec![
        c(r#"\bfetch\(\s*['"`]([^'"`]+?)(?:\$\{|['"`])(?:\s*,\s*\{[^}]*?method\s*:\s*['"](\w+))?"#, 1, 2, false, true),
        c(r#"(?i)\.(get|post|put|patch|delete)\s*(?:<[^()]*?>)?\(\s*['"`]((?:/|https?://)[^'"`]*?)(?:\$\{|['"`])"#, 2, 1, true, false),
        c(r#"(?i)\.(get|post|put|patch|delete)\s*(?:<[^()]*?>)?\(\s*\{[\s\S]{0,400}?\burl\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])"#, 2, 1, true, false),
        c(r#"\brequests\.(get|post|put|patch|delete)\(\s*f?['"](?:https?://[^/'"]+)?(/[^'"{]*)"#, 2, 1, false, false),
        c(r#"\$\.(?:ajax|get|post|getJSON)\(\s*['"]([^'"]+)['"]"#, 1, 0, false, false),
        c(r#"\b(?:useSWR|useQuery|useFetch)\(\s*(?:\[\s*)?['"`]([^'"`]+?)(?:\$\{|['"`])"#, 1, 0, false, false),
        c(r#"(?i)\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*(?://[^\n]*\n\s*)?url\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])"#, 2, 1, false, false),
        c(r#"(?i)\burl\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])\s*,\s*method\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]"#, 1, 2, false, false),
    ]
});
static URL_HOST: LazyLock<Regex> = LazyLock::new(|| rx(r"^https?://[^/]+"));

pub fn client_calls(src: &Src) -> Vec<ClientCall> {
    let text = src.text;
    let mut out = Vec::new();
    for r in CLIENT_RES.iter() {
        for m in r.re.captures_iter(text) {
            let whole = m.get(0).unwrap();
            if r.lookbehind && !text[..whole.start()].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || "_$)]".contains(c)) {
                continue;
            }
            let Some(u) = m.get(r.url).map(|x| x.as_str()) else { continue };
            if !(u.starts_with('/') || u.starts_with("http://") || u.starts_with("https://")) {
                continue;
            }
            let line_start = text[..whole.start()].rfind('\n').map_or(0, |i| i + 1);
            if text[line_start..whole.start()].trim_start().starts_with('@') {
                continue; // a server route definition: @router.get("/x")
            }
            let u = URL_HOST.replace(u, "").into_owned();
            let u = if u.is_empty() { "/".to_string() } else { u };
            let verb = match (r.method, if r.method > 0 { m.get(r.method) } else { None }) {
                (mm, Some(x)) if mm > 0 && !x.as_str().is_empty() => x.as_str().to_string(),
                _ => if r.fetch { String::new() } else { "GET".into() },
            };
            out.push(ClientCall { method: verb.to_uppercase(), path: u.split('?').next().unwrap_or("").to_string(), line: src.line_at(whole.start()), partial: whole.as_str().ends_with("${") });
        }
    }
    out
}

// ---------------------------------------------------------------- UI
static UI_ATTR: LazyLock<Regex> = LazyLock::new(|| rx(r#"\b(?:id|data-testid|data-test|data-cy|aria-label|name|placeholder|title|alt|label|value|android:text|android:contentDescription|Content|Text|Header)\s*=\s*\{?\s*["']([^"'{}<>\n]{1,80})["']"#));
static UI_TEXT: LazyLock<Regex> = LazyLock::new(|| rx(r">\s*([^<>{}\n]*[A-Za-z][^<>{}\n]{0,78}?)\s*<"));
static UI_ANDROID_ID: LazyLock<Regex> = LazyLock::new(|| rx(r#"android:id\s*=\s*"@\+?id/(\w+)""#));
static UI_SELECTOR: LazyLock<Regex> = LazyLock::new(|| rx(r#"(?:getElementById|querySelector(?:All)?|findViewById|\$|jQuery|By\.(?:id|css|cssSelector)|getByTestId|getByRole|getByText|cy\.get)\(\s*(?:R\.id\.)?['"`]?[#.]?([\w-]+(?: [\w-]+)*)"#));
static UI_TEXT_ASSIGN: LazyLock<Regex> = LazyLock::new(|| rx(r#"\.(?:textContent|innerText|text|label|title)\s*=\s*['"`]([^'"`\n]{2,80})['"`]"#));
static UI_HANDLER: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\bon[A-Z]\w*\s*=\s*\{\s*(?:\([^)]*\)\s*=>\s*)?(?:this\.)?([\w$.]+)(?:\(\s*([\w$.]+))?",
        r#"\bon[a-z]+\s*=\s*["']\s*(?:return\s+)?([\w$.]+)\s*\("#,
        r#"(?:@|v-on:)\w+(?:\.\w+)*\s*=\s*["']\s*([\w$.]+)"#,
        r#"\(\w+\)\s*=\s*["']\s*([\w$.]+)\s*\("#,
        r"\bon:\w+\s*=\s*\{\s*([\w$.]+)",
        r#"addEventListener\(\s*['"]\w+['"]\s*,\s*(?:this\.)?([\w$.]+)\s*[,)]"#,
        r#"\.(?:on|click|submit|change)\(\s*(?:['"]\w+['"]\s*,\s*)?([A-Za-z_$][\w$.]*)\s*\)"#,
        r"setOnClickListener\s*\{?\s*(?:\w+\s*->\s*)?([\w$.]+)",
        r#"\b(?:Click|Command)\s*=\s*"(?:\{Binding\s+)?([\w.]+)"#,
    ]
    .iter()
    .map(|p| rx(p))
    .collect()
});
static PLAIN_WORD: LazyLock<Regex> = LazyLock::new(|| rx(r"^\s*[\w.]+\s*$"));
static WS: LazyLock<Regex> = LazyLock::new(|| rx(r"\s+"));

#[derive(Default)]
pub struct Ui {
    pub strings: Vec<(String, u32)>,
    pub handlers: Vec<(String, u32)>,
}

pub fn extract_ui(src: &Src) -> Ui {
    let mut ui = Ui::default();
    let mut seen = HashSet::new();
    let mut add = |ui: &mut Ui, raw: &str, index: usize| {
        let t = WS.replace_all(raw.trim(), " ").into_owned();
        if t.chars().count() < 2 || !t.chars().any(|c| c.is_ascii_alphabetic()) || t.contains([';', '=', '(', ')', '{', '}']) {
            return;
        }
        let line = src.line_at(index);
        if !seen.insert(format!("{}:{line}", t.to_lowercase())) || ui.strings.len() >= 400 {
            return;
        }
        ui.strings.push((t, line));
    };
    for re in [&*UI_ATTR, &*UI_ANDROID_ID, &*UI_SELECTOR, &*UI_TEXT_ASSIGN] {
        for c in re.captures_iter(src.text) {
            let m = c.get(1).unwrap();
            add(&mut ui, m.as_str(), c.get(0).unwrap().start());
        }
    }
    for c in UI_TEXT.captures_iter(src.text) {
        let m = c.get(1).unwrap();
        if !PLAIN_WORD.is_match(m.as_str()) || m.as_str().chars().next().is_some_and(|ch| ch.is_ascii_uppercase()) {
            add(&mut ui, m.as_str(), c.get(0).unwrap().start() + 1);
        }
    }
    for re in UI_HANDLER.iter() {
        for c in re.captures_iter(src.text) {
            let line = src.line_at(c.get(0).unwrap().start());
            for g in [1, 2] {
                if let Some(m) = c.get(g) {
                    let name = m.as_str().rsplit('.').next().unwrap_or("");
                    if !name.is_empty() && !is_keyword(name) && name.chars().count() > 1 {
                        ui.handlers.push((name.to_string(), line));
                    }
                }
            }
        }
    }
    ui
}

// ---------------------------------------------------------------- route registration lines
static ARG_SPLIT: LazyLock<Regex> = LazyLock::new(|| rx(r#"['"`]\s*,"#));
static INLINE_FN: LazyLock<Regex> = LazyLock::new(|| rx(r"=>|\bfunction\b|\blambda\b|\bdef\b|\bfunc\b|\|[^|]*\|\s*\{"));
static ARG_NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*"));
const NOT_HANDLERS: &[&str] = &["req", "res", "next", "ctx", "request", "response", "true", "false", "null", "undefined", "async"];

pub struct Arg {
    pub name: String,
    pub receiver: Option<String>,
}

/// Arguments after the route path on a registration line: identifiers, in order (middleware..., handler).
pub fn registration_args(line: &str) -> (Vec<Arg>, bool) {
    let parts: Vec<&str> = ARG_SPLIT.split(line).collect();
    if parts.len() < 2 {
        return (Vec::new(), false);
    }
    let after = parts[1..].join(",");
    let inline = INLINE_FN.is_match(&after);
    let mut names = Vec::new();
    for m in ARG_NAME.find_iter(&after) {
        if after[..m.start()].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || "_$.'\"`".contains(c)) {
            continue;
        }
        let rest = after[m.end()..].trim_start();
        if !(rest.is_empty() || rest.starts_with(',') || rest.starts_with(')')) {
            continue;
        }
        let segs: Vec<&str> = m.as_str().split('.').collect();
        let name = segs[segs.len() - 1];
        if is_keyword(name) || NOT_HANDLERS.contains(&name) {
            continue;
        }
        names.push(Arg { name: name.to_string(), receiver: if segs.len() > 1 { Some(segs[segs.len() - 2].to_string()) } else { None } });
    }
    (names, inline)
}

fn strip_strings(line: &str) -> String {
    let cs: Vec<char> = line.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < cs.len() {
        let q = cs[i];
        if q == '"' || q == '\'' || q == '`' {
            let mut j = i + 1;
            let mut closed = None;
            while j < cs.len() {
                if cs[j] == '\\' {
                    j += 2;
                    continue;
                }
                if cs[j] == q {
                    closed = Some(j);
                    break;
                }
                j += 1;
            }
            if let Some(c) = closed {
                i = c + 1;
                continue;
            }
        }
        out.push(q);
        i += 1;
    }
    out
}

/// End (0-based line) of an inline handler that starts on `start`: the line that closes the registration call.
pub fn inline_end(lines: &[&str], start: usize) -> usize {
    let mut depth = 0i32;
    let mut i = start;
    while i < lines.len() && i < start + 200 {
        for ch in strip_strings(lines[i]).chars() {
            match ch {
                '(' | '{' | '[' => depth += 1,
                ')' | '}' | ']' => depth -= 1,
                _ => {}
            }
        }
        if depth <= 0 {
            return i;
        }
        i += 1;
    }
    start
}

// ---------------------------------------------------------------- data access, environment, response flags
static SQL_ANY: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)\b(select|insert|update|delete|merge|truncate)\b"));
static SQL_TABLE: LazyLock<Regex> = LazyLock::new(|| rx(r#"(?i)\b(select\b[\s\S]{0,400}?\bfrom|delete\s+from|insert\s+(?:or\s+\w+\s+)?into|update|join|merge\s+into|truncate(?:\s+table)?)\s+[`"\[]?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)?)"#));
static SQL_WRITE: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(delete|insert|update|merge|truncate)"));
struct Orm {
    re: Regex,
    table: usize,
    op: usize,
}
static ORM: LazyLock<Vec<Orm>> = LazyLock::new(|| {
    let o = |p: &str, table, op| Orm { re: rx(p), table, op };
    vec![
        o(r"\bprisma\.(\w+)\.(findMany|findFirst|findUnique|findUniqueOrThrow|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany)\b", 1, 2),
        o(r"\b([A-Z]\w*)\.objects\.(filter|get|all|exclude|values|count|create|update|delete|bulk_create|get_or_create|update_or_create)\b", 1, 2),
        o(r"\bsession\.query\(\s*([A-Z]\w*)", 1, 0),
        o(r#"\b(?:knex|db|trx)\(\s*['"](\w+)['"]\s*\)(?:\.\w+\()?"#, 1, 0),
        o(r#"\b(?:db|database|client)\.collection\(\s*['"](\w+)['"]\s*\)\.(find|findOne|aggregate|count\w*|insert\w*|update\w*|delete\w*|replace\w*)"#, 1, 2),
        o(r"\b([A-Z]\w*)\.(find|findOne|findById|findAll|findByPk|where|create|insertMany|updateOne|updateMany|deleteOne|deleteMany|destroy|save|bulkCreate)\(", 1, 2),
    ]
});
static ORM_SKIP_SUFFIX: LazyLock<Regex> = LazyLock::new(|| rx(r"(Service|Controller|Client|Api|API|Factory|Helper|Utils?|Manager|Handler|Router|Error)$"));
static WRITES: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(insert|update|delete|merge|truncate|create|createMany|upsert|updateMany|deleteMany|bulk_create|get_or_create|update_or_create|insert\w*|update\w*|delete\w*|replace\w*|updateOne|deleteOne|destroy|save|bulkCreate|insertMany)"));

pub struct Access {
    pub table: String,
    pub write: bool,
    pub provenance: &'static str,
    pub via: &'static str,
    pub line: u32,
}

/// `strings`: the text and starting line of every string literal in the body (the syntax tree finds them).
pub fn data_access(body: &str, first_line: u32, strings: &[(String, u32)]) -> Vec<Access> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (s, line) in strings {
        if !SQL_ANY.is_match(s) {
            continue;
        }
        for m in SQL_TABLE.captures_iter(s) {
            let table = m[2].rsplit('.').next().unwrap_or("").to_lowercase();
            if ["set", "where", "values", "select", "dual"].contains(&table.as_str()) {
                continue;
            }
            let write = SQL_WRITE.is_match(&m[1]);
            if !seen.insert(format!("{table}:{write}")) {
                continue;
            }
            out.push(Access { table, write, provenance: "extracted", via: "sql", line: *line });
        }
    }
    for (ri, rule) in ORM.iter().enumerate() {
        for m in rule.re.captures_iter(body) {
            let table = m[rule.table].to_lowercase();
            if ri == 5 && (ORM_SKIP_SUFFIX.is_match(&m[1]) || ["Object", "Array", "JSON", "Math", "Promise", "Date", "Number", "String", "Reflect", "Map", "Set"].contains(&&m[1])) {
                continue;
            }
            let op = if rule.op > 0 { m[rule.op].to_string() } else { "query".into() };
            let write = WRITES.is_match(&op);
            if !seen.insert(format!("{table}:{write}")) {
                continue;
            }
            let literal = ri == 3 || ri == 4;
            let line = first_line + body[..m.get(0).unwrap().start()].matches('\n').count() as u32;
            out.push(Access { table, write, provenance: if literal { "extracted" } else { "heuristic" }, via: "orm", line });
        }
    }
    out
}

static ENV_RE: LazyLock<Regex> = LazyLock::new(|| rx(r#"\b(?:process\.env\.([A-Z][A-Z0-9_]{2,})|process\.env\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]|os\.environ(?:\.get)?\[?\(?\s*['"]([A-Z][A-Z0-9_]{2,})['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]|System\.getenv\(\s*"([A-Z][A-Z0-9_]{2,})"|ENV\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]|getenv\(\s*"([A-Z][A-Z0-9_]{2,})")"#));
static RESPONSE_RE: LazyLock<Regex> = LazyLock::new(|| rx(r"\bres\.(json|send|end|render|redirect|status|sendFile)\(|\breturn\s+(Response|NextResponse|new Response|jsonify|render|redirect|JSONResponse|HttpResponse|JsonResponse|ResponseEntity|Ok|ok\(|c\.JSON|json\.)|\bctx\.body\s*=|\bc\.(JSON|String|HTML)\(|\breply\.(send|code)\(|\bw\.Write(Header)?\(|\bjson\.NewEncoder\(|\brender\s+json:|\bResults\.\w+\("));
static CONSUMES_RE: LazyLock<Regex> = LazyLock::new(|| rx(r"\.json\(\)|\.text\(\)|\.then\(|\bresponse\.(data|status)\b|\bres\.(ok|status)\b|\bdata\."));

pub fn env_reads(body: &str, first_line: u32) -> Vec<(String, u32)> {
    ENV_RE
        .captures_iter(body)
        .map(|c| {
            let key = (1..=7).find_map(|i| c.get(i)).map(|m| m.as_str().to_string()).unwrap_or_default();
            (key, first_line + body[..c.get(0).unwrap().start()].matches('\n').count() as u32)
        })
        .collect()
}
pub fn sends_response(body: &str) -> bool {
    RESPONSE_RE.is_match(body)
}
pub fn consumes_response(body: &str) -> bool {
    CONSUMES_RE.is_match(body)
}

// ---------------------------------------------------------------- whole-file patterns
static MIDDLEWARE: LazyLock<Regex> = LazyLock::new(|| rx(r#"\b(?:app|router|server|api)\.use\(\s*(?:['"`][^'"`]*['"`]\s*,\s*)?([A-Za-z_$][\w$.]*)\s*(?:\(|[,)])"#));
static DOC_PATH: LazyLock<Regex> = LazyLock::new(|| rx(r"(?:[\w.-]+/)*[\w.-]+\.(?:md|mdx|rst|adoc)\b"));
static TABLENAME: LazyLock<Regex> = LazyLock::new(|| rx(r#"(?:__tablename__|db_table)\s*=\s*['"](\w+)['"]"#));

/// `app.use(fn)` / `router.use('/x', fn)`: (middleware name, line).
pub fn middleware(src: &Src) -> Vec<(String, u32)> {
    MIDDLEWARE
        .captures_iter(src.text)
        .filter_map(|c| {
            let name = c[1].rsplit('.').next().unwrap_or("").to_string();
            if ["express", "json", "urlencoded", "static", "cors"].contains(&name.as_str()) {
                return None;
            }
            Some((name, src.line_at(c.get(0).unwrap().start())))
        })
        .collect()
}
/// Comments that point at docs ("See docs/adr/0001-...md"): (path, line).
pub fn doc_mentions(src: &Src) -> Vec<(String, u32)> {
    DOC_PATH
        .find_iter(src.text)
        .filter(|m| !src.text[..m.start()].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || "_/.-".contains(c)))
        .map(|m| (m.as_str().to_string(), src.line_at(m.start())))
        .collect()
}
/// SQLAlchemy `__tablename__` / Django `db_table`: (table, line).
pub fn model_tables(src: &Src) -> Vec<(String, u32)> {
    TABLENAME.captures_iter(src.text).map(|c| (c[1].to_string(), src.line_at(c.get(0).unwrap().start()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_word_classes() {
        assert!(rx(r"^\w+$").is_match("abc_1"));
        assert!(!rx(r"^\w+$").is_match("héllo"));
        assert!(rx(r"\bfoo\b").is_match("a foo b"));
        assert!(!rx(r"\bfoo\b").is_match("afoo"));
    }

    #[test]
    fn express_routes_and_prefix() {
        let s = Src::new("const express = require('express');\nconst r = express.Router();\nr.get('/a', list);\napi.get('/cart');\nrouter.route('/x').get(list).post(auth, create);\n");
        let routes = extract_routes(&s);
        let got: Vec<(String, String, u32)> = routes.iter().map(|r| (r.method.clone(), r.path.clone(), r.line)).collect();
        assert!(got.contains(&("GET".into(), "/a".into(), 3)), "{got:?}");
        assert!(!got.iter().any(|g| g.1 == "/cart"), "client call is not a route: {got:?}");
        assert!(got.contains(&("POST".into(), "/x".into(), 5)), "{got:?}");
    }

    #[test]
    fn registration_arguments() {
        let (names, inline) = registration_args("router.post('/login', rateLimit, validate, auth.login);");
        assert!(!inline);
        let n: Vec<&str> = names.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(n, vec!["rateLimit", "validate", "login"]);
        assert!(registration_args("app.get('/x', (req, res) => {").1);
    }

    #[test]
    fn file_routes() {
        assert_eq!(file_route("app/users/[id]/page.tsx"), Some(("PAGE".into(), "/users/:id".into())));
        assert_eq!(file_route("pages/api/hello.ts"), Some(("ANY".into(), "/api/hello".into())));
        assert_eq!(file_route("src/util.ts"), None);
    }

    #[test]
    fn data_access_sql_and_orm() {
        let a = data_access("prisma.user.findMany();", 10, &[("SELECT * FROM orders WHERE id = 1".into(), 11)]);
        assert!(a.iter().any(|x| x.table == "orders" && !x.write && x.via == "sql" && x.line == 11));
        assert!(a.iter().any(|x| x.table == "user" && x.provenance == "heuristic" && x.line == 10));
    }
}
