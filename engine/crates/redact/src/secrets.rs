//! `redactSecrets`, `isSecretName` and the personal-data scrubbers of `src/redact.js` / `src/trace/redact.js`.
//! Every pattern below is the reference pattern, character for character; the order of the passes is the reference order.
//! Texts are UTF-16 (`Vec<u16>`) so lengths and slices mean what they mean in JavaScript.
use crate::fast;
use crate::rx::{cap, contains, replace_with, trim, u, Regex};
use std::collections::HashSet;
use std::sync::OnceLock;

const R: &str = "[REDACTED]";

struct Pats {
    pem: Regex,
    dsn: Regex,
    jwt: Regex,
    auth_header: Regex,
    cookie_header: Regex,
    cookie_kv: Regex,
    cred_header: Regex,
    azure: Regex,
    url_signature: Regex,
    prefixed: Vec<Regex>,
    base64_line: Regex,
    bare_kv: Regex,
    // callback helpers
    non_cr_lf: Regex,
    cookie_redacted_kv: Regex,
    cookie_unredacted: Regex,
    cookie_pair: Regex,
    template2: Regex,
    cred_tpl: Regex,
    cred_auth_redacted: Regex,
    secret_tpl: Regex,
    secret_url: Regex,
    secret_ref: Regex,
    secret_placeholder: Regex,
    bare_ident: Regex,
    env_name: Regex,
    config_word: Regex,
    trailing_punct: Regex,
    digit: Regex,
    // declared names
    declared_quoted: Regex,
    declared_bare: Regex,
    declared_number: Regex,
    // personal data
    card: Regex,
    phone: Regex,
    // trace/redact.js
    personal_key: Regex,
    sensitive_key: Regex,
}

fn pats() -> &'static Pats {
    static P: OnceLock<Pats> = OnceLock::new();
    P.get_or_init(|| Pats {
        pem: Regex::new(r"-----BEGIN ((?:[A-Z0-9]{1,20} ){0,4})PRIVATE KEY( BLOCK)?-----([\s\S]*?)(-----END \1PRIVATE KEY\2-----|$)", "").needing(&["-----BEGIN"]),
        dsn: Regex::new(r#"\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:@/'"`<>]{0,128}):([^\s/'"`<>]{1,256})@(?=[^\s@/'"`<>])"#, "i").needing(&["://"]),
        jwt: Regex::new(r"(?:\b|(?<=\\[nrt]))eyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,2000}", "").needing(&["eyJ"]),
        auth_header: Regex::new(r"(?:\b|(?<=\\[nrt]))(Bearer|Basic|Token)([ \t]{1,4})([A-Za-z0-9\-._~+/]{16,2000}=*)", "").needing(&["Bearer", "Basic", "Token"]),
        cookie_header: Regex::new(r"(?:\b|(?<=\\[nrt]))((?:Set-)?Cookie)([ \t]{0,4}:[ \t]{0,4})([^\r\n]{1,4000})", "i").needing(&["cookie"]),
        cookie_kv: Regex::new(r#"((?:\b|(?<=\\[nrt]))(?:set-)?cookie["']?\]?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{3,4000})\2"#, "i").needing(&["cookie"]),
        cred_header: Regex::new(r"(?:\b|(?<=\\[nrt]))(Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|X-Access-Token|X-Csrf-Token|X-Xsrf-Token)([ \t]{0,4}:[ \t]{0,4})([^\r\n]{3,1000})", "i").needing(&["authorization", "x-api-key", "x-auth-token", "x-access-token", "x-csrf-token", "x-xsrf-token"]),
        azure: Regex::new(r"(?:\b|(?<=\\[nrt]))(AccountKey|SharedAccessKey|AccessKey)=([A-Za-z0-9+/]{20,200}={0,2})", "").needing(&["Key="]),
        url_signature: Regex::new(r"([?&](?:sig|signature|X-Amz-Signature|token|access_token|api_key|apikey|key)=)([A-Za-z0-9%+/=._-]{16,1000})", "i").needing(&["sig=", "signature=", "token=", "key="]),
        prefixed: [
            (r"(?:\b|(?<=\\[nrt]))sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,300}", &["sk-"][..]),
            (r"(?:\b|(?<=\\[nrt]))(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,200}", &["sk_live_", "sk_test_", "rk_live_", "rk_test_"]),
            (r"(?:\b|(?<=\\[nrt]))(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b", &["AKIA", "ASIA", "AGPA", "AIDA", "AROA", "ANPA"]),
            (r"(?:\b|(?<=\\[nrt]))gh[pousr]_[A-Za-z0-9]{30,255}\b", &["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]),
            (r"(?:\b|(?<=\\[nrt]))github_pat_[A-Za-z0-9_]{40,255}\b", &["github_pat_"]),
            (r"(?:\b|(?<=\\[nrt]))glpat-[A-Za-z0-9_-]{20,100}", &["glpat-"]),
            (r"(?:\b|(?<=\\[nrt]))xox[abposr]-[A-Za-z0-9-]{10,300}", &["xox"]),
            (r"(?:\b|(?<=\\[nrt]))AIza[0-9A-Za-z_-]{35}\b", &["AIza"]),
            (r"(?:\b|(?<=\\[nrt]))AQ\.[0-9A-Za-z_-]{30,}", &["AQ."]),
            (r"(?:\b|(?<=\\[nrt]))npm_[A-Za-z0-9]{36}\b", &["npm_"]),
            (r"(?:\b|(?<=\\[nrt]))pypi-[A-Za-z0-9_-]{50,300}", &["pypi-"]),
            (r"(?:\b|(?<=\\[nrt]))hf_[A-Za-z0-9]{30,100}\b", &["hf_"]),
            (r"(?:\b|(?<=\\[nrt]))https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{8,}", &["hooks.slack.com"]),
            (r"(?:\b|(?<=\\[nrt]))SG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,100}", &["SG."]),
        ]
        .iter()
        .map(|(p, n)| Regex::new(p, "").needing(n))
        .collect(),
        base64_line: Regex::new(r"^([+\- ]?[ \t]{0,40})([A-Za-z0-9+/]{60,4000}={0,2})[ \t]*$", "m"),
        bare_kv: Regex::new(r#"^([ \t]{0,40}(?:export[ \t]+)?)([A-Za-z_][\w.-]{0,80})([ \t]{0,10}[:=][ \t]{0,10})([^\s'"`#]{4,500})[ \t]*$"#, "m"),
        non_cr_lf: Regex::new(r"[^\r\n]+", ""),
        cookie_redacted_kv: Regex::new(r"=\[REDACTED\]", ""),
        cookie_unredacted: Regex::new(r"=[^\s;=]{1,}", ""),
        cookie_pair: Regex::new(r"(^|;\s*)([^=;\s]{1,100})=([^;]*)", ""),
        template2: Regex::new(r"\$\{|\{\{", ""),
        cred_tpl: Regex::new(r"\$\{|\{\{|<%|^[A-Za-z_$][\w.$]*\(.*\)[;,]?$", ""),
        cred_auth_redacted: Regex::new(r"^(Bearer|Basic|Token)\s+\[REDACTED\]$", ""),
        secret_tpl: Regex::new(r"\$\{|\{\{|<%|%\(", ""),
        secret_url: Regex::new(r"^[a-z][a-z0-9+.-]*://", "i"),
        secret_ref: Regex::new(r"^(?:process\.env|os\.environ|env\(|getenv|config\.|settings\.|self\.|this\.)", ""),
        secret_placeholder: Regex::new(r"^(?:x{3,}|\*{3,}|changeme|change_me|your[-_].*|<.*>|\.\.\.|placeholder|example|redacted|none|null|undefined|true|false)$", "i"),
        bare_ident: Regex::new(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(.*\))?[;,]?$", ""),
        env_name: Regex::new(r"^[A-Z][A-Z0-9_]*$", ""),
        config_word: Regex::new(r"^[A-Za-z][A-Za-z0-9_-]*$", ""),
        trailing_punct: Regex::new(r"[;,]$", ""),
        digit: Regex::new(r"\d", ""),
        declared_quoted: Regex::new(r#"([A-Za-z_$][\w$.-]{0,80})("?'?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{1,500}?)\3"#, ""),
        declared_bare: Regex::new(r#"^([ \t]{0,40}(?:export[ \t]+)?)([A-Za-z_][\w.-]{0,80})([ \t]{0,10}[:=][ \t]{0,10})([^\r\n#"'`]{1,500}?)[ \t]*$"#, "m"),
        declared_number: Regex::new(r#"(["'])([A-Za-z_$][\w$.-]{0,80})\1([ \t]{0,10}:[ \t]{0,10})(-?\d[\d.]{0,40})\b"#, ""),
        card: Regex::new(r"\b\d(?:[ -]?\d){12,18}\b", ""),
        phone: Regex::new(r"\+?\d[\d\s().-]{8,}\d", ""),
        personal_key: Regex::new(r"^(e-?mail|phone|mobile|ssn|dob|birth\w*|address|first_?name|last_?name|full_?name|card\w*|cvv|iban|passport)$", "i"),
        sensitive_key: Regex::new(r"pass(word|wd)?|secret|token|authorization|cookie|session|credential|bearer|jwt", "i"),
    })
}

/// A scanner in the shape of a pattern: finds the first match at or after a position.
struct Scan(fn(&[u16], usize) -> Option<Vec<usize>>);

impl Scan {
    fn replace_all(&self, s: &[u16], f: impl FnMut(&[usize], &mut Vec<u16>)) -> Option<Vec<u16>> {
        replace_with(|from| (self.0)(s, from), s, f)
    }
}

const SECRET_WORDS: [&str; 10] = ["password", "passwd", "pwd", "passphrase", "secret", "token", "apikey", "credential", "credentials", "dsn"];
const SECRET_PAIRS: [(&str, &str); 10] = [
    ("api", "key"),
    ("access", "key"),
    ("private", "key"),
    ("secret", "key"),
    ("signing", "key"),
    ("encryption", "key"),
    ("client", "secret"),
    ("auth", "key"),
    ("master", "key"),
    ("account", "key"),
];
const ABOUT_WORDS: [&str; 40] = [
    "header", "headers", "field", "fields", "label", "labels", "name", "names", "type", "types", "url", "uri", "path", "endpoint", "param", "params", "input", "selector", "placeholder", "hint", "prompt", "prefix", "pattern", "regex", "length", "min", "max", "env", "var",
    "column", "id", "policy", "rules", "message", "error", "expiry", "expires", "ttl", "route", "cookie",
];
const TYPE_WORDS: [&str; 16] = ["string", "number", "boolean", "object", "any", "unknown", "undefined", "required", "optional", "password", "secret", "token", "true", "false", "null", "none"];

/// Developer-declared sensitive names, already squashed (see `squash`).
pub type Custom = HashSet<String>;

/// `squash` of `src/redact.js`: lower case, only `a-z0-9` kept.
pub fn squash(name: &str) -> String {
    name.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect()
}

/// Normalises declared names the way `registerSensitiveNames` does (names shorter than two characters are ignored).
pub fn custom_set<'a>(names: impl IntoIterator<Item = &'a str>) -> Custom {
    names.into_iter().map(squash).filter(|s| s.chars().count() >= 2).collect()
}

/// `isSecretName`: word based, so `tokenizer` or `tokens` do not count.
pub fn is_secret_name(name: &str, custom: &Custom) -> bool {
    if !custom.is_empty() && custom.contains(&squash(name)) {
        return true;
    }
    // .replace(/([a-z0-9])([A-Z])/g, '$1_$2'): non-overlapping, left to right.
    let chars: Vec<char> = name.chars().collect();
    let mut spaced = String::with_capacity(name.len() + 4);
    let mut i = 0;
    while i < chars.len() {
        if i + 1 < chars.len() && (chars[i].is_ascii_lowercase() || chars[i].is_ascii_digit()) && chars[i + 1].is_ascii_uppercase() {
            spaced.push(chars[i]);
            spaced.push('_');
            spaced.push(chars[i + 1]);
            i += 2;
        } else {
            spaced.push(chars[i]);
            i += 1;
        }
    }
    let lower = spaced.to_lowercase();
    let words: Vec<&str> = lower.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|w| !w.is_empty()).collect();
    if words.iter().any(|w| ABOUT_WORDS.contains(w)) {
        return false;
    }
    if words.iter().any(|w| SECRET_WORDS.contains(w)) {
        return true;
    }
    SECRET_PAIRS.iter().any(|(a, b)| words.iter().enumerate().any(|(i, w)| w == a && words.get(i + 1) == Some(b)))
}

/// `isSensitiveKey` of `src/trace/redact.js`.
pub fn is_sensitive_key(name: &str, custom: &Custom) -> bool {
    if is_secret_name(name, custom) {
        return true;
    }
    let p = pats();
    let k = u(name);
    p.personal_key.is_match(&k) || p.sensitive_key.is_match(&k)
}

fn secret_value(v: &[u16]) -> bool {
    let p = pats();
    if contains(v, &u(R)) || p.secret_tpl.is_match(v) || p.secret_url.is_match(v) {
        return false;
    }
    !(p.secret_ref.is_match(v) || p.secret_placeholder.is_match(v))
}

fn lower_ascii(v: &[u16]) -> String {
    String::from_utf16_lossy(v).to_lowercase()
}

fn config_literal(v: &[u16], key: &[u16]) -> bool {
    let p = pats();
    if p.trailing_punct.is_match(v) || !p.config_word.is_match(v) || p.env_name.is_match(v) {
        return false;
    }
    !TYPE_WORDS.contains(&lower_ascii(v).as_str()) && squash(&String::from_utf16_lossy(v)) != squash(&String::from_utf16_lossy(key))
}

fn bare_secret_value(v: &[u16]) -> bool {
    let p = pats();
    if !secret_value(v) {
        return false;
    }
    if p.bare_ident.is_match(v) && !p.digit.is_match(v) {
        return false;
    }
    !p.env_name.is_match(v)
}

fn push(o: &mut Vec<u16>, parts: &[&[u16]]) {
    for p in parts {
        o.extend_from_slice(p);
    }
}

/// The redacted text and how many secrets were removed.
pub fn redact_secrets(text: &[u16], custom: &Custom) -> (Vec<u16>, usize) {
    let p = pats();
    let r = u(R);
    let mut count = 0usize;
    let mut out: Vec<u16> = text.to_vec();
    macro_rules! pass {
        ($re:expr, |$c:ident, $s:ident, $o:ident| $body:block) => {{
            let src = std::mem::take(&mut out);
            out = match $re.replace_all(&src, |$c: &[usize], $o: &mut Vec<u16>| {
                let $s: &[u16] = &src;
                $body
            }) {
                Some(v) => v,
                None => src,
            };
        }};
    }
    let g = |s: &[u16], c: &[usize], i: usize| -> Vec<u16> { cap(s, c, i).map(<[u16]>::to_vec).unwrap_or_default() };

    pass!(p.pem, |c, s, o| {
        count += 1;
        let (kind, block, body, end) = (g(s, c, 1), g(s, c, 2), g(s, c, 3), g(s, c, 4));
        let body = p.non_cr_lf.replace_all(&body, |_, oo| oo.extend_from_slice(&r)).unwrap_or(body);
        push(o, &[&u("-----BEGIN "), &kind, &u("PRIVATE KEY"), &block, &u("-----"), &body, &end]);
    });
    pass!(p.dsn, |c, s, o| {
        let pass = g(s, c, 3);
        if pass == r {
            o.extend_from_slice(&s[c[0]..c[1]]);
        } else {
            count += 1;
            push(o, &[&g(s, c, 1), &g(s, c, 2), &u(":"), &r, &u("@")]);
        }
    });
    pass!(p.jwt, |_c, _s, o| {
        count += 1;
        o.extend_from_slice(&r);
    });
    pass!(p.cookie_header, |c, s, o| {
        let (name, sep, value) = (g(s, c, 1), g(s, c, 2), g(s, c, 3));
        let stripped = p.cookie_redacted_kv.replace_all(&value, |_, _| {}).unwrap_or_else(|| value.clone());
        if contains(&value, &r) && !p.cookie_unredacted.is_match(&stripped) {
            o.extend_from_slice(&s[c[0]..c[1]]);
        } else {
            count += 1;
            let rewritten = p
                .cookie_pair
                .replace_all(&value, |cc, oo| {
                    let (lead, k, v) = (g(&value, cc, 1), g(&value, cc, 2), g(&value, cc, 3));
                    if v == r {
                        oo.extend_from_slice(&value[cc[0]..cc[1]]);
                    } else {
                        push(oo, &[&lead, &k, &u("="), &r]);
                    }
                })
                .unwrap_or_else(|| value.clone());
            push(o, &[&name, &sep, &rewritten]);
        }
    });
    pass!(p.cookie_kv, |c, s, o| {
        let value = g(s, c, 3);
        if value == r || p.template2.is_match(&value) {
            o.extend_from_slice(&s[c[0]..c[1]]);
        } else {
            count += 1;
            let q = g(s, c, 2);
            push(o, &[&g(s, c, 1), &q, &r, &q]);
        }
    });
    pass!(p.cred_header, |c, s, o| {
        let value = g(s, c, 3);
        let t = trim(&value);
        if t == r.as_slice() || p.cred_auth_redacted.is_match(t) || p.cred_tpl.is_match(t) {
            o.extend_from_slice(&s[c[0]..c[1]]);
        } else {
            count += 1;
            push(o, &[&g(s, c, 1), &g(s, c, 2), &r]);
        }
    });
    pass!(p.auth_header, |c, s, o| {
        count += 1;
        push(o, &[&g(s, c, 1), &g(s, c, 2), &r]);
    });
    pass!(p.azure, |c, s, o| {
        count += 1;
        push(o, &[&g(s, c, 1), &u("="), &r]);
    });
    pass!(p.url_signature, |c, s, o| {
        count += 1;
        push(o, &[&g(s, c, 1), &r]);
    });
    for re in &p.prefixed {
        pass!(re, |_c, _s, o| {
            count += 1;
            o.extend_from_slice(&r);
        });
    }
    pass!(Scan(fast::quoted_kv), |c, s, o| {
        let (key, value) = (g(s, c, 1), g(s, c, 4));
        if is_secret_name(&String::from_utf16_lossy(&key), custom) && secret_value(&value) {
            count += 1;
            let q = g(s, c, 3);
            push(o, &[&key, &g(s, c, 2), &q, &r, &q]);
        } else {
            o.extend_from_slice(&s[c[0]..c[1]]);
        }
    });
    pass!(Scan(fast::inline_kv), |c, s, o| {
        let (key, value) = (g(s, c, 1), g(s, c, 3));
        if is_secret_name(&String::from_utf16_lossy(&key), custom) && bare_secret_value(&value) {
            count += 1;
            push(o, &[&key, &g(s, c, 2), &r]);
        } else {
            o.extend_from_slice(&s[c[0]..c[1]]);
        }
    });
    pass!(p.bare_kv, |c, s, o| {
        let (key, value) = (g(s, c, 2), g(s, c, 4));
        if is_secret_name(&String::from_utf16_lossy(&key), custom) && (bare_secret_value(&value) || (secret_value(&value) && config_literal(&value, &key))) {
            count += 1;
            push(o, &[&g(s, c, 1), &key, &g(s, c, 3), &r]);
        } else {
            o.extend_from_slice(&s[c[0]..c[1]]);
        }
    });
    // SPACED_KV: a match whose key is not secret does not consume its value; scanning resumes right after the key.
    {
        let s = std::mem::take(&mut out);
        let mut next = Vec::with_capacity(s.len());
        let (mut last, mut from) = (0, 0);
        while let Some(c) = fast::spaced_kv(&s, from) {
            let (key, value) = (g(&s, &c, 1), g(&s, &c, 3));
            if is_secret_name(&String::from_utf16_lossy(&key), custom) && bare_secret_value(&value) {
                count += 1;
                next.extend_from_slice(&s[last..c[0]]);
                push(&mut next, &[&key, &g(&s, &c, 2), &r]);
                last = c[1];
                from = c[1];
            } else {
                from = c[3];
            }
        }
        next.extend_from_slice(&s[last..]);
        out = next;
    }
    if !custom.is_empty() {
        let declared = |k: &[u16]| custom.contains(&squash(&String::from_utf16_lossy(k)));
        pass!(p.declared_quoted, |c, s, o| {
            let (key, value) = (g(s, c, 1), g(s, c, 4));
            if declared(&key) && value != r {
                count += 1;
                let q = g(s, c, 3);
                push(o, &[&key, &g(s, c, 2), &q, &r, &q]);
            } else {
                o.extend_from_slice(&s[c[0]..c[1]]);
            }
        });
        pass!(p.declared_bare, |c, s, o| {
            let (key, value) = (g(s, c, 2), g(s, c, 4));
            if declared(&key) && value != r {
                count += 1;
                push(o, &[&g(s, c, 1), &key, &g(s, c, 3), &r]);
            } else {
                o.extend_from_slice(&s[c[0]..c[1]]);
            }
        });
        pass!(p.declared_number, |c, s, o| {
            let key = g(s, c, 2);
            if declared(&key) {
                count += 1;
                let q = g(s, c, 1);
                push(o, &[&q, &key, &q, &g(s, c, 3), &u("\""), &r, &u("\"")]);
            } else {
                o.extend_from_slice(&s[c[0]..c[1]]);
            }
        });
    }
    pass!(p.base64_line, |c, s, o| {
        count += 1;
        push(o, &[&g(s, c, 1), &r]);
    });
    (out, count)
}

/// `[A-Za-z0-9._%+-]`
fn local_char(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x2E | 0x5F | 0x25 | 0x2B | 0x2D)
}

/// `[A-Za-z0-9-]`
fn label_char(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x2D)
}

/// The end of `[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+` starting at `i`, if it matches there.
fn domain_end(s: &[u16], mut i: usize) -> Option<usize> {
    let run = |mut j: usize| {
        let a = j;
        while j < s.len() && label_char(s[j]) {
            j += 1;
        }
        (j > a).then_some(j)
    };
    i = run(i)?;
    let mut groups = 0;
    while i < s.len() && s[i] == 0x2E {
        match run(i + 1) {
            Some(j) => {
                i = j;
                groups += 1;
            }
            None => break,
        }
    }
    (groups > 0).then_some(i)
}

/// `scrubPII`: emails, then long digit runs (cards, accounts), then phone-like runs.
pub fn scrub_pii(text: &[u16]) -> Vec<u16> {
    let p = pats();
    // /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, scanned instead of matched: a run of local-part characters
    // is quadratic for a backtracking matcher, and this runs over arbitrary text. The parity tests pin it to the regular expression.
    let mut out: Vec<u16> = Vec::with_capacity(text.len());
    let mut i = 0;
    let mut copied = 0;
    let mut changed = false;
    while i < text.len() {
        if text[i] == 0x40 {
            // `@` at i: the local part is the run of local characters ending here (not yet copied).
            let mut a = i;
            while a > copied && local_char(text[a - 1]) {
                a -= 1;
            }
            if a < i {
                if let Some(end) = domain_end(text, i + 1) {
                    out.extend_from_slice(&text[copied..a]);
                    out.extend_from_slice(&u("[email]"));
                    copied = end;
                    i = end;
                    changed = true;
                    continue;
                }
            }
        }
        i += 1;
    }
    let mut cur = if changed {
        out.extend_from_slice(&text[copied..]);
        out
    } else {
        text.to_vec()
    };
    for re in [&p.card, &p.phone] {
        if let Some(v) = re.replace_all(&cur, |_, o| o.extend_from_slice(&u("[number]"))) {
            cur = v;
        }
    }
    cur
}

/// `scrub`: secrets first, then personal data.
pub fn scrub(text: &[u16], custom: &Custom) -> Vec<u16> {
    scrub_pii(&redact_secrets(text, custom).0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn red(s: &str) -> (String, usize) {
        let (o, n) = redact_secrets(&u(s), &Custom::new());
        (String::from_utf16_lossy(&o), n)
    }

    #[test]
    fn known_shapes() {
        assert_eq!(red("key=sk-ant-abcdefghijklmnopqrstuvwxyz0123").0, "key=[REDACTED]");
        assert_eq!(red("postgres://admin:hunter22@db:5432/x"), ("postgres://admin:[REDACTED]@db:5432/x".into(), 1));
        assert_eq!(red("password = \"hunter2hunter2\"").0, "password = \"[REDACTED]\"");
        assert_eq!(red("let tokenizer = 1;"), ("let tokenizer = 1;".into(), 0));
        assert_eq!(red("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----").0, "-----BEGIN RSA PRIVATE KEY-----\n[REDACTED]\n-----END RSA PRIVATE KEY-----");
    }

    #[test]
    fn idempotent() {
        let (once, _) = red("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345\ncookie: sid=abc123; theme=dark");
        let (twice, n) = red(&once);
        assert_eq!(once, twice);
        assert_eq!(n, 0);
    }

    #[test]
    fn secret_names() {
        let c = Custom::new();
        for n in ["password", "apiKey", "API_KEY", "client_secret", "dbPassword", "AUTH_TOKEN"] {
            assert!(is_secret_name(n, &c), "{n}");
        }
        for n in ["tokenizer", "tokens", "passwordField", "TOKEN_HEADER", "keyboard", "name"] {
            assert!(!is_secret_name(n, &c), "{n}");
        }
        assert!(is_secret_name("customer_pin", &custom_set(["customerPin"])));
    }

    #[test]
    fn pii() {
        let s = |t: &str| String::from_utf16_lossy(&scrub_pii(&u(t)));
        assert_eq!(s("mail ana.k+x@mail.example.com now"), "mail [email] now");
        assert_eq!(s("a@b and x@y.z."), "a@b and [email].");
        assert_eq!(s("card 4111 1111 1111 1111 ok"), "card [number] ok");
        assert_eq!(s("call +1 (555) 123-4567 now"), "call [number] now");
    }
}
