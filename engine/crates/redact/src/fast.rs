//! Direct scanners for the two hottest passes of `redactSecrets` (`QUOTED_KV`, `INLINE_KV`).
//!
//! They return exactly what the corresponding pattern of `secrets.rs` returns. For these patterns the result of a
//! match attempt depends only on the end of a run of key characters, so a run is examined once instead of once per
//! start position: the general matcher spent most of the redaction time here. `secrets.rs` keeps the patterns, and
//! the tests below fuzz each scanner against the general matcher; any difference is a bug in the scanner.
use crate::rx::is_space;

fn word(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}
fn is_quote(c: u16) -> bool {
    matches!(c, 0x22 | 0x27 | 0x60)
}
fn blank(c: u16) -> bool {
    c == 0x20 || c == 0x09
}

/// `/([A-Za-z_$][\w$.-]{0,80})(["']?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{4,500}?)\3/g`, one match.
pub fn quoted_kv(s: &[u16], from: usize) -> Option<Vec<usize>> {
    let key = |c: u16| word(c) || c == 0x24 || c == 0x2E || c == 0x2D;
    let first = |c: u16| matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24);
    let n = s.len();
    let mut i = from;
    while i < n {
        if !key(s[i]) {
            i += 1;
            continue;
        }
        let a = i;
        let mut e = i;
        while e < n && key(s[e]) {
            e += 1;
        }
        i = e;
        let lo = a.max(e.saturating_sub(81));
        let Some(p) = (lo..e).find(|&p| first(s[p])) else { continue };
        let mut j = e;
        if j < n && (s[j] == 0x22 || s[j] == 0x27) {
            j += 1;
        }
        let mut k = 0;
        while k < 10 && j < n && blank(s[j]) {
            j += 1;
            k += 1;
        }
        let two = |x: u16, y: u16| j + 1 < n && s[j] == x && s[j + 1] == y;
        if two(0x3D, 0x3E) || two(0x3A, 0x3D) {
            j += 2;
        } else if j < n && (s[j] == 0x3A || s[j] == 0x3D) {
            j += 1;
        } else {
            continue;
        }
        let mut k = 0;
        while k < 10 && j < n && blank(s[j]) {
            j += 1;
            k += 1;
        }
        if j >= n || !is_quote(s[j]) {
            continue;
        }
        let q = s[j];
        let v0 = j + 1;
        let mut d = 0;
        while v0 + d < n && !is_quote(s[v0 + d]) && s[v0 + d] != 0x0D && s[v0 + d] != 0x0A {
            d += 1;
        }
        if !(4..=500).contains(&d) || v0 + d >= n || s[v0 + d] != q {
            continue;
        }
        return Some(vec![p, v0 + d + 1, p, e, e, j, j, j + 1, v0, v0 + d]);
    }
    None
}

/// `/(?<![\w.-])([A-Za-z_][\w.-]{0,60})(=)([^\s&;,'"`<>\\]{6,300})/g`, one match.
pub fn inline_kv(s: &[u16], from: usize) -> Option<Vec<usize>> {
    let key = |c: u16| word(c) || c == 0x2E || c == 0x2D;
    let n = s.len();
    let mut i = from;
    while i < n {
        if !key(s[i]) {
            i += 1;
            continue;
        }
        let a = i;
        let mut e = i;
        while e < n && key(s[e]) {
            e += 1;
        }
        i = e;
        let starts_run = a == 0 || !key(s[a - 1]);
        if !starts_run || !(matches!(s[a], 0x41..=0x5A | 0x61..=0x7A | 0x5F)) || e - a > 61 || e >= n || s[e] != 0x3D {
            continue;
        }
        let val = |c: u16| !is_space(c) && !matches!(c, 0x26 | 0x3B | 0x2C | 0x27 | 0x22 | 0x60 | 0x3C | 0x3E | 0x5C);
        let mut d = 0;
        while d < 300 && e + 1 + d < n && val(s[e + 1 + d]) {
            d += 1;
        }
        if d < 6 {
            continue;
        }
        return Some(vec![a, e + 1 + d, a, e, e, e + 1, e + 1, e + 1 + d]);
    }
    None
}

/// `/(?<![\w.-])([A-Za-z_][\w.-]{0,60})([ \t]{0,10}[:=][ \t]{0,10})([^\s&;,'"`<>\\]{4,300})/g`, one match. (The value also excludes brackets and braces, so code such as `token = req.headers[x]` is left alone.)
pub fn spaced_kv(s: &[u16], from: usize) -> Option<Vec<usize>> {
    let key = |c: u16| word(c) || c == 0x2E || c == 0x2D;
    let n = s.len();
    let mut i = from;
    while i < n {
        if !key(s[i]) {
            i += 1;
            continue;
        }
        let a = i;
        let mut e = i;
        while e < n && key(s[e]) {
            e += 1;
        }
        i = e;
        let starts_run = a == 0 || !key(s[a - 1]);
        if !starts_run || !(matches!(s[a], 0x41..=0x5A | 0x61..=0x7A | 0x5F)) || e - a > 61 {
            continue;
        }
        let mut j = e;
        let mut k = 0;
        while k < 10 && j < n && blank(s[j]) {
            j += 1;
            k += 1;
        }
        if j >= n || (s[j] != 0x3A && s[j] != 0x3D) {
            continue;
        }
        j += 1;
        let mut k = 0;
        while k < 10 && j < n && blank(s[j]) {
            j += 1;
            k += 1;
        }
        let val = |c: u16| !is_space(c) && !matches!(c, 0x26 | 0x3B | 0x2C | 0x27 | 0x22 | 0x60 | 0x3C | 0x3E | 0x5C | 0x28 | 0x29 | 0x5B | 0x5D | 0x7B | 0x7D);
        let mut d = 0;
        while d < 300 && j + d < n && val(s[j + d]) {
            d += 1;
        }
        if d < 4 {
            continue;
        }
        return Some(vec![a, j + d, a, e, e, j, j, j + d]);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rx::{u, Regex};

    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> usize {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.0 >> 33) as usize
        }
    }

    const TOKENS: [&str; 46] = [
        "password", "token", "apiKey", "key", "a", "b", "_", "$", ".", "-", "1", "9", "=", ":", "=>", ":=", "\"", "'", "`", " ", "\t", "\n", "\r", "x", "secretvalue", "hunter2", "&", ";", ",", "<", ">", "\\", "é", "😀", "\u{2028}", "\u{a0}",
        "aaaaaaaaaaaaaaaaaaaa", "0123456789", "[REDACTED]", "ab", "(", ")", "[", "]", "{", "}",
    ];

    fn fuzz(re: &Regex, fast: fn(&[u16], usize) -> Option<Vec<usize>>, seed: u64, long: bool) {
        let mut r = Lcg(seed);
        for round in 0..60_000 {
            let n = 1 + r.next() % 24;
            let mut text = String::new();
            for _ in 0..n {
                text.push_str(TOKENS[r.next() % TOKENS.len()]);
            }
            if long && round % 50 == 0 {
                // runs and values around the length limits
                let l = [58, 59, 60, 61, 62, 79, 80, 81, 82, 83, 296, 299, 300, 301, 498, 499, 500, 501][r.next() % 18];
                text = format!("{}{}", "k".repeat(l), text);
                text.push_str(&"v".repeat(l));
                text.push('"');
            }
            let s = u(&text);
            for from in [0, s.len() / 2] {
                assert_eq!(re.find_at(&s, from), fast(&s, from), "text {text:?} from {from}");
            }
        }
    }

    #[test]
    fn quoted_kv_matches_the_pattern() {
        let re = Regex::new(r#"([A-Za-z_$][\w$.-]{0,80})(["']?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{4,500}?)\3"#, "");
        fuzz(&re, quoted_kv, 1, true);
        fuzz(&re, quoted_kv, 2, false);
    }

    #[test]
    fn spaced_kv_matches_the_pattern() {
        let re = Regex::new(r#"(?<![\w.-])([A-Za-z_][\w.-]{0,60})([ \t]{0,10}[:=][ \t]{0,10})([^\s&;,'"`<>\\()\[\]{}]{4,300})"#, "");
        fuzz(&re, spaced_kv, 5, true);
        fuzz(&re, spaced_kv, 6, false);
    }

    #[test]
    fn inline_kv_matches_the_pattern() {
        let re = Regex::new(r#"(?<![\w.-])([A-Za-z_][\w.-]{0,60})(=)([^\s&;,'"`<>\\]{6,300})"#, "");
        fuzz(&re, inline_kv, 3, true);
        fuzz(&re, inline_kv, 4, false);
    }
}
