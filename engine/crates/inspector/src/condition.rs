//! Everything that is turned into JavaScript or a regular expression and sent to the target. Nothing user supplied is
//! ever interpolated without passing the checks in this file.

const MAX_NAME_LEN: usize = 64;
const MAX_FILE_LEN: usize = 300;

const RESERVED: &[&str] = &[
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export",
    "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null", "return", "super",
    "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static", "await",
    "implements", "interface", "package", "private", "protected", "public",
];

/// Substrings (compared lower-case, without separators) that mark a name as secret or personal. Deliberately broad.
/// Such a variable is still observed, but only by TYPE (`{t, redacted: true}`: no length, no keys, no value), so the debugger
/// can see "it was a string, now it is undefined" without ever seeing content. Mirrors `isSensitiveKey` in src/trace/redact.js.
const SENSITIVE: &[&str] = &[
    "password", "passwd", "pwd", "passphrase", "secret", "token", "key", "auth", "cookie", "session", "credential", "email",
    "ssn", "card", "cvv", "iban", "passport", "phone", "mobile", "bearer", "jwt", "signature", "otp", "dob", "birth", "address",
];

/// A plain ASCII JavaScript identifier that cannot break out of the generated source and is not a reserved word.
pub fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false };
    (first.is_ascii_alphabetic() || first == '_' || first == '$')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        && name.len() <= MAX_NAME_LEN
        && !RESERVED.contains(&name)
        && !name.starts_with("__eib")
}

pub fn is_sensitive_name(name: &str) -> bool {
    let squashed: String = name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
    SENSITIVE.iter().any(|s| squashed.contains(s))
}

/// Normalises a project-relative path suffix. Returns `None` for anything that is not a plausible path.
pub fn clean_file(file: &str) -> Option<String> {
    let f = file.trim().replace('\\', "/");
    let f = f.trim_start_matches("./").trim_start_matches('/');
    if f.is_empty() || f.len() > MAX_FILE_LEN || f.chars().any(char::is_control) || f.split('/').any(|p| p == "..") {
        return None;
    }
    Some(f.to_string())
}

/// The `urlRegex` for `setBreakpointByUrl`: the path as a whole-segment suffix of the script URL, every character literal.
pub fn url_regex(file: &str) -> String {
    let mut out = String::from("(?:^|/)");
    for c in file.chars() {
        match c {
            '\\' | '^' | '$' | '.' | '|' | '?' | '*' | '+' | '(' | ')' | '[' | ']' | '{' | '}' | '/' | '-' => {
                out.push('\\');
                out.push(c);
            }
            // File URLs percent-encode spaces.
            ' ' => out.push_str("(?: |%20)"),
            c => out.push(c),
        }
    }
    out.push('$');
    out
}

/// The breakpoint condition for point `index`. It describes each captured local, reports it with `console.context('eib')`
/// (which reaches the inspector but not the application's stdout) and evaluates to `false` so the target never pauses.
/// Every statement is wrapped in try/catch: a thrown condition would pause the target. `names` and `type_only` must satisfy
/// [`is_identifier`]. Names in `type_only` are described by `__eib_t`, which can only ever return a type name and `redacted`.
pub fn build_condition(index: usize, names: &[String], type_only: &[String], values: bool) -> String {
    debug_assert!(names.iter().chain(type_only).all(|n| is_identifier(n)));
    let mut captures = String::new();
    for n in names {
        // The name appears twice: as a JSON string key and as the identifier. Both are identifier-safe by construction.
        captures.push_str(&format!("try{{__eib_c['{n}']=__eib_d({n},0)}}catch(e){{}}"));
    }
    for n in type_only {
        captures.push_str(&format!("try{{__eib_c['{n}']=__eib_t({n})}}catch(e){{}}"));
    }
    format!(
        "(function(){{try{{var __eib_v={values};\
var __eib_d=function(v,dp){{try{{\
if(v===null)return{{t:'null'}};\
var t=typeof v;\
if(t==='string'){{var r={{t:t,n:v.length}};\
if(__eib_v&&dp===0&&v.length<=60&&!/@|\\d{{6,}}/.test(v)&&!(v.length>=20&&v.indexOf(' ')<0))r.v=v;return r}}\
if(t==='number'||t==='boolean'){{var r={{t:t}};if(__eib_v&&dp===0)r.v=v;return r}}\
if(t==='function')return{{t:t}};\
if(t!=='object')return{{t:t}};\
if(Array.isArray(v)){{var r={{t:'array',n:v.length}};\
if(v.length&&dp<2){{var d0=Object.getOwnPropertyDescriptor(v,'0');if(d0&&'value' in d0)r.of=__eib_d(d0.value,dp+1).t}}return r}}\
var ks=Object.keys(v);var r={{t:'object',n:ks.length,keys:ks.slice(0,12)}};\
var p=Object.getPrototypeOf(v);var cd=p&&Object.getOwnPropertyDescriptor(p,'constructor');\
if(cd&&typeof cd.value==='function'&&cd.value!==Object&&typeof cd.value.name==='string')r.class=cd.value.name.slice(0,60);\
return r}}catch(e){{return{{t:'unknown'}}}}}};\
var __eib_t=function(v){{try{{if(v===null)return{{t:'null',redacted:true}};var t=typeof v;\
if(t==='object')return{{t:Array.isArray(v)?'array':'object',redacted:true}};return{{t:t,redacted:true}}}}catch(e){{return{{t:'unknown',redacted:true}}}}}};\
var __eib_c={{}};{captures}\
var __eib_f;try{{var sl=String(new Error().stack).split('\\n');for(var q=1;q<sl.length&&q<8;q++){{var m=/^\\s*at (?:async )?(?:new )?([^\\s(]+) \\(/.exec(sl[q]);if(m&&m[1]!=='eval'){{__eib_f=m[1].slice(0,80);break}}}}}}catch(e){{}}\
var __eib_k=typeof console.context==='function'?console.context('eib'):console;\
__eib_k.debug('__eib_hit',JSON.stringify({{p:{index},fn:__eib_f,c:__eib_c}}))}}catch(e){{}}return false}})()",
        values = if values { "true" } else { "false" },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_are_strict() {
        for ok in ["a", "_x", "$el", "order2", "userId"] {
            assert!(is_identifier(ok), "{ok}");
        }
        for bad in ["", "1a", "a b", "a;b", "a-b", "a.b", "a'];alert(1);//", "x\ny", "ünï", "typeof", "this", "__eib_c", &"a".repeat(65)] {
            assert!(!is_identifier(bad), "{bad:?}");
        }
    }

    #[test]
    fn sensitive_names_are_recognised() {
        for s in ["password", "userPassword", "api_key", "apiKey", "accessToken", "authHeader", "Cookie", "sessionId", "email", "user_email", "ssn", "cardNumber", "secret"] {
            assert!(is_sensitive_name(s), "{s}");
        }
        for ok in ["order", "total", "items", "count", "user"] {
            assert!(!is_sensitive_name(ok), "{ok}");
        }
    }

    #[test]
    fn url_regex_escapes_everything_literal() {
        assert_eq!(url_regex("src/a.js"), "(?:^|/)src\\/a\\.js$");
        let r = url_regex("a.*(b)|c[d]{2}+?^$\\-");
        assert!(r.starts_with("(?:^|/)a\\.\\*\\(b\\)\\|c\\[d\\]\\{2\\}\\+\\?\\^\\$\\\\\\-"));
        assert!(url_regex("my file.js").contains("(?: |%20)"));
        assert!(url_regex("a/b").contains("a\\/b"));
    }

    #[test]
    fn file_paths_are_cleaned_and_validated() {
        assert_eq!(clean_file("./src\\a.js").as_deref(), Some("src/a.js"));
        assert_eq!(clean_file("/abs/a.js").as_deref(), Some("abs/a.js"));
        assert!(clean_file("").is_none());
        assert!(clean_file("../a.js").is_none());
        assert!(clean_file("a\0b.js").is_none());
        assert!(clean_file(&"a".repeat(400)).is_none());
    }

    #[test]
    fn condition_never_pauses_and_has_no_values_by_default() {
        let c = build_condition(3, &["order".into(), "total".into()], &[], false);
        assert!(c.contains("var __eib_v=false"));
        assert!(c.contains("__eib_c['order']=__eib_d(order,0)"));
        assert!(c.contains("p:3"));
        assert!(c.ends_with("return false})()"));
        assert!(build_condition(0, &[], &[], true).contains("var __eib_v=true"));
    }

    #[test]
    fn sensitive_names_are_described_by_type_only() {
        let c = build_condition(0, &["order".into()], &["email".into()], true);
        assert!(c.contains("__eib_c['email']=__eib_t(email)"));
        assert!(!c.contains("__eib_d(email"), "a sensitive name never goes through the shape describer");
        // __eib_t returns only a type name and the redacted flag.
        let t = c.split("var __eib_t=").nth(1).unwrap().split("var __eib_c").next().unwrap();
        assert!(!t.contains("length") && !t.contains("keys") && !t.contains("return v") && !t.contains("v:"), "{t}");
    }

    #[test]
    fn hostile_input_cannot_reach_the_condition_source() {
        // Names are validated before use; this documents the contract and checks that the only user text is the validated name.
        let hostile = ["x'];process.exit(1);//", "a\"b", "a`b", "a${1}", "a);alert(1"];
        assert!(hostile.iter().all(|n| !is_identifier(n)));
        let hostile_file = "a.js$)|(?:x";
        let r = url_regex(hostile_file);
        assert!(r.contains("\\$\\)\\|\\(") && r.ends_with('$'));
    }
}
