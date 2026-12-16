//! `JSON.parse` and `JSON.stringify(value, null, 2)` as JavaScript does them, because body redaction must reproduce the
//! reference byte for byte: key order (integer-like keys first), duplicate keys, number formatting, escapes of lone surrogates.
//! Strings are UTF-16 so a string cut in the middle of a surrogate pair serialises as `\ud83d`, exactly like `JSON.stringify`.

#[derive(Clone, Debug, PartialEq)]
pub enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u16>),
    Arr(Vec<J>),
    /// Insertion order, unique keys (a repeated key keeps its first position and takes the last value, as in JS).
    Obj(Vec<(Vec<u16>, J)>),
}

/// More nesting than any request body has; the caller falls back to the reference rather than risk the stack.
pub const MAX_DEPTH: usize = 400;

pub enum ParseError {
    Syntax,
    TooDeep,
}

struct P<'a> {
    s: &'a [u16],
    i: usize,
}

pub fn parse(s: &[u16]) -> Result<J, ParseError> {
    let mut p = P { s, i: 0 };
    p.ws();
    let v = p.value(0)?;
    p.ws();
    if p.i != s.len() {
        return Err(ParseError::Syntax);
    }
    Ok(v)
}

impl P<'_> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], 0x20 | 0x09 | 0x0A | 0x0D) {
            self.i += 1;
        }
    }
    fn peek(&self) -> Option<u16> {
        self.s.get(self.i).copied()
    }
    fn lit(&mut self, word: &str, v: J) -> Result<J, ParseError> {
        let w: Vec<u16> = word.encode_utf16().collect();
        if self.s[self.i..].starts_with(&w) {
            self.i += w.len();
            Ok(v)
        } else {
            Err(ParseError::Syntax)
        }
    }
    fn value(&mut self, depth: usize) -> Result<J, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::TooDeep);
        }
        match self.peek().ok_or(ParseError::Syntax)? {
            0x7B => {
                self.i += 1;
                let mut obj: Vec<(Vec<u16>, J)> = Vec::new();
                self.ws();
                if self.peek() == Some(0x7D) {
                    self.i += 1;
                    return Ok(J::Obj(obj));
                }
                loop {
                    self.ws();
                    if self.peek() != Some(0x22) {
                        return Err(ParseError::Syntax);
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.peek() != Some(0x3A) {
                        return Err(ParseError::Syntax);
                    }
                    self.i += 1;
                    self.ws();
                    let v = self.value(depth + 1)?;
                    match obj.iter_mut().find(|(ek, _)| *ek == k) {
                        Some(slot) => slot.1 = v,
                        None => obj.push((k, v)),
                    }
                    self.ws();
                    match self.peek() {
                        Some(0x2C) => self.i += 1,
                        Some(0x7D) => {
                            self.i += 1;
                            return Ok(J::Obj(obj));
                        }
                        _ => return Err(ParseError::Syntax),
                    }
                }
            }
            0x5B => {
                self.i += 1;
                let mut arr = Vec::new();
                self.ws();
                if self.peek() == Some(0x5D) {
                    self.i += 1;
                    return Ok(J::Arr(arr));
                }
                loop {
                    self.ws();
                    arr.push(self.value(depth + 1)?);
                    self.ws();
                    match self.peek() {
                        Some(0x2C) => self.i += 1,
                        Some(0x5D) => {
                            self.i += 1;
                            return Ok(J::Arr(arr));
                        }
                        _ => return Err(ParseError::Syntax),
                    }
                }
            }
            0x22 => Ok(J::Str(self.string()?)),
            0x74 => self.lit("true", J::Bool(true)),
            0x66 => self.lit("false", J::Bool(false)),
            0x6E => self.lit("null", J::Null),
            _ => self.number(),
        }
    }
    fn string(&mut self) -> Result<Vec<u16>, ParseError> {
        self.i += 1; // opening quote
        let mut out = Vec::new();
        loop {
            let c = self.peek().ok_or(ParseError::Syntax)?;
            self.i += 1;
            match c {
                0x22 => return Ok(out),
                0x5C => {
                    let e = self.peek().ok_or(ParseError::Syntax)?;
                    self.i += 1;
                    out.push(match e {
                        0x22 => 0x22,
                        0x5C => 0x5C,
                        0x2F => 0x2F,
                        0x62 => 0x08,
                        0x66 => 0x0C,
                        0x6E => 0x0A,
                        0x72 => 0x0D,
                        0x74 => 0x09,
                        0x75 => {
                            let mut v = 0u16;
                            for _ in 0..4 {
                                let d = self.peek().and_then(|h| char::from_u32(h as u32)).and_then(|h| h.to_digit(16)).ok_or(ParseError::Syntax)?;
                                self.i += 1;
                                v = v * 16 + d as u16;
                            }
                            v
                        }
                        _ => return Err(ParseError::Syntax),
                    });
                }
                0..=0x1F => return Err(ParseError::Syntax),
                other => out.push(other),
            }
        }
    }
    fn number(&mut self) -> Result<J, ParseError> {
        let start = self.i;
        let digit = |p: &P, o: usize| p.s.get(p.i + o).is_some_and(|c| (0x30..=0x39).contains(c));
        if self.peek() == Some(0x2D) {
            self.i += 1;
        }
        match self.peek() {
            Some(0x30) => self.i += 1,
            Some(0x31..=0x39) => {
                while digit(self, 0) {
                    self.i += 1;
                }
            }
            _ => return Err(ParseError::Syntax),
        }
        if self.peek() == Some(0x2E) {
            self.i += 1;
            if !digit(self, 0) {
                return Err(ParseError::Syntax);
            }
            while digit(self, 0) {
                self.i += 1;
            }
        }
        if matches!(self.peek(), Some(0x65 | 0x45)) {
            self.i += 1;
            if matches!(self.peek(), Some(0x2B | 0x2D)) {
                self.i += 1;
            }
            if !digit(self, 0) {
                return Err(ParseError::Syntax);
            }
            while digit(self, 0) {
                self.i += 1;
            }
        }
        let text: String = self.s[start..self.i].iter().map(|c| *c as u8 as char).collect();
        text.parse::<f64>().map(J::Num).map_err(|_| ParseError::Syntax)
    }
}

/// `String(number)` for a finite number, as ECMAScript specifies (`-0` is `0`).
pub fn number_to_string(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    let sci = format!("{:e}", x.abs());
    let (mant, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().unwrap_or(0) + 1;
    let sign = if x < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let es = format!("{}{}", if e < 0 { "-" } else { "+" }, e.abs());
        if k == 1 {
            format!("{digits}e{es}")
        } else {
            format!("{}.{}e{es}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// `JSON.stringify` quoting of a string (well-formed: lone surrogates are escaped).
pub fn quote(s: &[u16], out: &mut String) {
    out.push('"');
    for r in char::decode_utf16(s.iter().copied()) {
        match r {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
}

/// An array index in the ECMAScript sense: canonical decimal, below 2^32 - 1. Such keys come first, ascending.
fn array_index(k: &[u16]) -> Option<u64> {
    if k.is_empty() || k.len() > 10 || (k.len() > 1 && k[0] == 0x30) || !k.iter().all(|c| (0x30..=0x39).contains(c)) {
        return None;
    }
    let n: u64 = k.iter().fold(0, |a, c| a * 10 + (*c as u64 - 0x30));
    (n < 4_294_967_295).then_some(n)
}

/// Own keys in `Object.keys` order.
pub fn ordered(entries: &[(Vec<u16>, J)]) -> Vec<&(Vec<u16>, J)> {
    let mut idx: Vec<(u64, &(Vec<u16>, J))> = entries.iter().filter_map(|e| array_index(&e.0).map(|n| (n, e))).collect();
    idx.sort_by_key(|(n, _)| *n);
    idx.into_iter().map(|(_, e)| e).chain(entries.iter().filter(|e| array_index(&e.0).is_none())).collect()
}

/// `JSON.stringify(v, null, 2)`; `None` for a value JSON cannot represent (not produced here).
pub fn pretty(v: &J) -> String {
    let mut out = String::new();
    write(v, 0, &mut out);
    out
}

fn write(v: &J, level: usize, out: &mut String) {
    let pad = |n: usize, out: &mut String| out.push_str(&"  ".repeat(n));
    match v {
        J::Null => out.push_str("null"),
        J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        J::Num(x) => out.push_str(&if x.is_finite() { number_to_string(*x) } else { "null".into() }),
        J::Str(s) => quote(s, out),
        J::Arr(a) if a.is_empty() => out.push_str("[]"),
        J::Arr(a) => {
            out.push_str("[\n");
            for (i, x) in a.iter().enumerate() {
                pad(level + 1, out);
                write(x, level + 1, out);
                out.push_str(if i + 1 < a.len() { ",\n" } else { "\n" });
            }
            pad(level, out);
            out.push(']');
        }
        J::Obj(o) if o.is_empty() => out.push_str("{}"),
        J::Obj(o) => {
            let o = ordered(o);
            out.push_str("{\n");
            for (i, (k, x)) in o.iter().enumerate() {
                pad(level + 1, out);
                quote(k, out);
                out.push_str(": ");
                write(x, level + 1, out);
                out.push_str(if i + 1 < o.len() { ",\n" } else { "\n" });
            }
            pad(level, out);
            out.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_javascript() {
        for (x, want) in [(1.0, "1"), (-0.0, "0"), (0.1, "0.1"), (1e21, "1e+21"), (1.5e-7, "1.5e-7"), (123456789012345680000.0, "123456789012345680000"), (0.000001, "0.000001"), (1e-7, "1e-7"), (-12.5, "-12.5")] {
            assert_eq!(number_to_string(x), want);
        }
    }

    #[test]
    fn index_keys_first() {
        let j = parse(&"{\"b\":1,\"2\":2,\"a\":3,\"1\":4}".encode_utf16().collect::<Vec<_>>()).ok().unwrap();
        assert_eq!(pretty(&j), "{\n  \"1\": 4,\n  \"2\": 2,\n  \"b\": 1,\n  \"a\": 3\n}");
    }
}
