//! A small backtracking matcher with the semantics of the JavaScript regular expressions in `src/redact.js`.
//!
//! Why not the `regex` crate: the reference patterns use back-references, look-behind and look-ahead, and JavaScript
//! counts string positions in UTF-16 code units (`{0,128}`, `slice`), so a UTF-8 engine would disagree on any text
//! with astral characters. This module matches over `&[u16]` and supports exactly what those patterns need:
//! literals, classes (`\w \s \d`, ranges, negation), groups, alternation, greedy and lazy counted repeats, `^ $ \b \B`,
//! `(?= ) (?! )`, single-character `(?<! )`, back-references, and the `i` / `m` flags (ASCII case folding, as in JS).
//! Every pattern is bounded, as in the reference, so backtracking stays cheap.

const NONE: usize = usize::MAX;

#[derive(Clone, Debug)]
enum Item {
    Range(u16, u16),
    Digit(bool),
    Word(bool),
    Space(bool),
}

fn is_word(c: u16) -> bool {
    matches!(c, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// JavaScript `\s`: white space and line terminators.
pub fn is_space(c: u16) -> bool {
    matches!(c, 0x09..=0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

fn is_lt(c: u16) -> bool {
    matches!(c, 0x0A | 0x0D | 0x2028 | 0x2029)
}

fn swap_case(c: u16) -> u16 {
    match c {
        0x41..=0x5A => c + 32,
        0x61..=0x7A => c - 32,
        _ => c,
    }
}

impl Item {
    fn has(&self, c: u16) -> bool {
        match *self {
            Item::Range(a, b) => a <= c && c <= b,
            Item::Digit(neg) => (0x30..=0x39).contains(&c) != neg,
            Item::Word(neg) => is_word(c) != neg,
            Item::Space(neg) => is_space(c) != neg,
        }
    }
}

#[derive(Clone, Debug)]
struct Class {
    /// Membership of the first 128 code units, with negation and case folding already applied.
    ascii: u128,
    neg: bool,
    items: Vec<Item>,
}

impl Class {
    fn new(items: Vec<Item>, neg: bool, icase: bool) -> Class {
        let member = |c: u16| items.iter().any(|i| i.has(c));
        let mut ascii = 0u128;
        for c in 0..128u16 {
            let m = member(c) || (icase && member(swap_case(c)));
            if m != neg {
                ascii |= 1u128 << c;
            }
        }
        Class { ascii, neg, items }
    }
    fn matches(&self, c: u16) -> bool {
        if c < 128 {
            (self.ascii >> c) & 1 == 1
        } else {
            self.items.iter().any(|i| i.has(c)) != self.neg
        }
    }
}

#[derive(Debug)]
enum Node {
    /// A literal and its other-case form (equal when the flag `i` is off or the character is not a letter).
    Char(u16, u16),
    Set(Class),
    Group(Option<usize>, Vec<Vec<Node>>),
    /// `follow`: the characters that can start whatever must come next (when that is known), to skip hopeless backtracking.
    Rep { node: Box<Node>, min: usize, max: usize, greedy: bool, follow: Option<First> },
    Bol,
    Eol,
    WordB(bool),
    Look { behind: bool, neg: bool, alts: Vec<Vec<Node>> },
    Back(usize),
}

fn single(n: &Node) -> bool {
    matches!(n, Node::Char(..) | Node::Set(_))
}

fn step(n: &Node, c: u16) -> bool {
    match n {
        Node::Char(a, b) => c == *a || c == *b,
        Node::Set(cl) => cl.matches(c),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug)]
struct First {
    ascii: u128,
    high: bool,
}

impl First {
    fn union(self, o: First) -> First {
        First { ascii: self.ascii | o.ascii, high: self.high || o.high }
    }
    fn has(&self, c: u16) -> bool {
        if c < 128 {
            (self.ascii >> c) & 1 == 1
        } else {
            self.high
        }
    }
}

fn first_node(n: &Node) -> Option<First> {
    match n {
        Node::Char(a, b) => {
            let mut f = First { ascii: 0, high: false };
            for c in [*a, *b] {
                if c < 128 {
                    f.ascii |= 1u128 << c;
                } else {
                    f.high = true;
                }
            }
            Some(f)
        }
        Node::Set(cl) => Some(First { ascii: cl.ascii, high: true }),
        Node::Group(_, alts) => {
            let mut acc = First { ascii: 0, high: false };
            for a in alts {
                acc = acc.union(first_seq(a)?);
            }
            Some(acc)
        }
        Node::Rep { node, min, .. } if *min >= 1 => first_node(node),
        _ => None,
    }
}

fn first_seq(nodes: &[Node]) -> Option<First> {
    let n = nodes.first()?;
    match n {
        Node::Bol | Node::Eol | Node::WordB(_) | Node::Look { .. } => first_seq(&nodes[1..]),
        // A group whose every alternative is only an assertion consumes nothing: look past it.
        Node::Group(_, alts) if alts.iter().all(|a| a.iter().all(|x| matches!(x, Node::Bol | Node::Eol | Node::WordB(_) | Node::Look { .. }))) => first_seq(&nodes[1..]),
        Node::Rep { node, min: 0, .. } => Some(first_node(node)?.union(first_seq(&nodes[1..])?)),
        other => first_node(other),
    }
}

struct Parser<'a> {
    p: &'a [char],
    i: usize,
    groups: usize,
    icase: bool,
}

impl Parser<'_> {
    fn peek(&self) -> Option<char> {
        self.p.get(self.i).copied()
    }
    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn alts(&mut self) -> Vec<Vec<Node>> {
        let mut out = vec![self.seq()];
        while self.eat('|') {
            out.push(self.seq());
        }
        out
    }
    fn seq(&mut self) -> Vec<Node> {
        let mut v = Vec::new();
        while let Some(c) = self.peek() {
            if c == '|' || c == ')' {
                break;
            }
            let atom = self.atom();
            v.push(self.quantify(atom));
        }
        for i in 0..v.len() {
            if matches!(&v[i], Node::Rep { node, .. } if single(node)) {
                let f = first_seq(&v[i + 1..]);
                if let Node::Rep { follow, .. } = &mut v[i] {
                    *follow = f;
                }
            }
        }
        v
    }
    fn number(&mut self) -> usize {
        let mut n = 0usize;
        while let Some(d) = self.peek().and_then(|c| c.to_digit(10)) {
            n = n * 10 + d as usize;
            self.i += 1;
        }
        n
    }
    fn quantify(&mut self, atom: Node) -> Node {
        let (min, max) = match self.peek() {
            Some('*') => (0, NONE),
            Some('+') => (1, NONE),
            Some('?') => (0, 1),
            Some('{') => {
                self.i += 1;
                let lo = self.number();
                let hi = if self.eat(',') { if self.peek() == Some('}') { NONE } else { self.number() } } else { lo };
                assert!(self.peek() == Some('}'), "bad quantifier");
                (lo, hi)
            }
            _ => return atom,
        };
        self.i += 1;
        let greedy = !self.eat('?');
        Node::Rep { node: Box::new(atom), min, max, greedy, follow: None }
    }
    fn lit(&self, c: char) -> Node {
        let u = c as u32;
        assert!(u < 0x10000, "pattern literals are in the BMP");
        let u = u as u16;
        Node::Char(u, if self.icase { swap_case(u) } else { u })
    }
    fn escape_item(&mut self, c: char) -> Result<Item, char> {
        Ok(match c {
            'd' => Item::Digit(false),
            'D' => Item::Digit(true),
            'w' => Item::Word(false),
            'W' => Item::Word(true),
            's' => Item::Space(false),
            'S' => Item::Space(true),
            other => return Err(other),
        })
    }
    fn control(c: char) -> char {
        match c {
            't' => '\t',
            'n' => '\n',
            'r' => '\r',
            'f' => '\x0c',
            'v' => '\x0b',
            other => other,
        }
    }
    fn atom(&mut self) -> Node {
        let c = self.peek().expect("atom");
        self.i += 1;
        match c {
            '(' => {
                let (cap, look) = if self.eat('?') {
                    if self.eat(':') {
                        (None, None)
                    } else if self.eat('=') {
                        (None, Some((false, false)))
                    } else if self.eat('!') {
                        (None, Some((false, true)))
                    } else {
                        assert!(self.eat('<'), "unsupported group");
                        if self.eat('=') {
                            (None, Some((true, false)))
                        } else {
                            assert!(self.eat('!'), "unsupported group");
                            (None, Some((true, true)))
                        }
                    }
                } else {
                    self.groups += 1;
                    (Some(self.groups), None)
                };
                let alts = self.alts();
                assert!(self.eat(')'), "unclosed group");
                match look {
                    Some((behind, neg)) => {
                        if behind {
                            assert!(alts.len() == 1 && alts[0].iter().all(single), "look-behind must be a fixed run of single characters");
                        }
                        Node::Look { behind, neg, alts }
                    }
                    None => Node::Group(cap, alts),
                }
            }
            '[' => self.class(),
            '^' => Node::Bol,
            '$' => Node::Eol,
            '.' => Node::Set(Class::new(vec![Item::Range(0x0A, 0x0A), Item::Range(0x0D, 0x0D), Item::Range(0x2028, 0x2029)], true, self.icase)),
            '\\' => {
                let e = self.peek().expect("escape");
                self.i += 1;
                if e == 'b' {
                    return Node::WordB(true);
                }
                if e == 'B' {
                    return Node::WordB(false);
                }
                if ('1'..='9').contains(&e) {
                    return Node::Back(e.to_digit(10).unwrap() as usize);
                }
                match self.escape_item(e) {
                    Ok(item) => Node::Set(Class::new(vec![item], false, self.icase)),
                    Err(o) => self.lit(Self::control(o)),
                }
            }
            other => self.lit(other),
        }
    }
    fn class(&mut self) -> Node {
        let neg = self.eat('^');
        let mut items = Vec::new();
        loop {
            let c = self.peek().expect("unclosed class");
            self.i += 1;
            if c == ']' {
                break;
            }
            let lo = if c == '\\' {
                let e = self.peek().expect("escape");
                self.i += 1;
                match self.escape_item(e) {
                    Ok(item) => {
                        items.push(item);
                        continue;
                    }
                    Err(o) => Self::control(o),
                }
            } else {
                c
            };
            if self.peek() == Some('-') && self.p.get(self.i + 1).is_some_and(|n| *n != ']') {
                self.i += 1;
                let mut hi = self.peek().unwrap();
                self.i += 1;
                if hi == '\\' {
                    hi = Self::control(self.peek().unwrap());
                    self.i += 1;
                }
                items.push(Item::Range(lo as u16, hi as u16));
            } else {
                items.push(Item::Range(lo as u16, lo as u16));
            }
        }
        Node::Set(Class::new(items, neg, self.icase))
    }
}

struct Ctx<'a> {
    s: &'a [u16],
    caps: Vec<usize>,
}

type Cont<'k> = &'k mut dyn FnMut(usize, &mut Ctx) -> bool;

pub struct Regex {
    top: Vec<Vec<Node>>,
    ngroups: usize,
    icase: bool,
    multiline: bool,
    first: Option<First>,
    line_start: bool,
    /// Literal strings of which at least one must occur for the pattern to match at all (checked once per text).
    needles: Vec<Vec<u16>>,
}

impl Regex {
    /// `flags` may contain `i` and `m`. Panics on an unsupported pattern: patterns are constants, covered by tests.
    pub fn new(src: &str, flags: &str) -> Regex {
        let chars: Vec<char> = src.chars().collect();
        let icase = flags.contains('i');
        let mut p = Parser { p: &chars, i: 0, groups: 0, icase };
        let top = p.alts();
        assert!(p.i == chars.len(), "unbalanced pattern: {src}");
        let multiline = flags.contains('m');
        let first = if top.len() == 1 {
            first_seq(&top[0])
        } else {
            top.iter().try_fold(First { ascii: 0, high: false }, |acc, a| first_seq(a).map(|f| acc.union(f)))
        };
        let line_start = multiline && top.len() == 1 && matches!(top[0].first(), Some(Node::Bol));
        Regex { top, ngroups: p.groups, icase, multiline, first, line_start, needles: Vec::new() }
    }

    /// Declares literals of which one must be present for any match (ASCII; compared case-insensitively under `i`).
    /// A text holding none of them is rejected without running the matcher.
    pub fn needing(mut self, needles: &[&str]) -> Regex {
        self.needles = needles.iter().map(|n| n.encode_utf16().collect()).collect();
        self
    }

    fn may_match(&self, s: &[u16]) -> bool {
        self.needles.is_empty() || self.needles.iter().any(|n| find_literal(s, n, self.icase))
    }

    fn matches_here(&self, nodes: &[Node], i: usize, pos: usize, cx: &mut Ctx, k: Cont) -> bool {
        let s = cx.s;
        let Some(n) = nodes.get(i) else { return k(pos, cx) };
        match n {
            Node::Char(..) | Node::Set(_) => pos < s.len() && step(n, s[pos]) && self.matches_here(nodes, i + 1, pos + 1, cx, k),
            Node::Rep { node, min, max, greedy, follow } if single(node) => {
                let (min, max) = (*min, *max);
                let follows = |at: usize| follow.is_none_or(|f| at < s.len() && f.has(s[at]));
                if *greedy {
                    let mut n = 0;
                    while n < max && pos + n < s.len() && step(node, s[pos + n]) {
                        n += 1;
                    }
                    if n < min {
                        return false;
                    }
                    loop {
                        if follows(pos + n) && self.matches_here(nodes, i + 1, pos + n, cx, k) {
                            return true;
                        }
                        if n == min {
                            return false;
                        }
                        n -= 1;
                    }
                } else {
                    let mut n = 0;
                    while n < min {
                        if pos + n < s.len() && step(node, s[pos + n]) {
                            n += 1;
                        } else {
                            return false;
                        }
                    }
                    loop {
                        if follows(pos + n) && self.matches_here(nodes, i + 1, pos + n, cx, k) {
                            return true;
                        }
                        if n < max && pos + n < s.len() && step(node, s[pos + n]) {
                            n += 1;
                        } else {
                            return false;
                        }
                    }
                }
            }
            Node::Rep { node, min, max, greedy, .. } => {
                let mut next = |p: usize, cx: &mut Ctx| self.matches_here(nodes, i + 1, p, cx, k);
                self.repeat(node, *min, *max, *greedy, 0, pos, cx, &mut next)
            }
            Node::Group(cap, alts) => {
                for alt in alts {
                    let ok = self.matches_here(alt, 0, pos, cx, &mut |p, cx: &mut Ctx| {
                        let old = cap.map(|g| (cx.caps[2 * g], cx.caps[2 * g + 1]));
                        if let Some(g) = *cap {
                            cx.caps[2 * g] = pos;
                            cx.caps[2 * g + 1] = p;
                        }
                        if self.matches_here(nodes, i + 1, p, cx, k) {
                            return true;
                        }
                        if let (Some(g), Some(o)) = (*cap, old) {
                            cx.caps[2 * g] = o.0;
                            cx.caps[2 * g + 1] = o.1;
                        }
                        false
                    });
                    if ok {
                        return true;
                    }
                }
                false
            }
            Node::Bol => (pos == 0 || (self.multiline && is_lt(s[pos - 1]))) && self.matches_here(nodes, i + 1, pos, cx, k),
            Node::Eol => (pos == s.len() || (self.multiline && is_lt(s[pos]))) && self.matches_here(nodes, i + 1, pos, cx, k),
            Node::WordB(want) => {
                let a = pos > 0 && is_word(s[pos - 1]);
                let b = pos < s.len() && is_word(s[pos]);
                ((a != b) == *want) && self.matches_here(nodes, i + 1, pos, cx, k)
            }
            Node::Look { behind: true, neg, alts } => {
                let seq = &alts[0];
                let hit = pos >= seq.len() && seq.iter().enumerate().all(|(j, nd)| step(nd, s[pos - seq.len() + j]));
                (hit != *neg) && self.matches_here(nodes, i + 1, pos, cx, k)
            }
            Node::Look { behind: false, neg, alts } => {
                let mut hit = false;
                for alt in alts {
                    if self.matches_here(alt, 0, pos, cx, &mut |_, _| true) {
                        hit = true;
                        break;
                    }
                }
                (hit != *neg) && self.matches_here(nodes, i + 1, pos, cx, k)
            }
            Node::Back(g) => {
                let (a, b) = (cx.caps[2 * g], cx.caps[2 * g + 1]);
                if a == NONE {
                    return self.matches_here(nodes, i + 1, pos, cx, k);
                }
                let len = b - a;
                if pos + len > s.len() {
                    return false;
                }
                let same = (0..len).all(|j| s[a + j] == s[pos + j] || (self.icase && swap_case(s[a + j]) == s[pos + j]));
                same && self.matches_here(nodes, i + 1, pos + len, cx, k)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn repeat(&self, node: &Node, min: usize, max: usize, greedy: bool, count: usize, pos: usize, cx: &mut Ctx, k: Cont) -> bool {
        let one = std::slice::from_ref(node);
        if greedy {
            if count < max
                && self.matches_here(one, 0, pos, cx, &mut |p, cx: &mut Ctx| (p != pos || count < min) && self.repeat(node, min, max, greedy, count + 1, p, cx, k))
            {
                return true;
            }
            count >= min && k(pos, cx)
        } else {
            if count >= min && k(pos, cx) {
                return true;
            }
            count < max && self.matches_here(one, 0, pos, cx, &mut |p, cx: &mut Ctx| (p != pos || count < min) && self.repeat(node, min, max, greedy, count + 1, p, cx, k))
        }
    }

    /// The first match at or after `from`: capture offsets (`NONE` for a group that did not take part), start and end first.
    pub fn find_at(&self, s: &[u16], from: usize) -> Option<Vec<usize>> {
        let mut cx = Ctx { s, caps: vec![NONE; 2 * (self.ngroups + 1)] };
        let mut start = from;
        while start <= s.len() {
            if self.line_start {
                while start > 0 && start <= s.len() && !(start == 0 || is_lt(s[start - 1])) {
                    start += 1;
                }
                if start > s.len() {
                    return None;
                }
            }
            if let Some(f) = &self.first {
                while start < s.len() && !f.has(s[start]) {
                    start += 1;
                }
                if start >= s.len() {
                    return None;
                }
            }
            let mut end = NONE;
            let mut hit = false;
            for alt in &self.top {
                if self.matches_here(alt, 0, start, &mut cx, &mut |p, _| {
                    end = p;
                    true
                }) {
                    hit = true;
                    break;
                }
            }
            if hit {
                cx.caps[0] = start;
                cx.caps[1] = end;
                return Some(cx.caps);
            }
            start += 1;
        }
        None
    }

    pub fn is_match(&self, s: &[u16]) -> bool {
        self.may_match(s) && self.find_at(s, 0).is_some()
    }

    /// `String.prototype.replace` with a global pattern: `f` appends the replacement for each match.
    /// Returns `None` when nothing matched, so callers keep the original without copying.
    pub fn replace_all(&self, s: &[u16], f: impl FnMut(&[usize], &mut Vec<u16>)) -> Option<Vec<u16>> {
        if !self.may_match(s) {
            return None;
        }
        replace_with(|from| self.find_at(s, from), s, f)
    }
}

/// Global replacement over any matcher that finds "the first match at or after `from`" (capture offsets, start and end first).
pub fn replace_with(find: impl Fn(usize) -> Option<Vec<usize>>, s: &[u16], mut f: impl FnMut(&[usize], &mut Vec<u16>)) -> Option<Vec<u16>> {
    let mut out: Option<Vec<u16>> = None;
    let mut last = 0;
    let mut from = 0;
    while from <= s.len() {
        let Some(c) = find(from) else { break };
        let o = out.get_or_insert_with(|| Vec::with_capacity(s.len() + 16));
        o.extend_from_slice(&s[last..c[0]]);
        f(&c, o);
        last = c[1];
        from = if c[1] == c[0] { c[1] + 1 } else { c[1] };
        if c[1] == c[0] && c[1] < s.len() {
            o.push(s[c[1]]);
            last = c[1] + 1;
        }
    }
    if let Some(o) = out.as_mut() {
        if last < s.len() {
            o.extend_from_slice(&s[last..]);
        }
    }
    out
}

/// Is `needle` in `hay`? Searches for the least common character of the needle first.
fn find_literal(hay: &[u16], needle: &[u16], icase: bool) -> bool {
    if needle.is_empty() {
        return true;
    }
    let rarity = |c: u16| match c {
        0x41..=0x5A => 3,
        0x30..=0x39 => 2,
        0x61..=0x7A => 0,
        _ => 1,
    };
    let k = (0..needle.len()).max_by_key(|&i| (rarity(needle[i]), std::cmp::Reverse(i))).unwrap_or(0);
    let (a, b) = (needle[k], if icase { swap_case(needle[k]) } else { needle[k] });
    let mut i = k;
    while i + (needle.len() - k) <= hay.len() {
        match hay[i..hay.len() - (needle.len() - k - 1)].iter().position(|&c| c == a || c == b) {
            None => return false,
            Some(off) => {
                let p = i + off - k;
                if (0..needle.len()).all(|j| hay[p + j] == needle[j] || (icase && swap_case(hay[p + j]) == needle[j])) {
                    return true;
                }
                i += off + 1;
            }
        }
    }
    false
}

/// Capture `i` of a match, or `None` if the group did not take part.
pub fn cap<'a>(s: &'a [u16], c: &[usize], i: usize) -> Option<&'a [u16]> {
    (c[2 * i] != NONE).then(|| &s[c[2 * i]..c[2 * i + 1]])
}

pub fn u(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// UTF-16 to UTF-8, replacing a lone surrogate with U+FFFD.
pub fn to_string(s: &[u16]) -> String {
    String::from_utf16_lossy(s)
}

/// `String.prototype.trim`.
pub fn trim(s: &[u16]) -> &[u16] {
    let a = s.iter().position(|c| !is_space(*c)).unwrap_or(s.len());
    let b = s.iter().rposition(|c| !is_space(*c)).map_or(a, |i| i + 1);
    &s[a..b]
}

pub fn contains(hay: &[u16], needle: &[u16]) -> bool {
    needle.is_empty() || hay.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rep(re: &str, flags: &str, text: &str, with: &str) -> String {
        let r = Regex::new(re, flags);
        let s = u(text);
        let w = u(with);
        match r.replace_all(&s, |_, o| o.extend_from_slice(&w)) {
            Some(v) => to_string(&v),
            None => text.to_string(),
        }
    }

    #[test]
    fn basics() {
        assert_eq!(rep("a+", "", "caaab", "X"), "cXb");
        assert_eq!(rep("a+?", "", "caaab", "X"), "cXXXb");
        assert_eq!(rep("^b", "m", "a\nb", "X"), "a\nX");
        assert_eq!(rep("(?<![\\w.-])x", "", "x ax .x -x x", "Y"), "Y ax .x -x Y");
        assert_eq!(rep("(a|b)\\1", "", "aa ab bb", "Z"), "Z ab Z");
        assert_eq!(rep("\\bfoo\\b", "i", "Foo food FOO", "_"), "_ food _");
        assert_eq!(rep("[^\\s:@]{1,3}@", "", "abcdef@x", "#"), "abc#x");
    }

    #[test]
    fn utf16_positions() {
        // An astral character is two code units, as in JavaScript: `.{1}` matches half of it.
        assert_eq!(Regex::new("^.{2}$", "").is_match(&u("\u{1F600}")), true);
        assert_eq!(Regex::new("^.$", "").is_match(&u("\u{1F600}")), false);
    }

    #[test]
    fn empty_matches_advance() {
        assert_eq!(rep("x*", "", "ab", "-"), "-a-b-");
    }
}
