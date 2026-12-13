// Source instrumentation: wraps function bodies so each call becomes a span, with the REAL file and line.
//
//   function f(a) { BODY }   ->   function f(a) {return ((__f)=>globalThis.__eib?globalThis.__eib.run(["f","file.js",12],__f,arguments):__f())(()=>{ BODY });}
//
// Why a callback and not enter/exit calls: AsyncLocalStorage needs `run(ctx, fn)` for context to follow awaits without
// leaking into the caller. Arrow functions inherit `this`, `arguments`, `super` and `new.target`, so BODY behaves the same.
// The wrapper is inserted on the SAME line as the brace, so no line number ever moves.
//
// What is instrumented: function declarations and expressions, class and object methods, arrow functions with a block
// body that are named (assigned) or are route callbacks (router.get('/x', (req, res) => {...})).
// What is NOT, and is reported in `skipped`: generators, constructors, expression-bodied arrows, anonymous inline
// callbacks (map/forEach/then: noise), and files that do not pass the safety check below.
//
// Safety: a file is only instrumented if (1) the original parses, and (2) the result parses. Otherwise it is returned
// unchanged with a reason. Instrumentation can therefore never break a file that worked.
import { Script } from 'node:vm';

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'typeof', 'await', 'new', 'else', 'do', 'try', 'finally', 'class', 'extends', 'super', 'import', 'export', 'delete', 'void', 'in', 'of', 'instanceof', 'throw', 'case', 'default', 'yield', 'var', 'let', 'const', 'static', 'async', 'get', 'set']);
const REGEX_PREV_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'instanceof', 'else', 'do', 'yield', 'await']);
const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'use']);

/**
 * Returns `src` with the CONTENT of comments, strings, template text and regex literals replaced by spaces
 * (newlines kept), so every index and line number still matches the original but brackets in text cannot confuse matching.
 */
export function mask(src) {
  const n = src.length;
  const out = src.split('');
  const blank = (a, b) => { for (let i = a; i < b; i++) if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '; };
  const tpl = []; // brace depth inside each open template ${ }
  let depth = 0;
  let lastSig = ''; // last significant character
  let lastWord = '';
  let i = 0;
  const readTemplate = (from) => { // from points just after a ` or after the } that closes a ${
    let j = from;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '`') { blank(from, j); return { end: j + 1, open: false }; }
      if (c === '$' && src[j + 1] === '{') { blank(from, j); return { end: j + 2, open: true }; }
      j++;
    }
    blank(from, n);
    return { end: n, open: false };
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
      blank(i + 1, Math.min(j, n));
      i = j + 1; lastSig = c; lastWord = ''; continue;
    }
    if (c === '`') {
      const r = readTemplate(i + 1);
      i = r.end;
      if (r.open) { tpl.push(depth); depth = 0; }
      lastSig = '`'; lastWord = ''; continue;
    }
    if (c === '/') {
      const regexAllowed = lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) || REGEX_PREV_WORDS.has(lastWord);
      if (regexAllowed) {
        let j = i + 1; let cls = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; else if (src[j] === '/' && !cls) break;
          j++;
        }
        if (j < n && src[j] === '/') {
          blank(i + 1, j);
          j++;
          while (j < n && /[a-z]/i.test(src[j])) j++;
          i = j; lastSig = '/'; lastWord = ''; continue;
        }
      }
      i++; lastSig = '/'; lastWord = ''; continue;
    }
    if (c === '{') { depth++; }
    else if (c === '}') {
      if (tpl.length && depth === 0) { // end of a ${ } inside a template: continue the template text
        const r = readTemplate(i + 1);
        i = r.end;
        if (!r.open) depth = tpl.pop();
        lastSig = '`'; continue;
      }
      depth--;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(src[j])) j++;
      lastWord = src.slice(i, j); lastSig = 'a'; i = j; continue;
    }
    if (/[0-9]/.test(c)) { let j = i + 1; while (j < n && /[\w.]/.test(src[j])) j++; lastSig = '0'; lastWord = ''; i = j; continue; }
    if (!/\s/.test(c)) { lastSig = c; lastWord = ''; }
    i++;
  }
  return out.join('');
}

function matchClose(m, openIdx, open, close) {
  let depth = 0;
  for (let i = openIdx; i < m.length; i++) {
    const c = m[i];
    if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}

/** Does it parse? ESM syntax is stripped first because vm.Script only knows scripts. Best-effort, used as a guard only. */
export function parses(code) {
  const stripped = code
    .replace(/^#!.*/, '')
    .replace(/\bimport\s*\.\s*meta\b/g, '({})')
    .replace(/^\s*import\s+(?:[\w$*{}\s,]+?\s+from\s+)?['"][^'"\n]+['"]\s*(?:assert\s*\{[^}]*\}|with\s*\{[^}]*\})?\s*;?/gm, '')
    .replace(/^\s*export\s+(?:\*\s+(?:as\s+[\w$]+\s+)?from\s+['"][^'"\n]+['"]\s*;?|\{[^}]*\}(?:\s*from\s+['"][^'"\n]+['"])?\s*;?)/gm, '')
    .replace(/^\s*export\s+default\s+/gm, 'void ')
    .replace(/^\s*export\s+/gm, '');
  try { new Script(stripped); return true; } catch { return false; }
}

const lineStarts = (src) => { const a = [0]; for (let i = 0; i < src.length; i++) if (src[i] === '\n') a.push(i + 1); return a; };
const lineOf = (starts, idx) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= idx) lo = mid; else hi = mid - 1; } return lo + 1; };
const SIMPLE_PARAMS = /^\(?\s*(?:[A-Za-z_$][\w$]*\s*(?:,\s*[A-Za-z_$][\w$]*\s*)*)?\)?$/;

/**
 * @param {string} src
 * @param {string} file  project-relative path, forward slashes (becomes the span's `file`)
 * @returns {{code: string, functions: {name: string, line: number, endLine: number}[], skipped: {reason: string, line?: number, name?: string}[], whole?: string}}
 */
export function instrument(src, file) {
  const skipped = [];
  if (!/\.(m?js|cjs)$/i.test(file)) return { code: src, functions: [], skipped: [], whole: `${file.split('.').pop()} files are not instrumented (JavaScript only)` };
  if (src.includes('__eib') || src.length > 1_500_000) return { code: src, functions: [], skipped: [], whole: src.includes('__eib') ? 'already instrumented' : 'file too large' };
  if (!parses(src)) return { code: src, functions: [], skipped: [], whole: 'the file did not pass the pre-instrumentation syntax check (it may use syntax the check does not know); left unchanged, its functions will not appear in traces' };
  const m = mask(src);
  const starts = lineStarts(src);
  const found = new Map(); // openBrace index -> candidate
  const add = (c) => {
    if (found.has(c.open)) return;
    const close = matchClose(m, c.open, '{', '}');
    if (close < 0) return;
    if (m.slice(c.open + 1, close).trim() === '') { skipped.push({ reason: 'empty body', line: c.line, name: c.name }); return; }
    found.set(c.open, { ...c, close });
  };

  // 1. function declarations and expressions
  for (const x of m.matchAll(/(?<![\w$.])(async\s+)?function\s*(\*)?\s*([A-Za-z_$][\w$]*)?\s*\(/g)) {
    const line = lineOf(starts, x.index);
    if (x[2]) { skipped.push({ reason: 'generator', line, name: x[3] }); continue; }
    const po = x.index + x[0].length - 1;
    const pc = matchClose(m, po, '(', ')');
    if (pc < 0) continue;
    const brace = /^\s*\{/.exec(m.slice(pc + 1, pc + 200));
    if (!brace) continue;
    let name = x[3];
    if (!name) { const before = /([A-Za-z_$][\w$.]*)\s*[:=]\s*$/.exec(m.slice(Math.max(0, x.index - 80), x.index)); name = before ? before[1].split('.').pop() : null; }
    if (!name) { skipped.push({ reason: 'anonymous function expression', line }); continue; }
    add({ name, open: pc + 1 + brace[0].length - 1, async: !!x[1], arrow: false, line });
  }

  // 2. arrow functions with a block body: named by assignment, or route callbacks
  for (const x of m.matchAll(/(async\s+)?(\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g)) {
    const line = lineOf(starts, x.index);
    const open = x.index + x[0].length - 1;
    const before = m.slice(Math.max(0, x.index - 160), x.index);
    let name = null;
    const asg = /(?:^|[\s;,{}(])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*([:=])\s*$/.exec(before);
    if (asg && !KEYWORDS.has(asg[1])) {
      const head = before.slice(0, asg.index + asg[0].length - asg[0].trimStart().length).trimEnd();
      const prevCh = head.slice(-1);
      const prevWord = /([A-Za-z_$][\w$]*)$/.exec(head)?.[1];
      // `x = () => {}` is a definition only at a statement boundary or after const/let/var. After `(` or `,` it is a
      // default parameter (`function f(log = () => {})`). `name: () => {}` is an object property and always counts.
      const statement = prevCh === '' || prevCh === ';' || prevCh === '{' || prevCh === '}' || /^(const|let|var|export|static)$/.test(prevWord || '');
      if (asg[2] === ':' || statement) name = asg[1].split('.').pop();
    }
    if (!name) {
      // router.post('/api/x', async (req, res) => {   (the string literal was masked, so read the ORIGINAL text)
      const origBefore = src.slice(Math.max(0, x.index - 160), x.index);
      const route = /\.\s*([a-z]+)\s*\(\s*(['"`])(\/[^'"`]*)\2\s*,\s*(?:[A-Za-z_$][\w$.]*\s*,\s*)*$/.exec(origBefore);
      if (route && HTTP_VERBS.has(route[1])) name = `${route[1].toUpperCase()} ${route[3]}`;
    }
    if (!name) { skipped.push({ reason: 'anonymous inline callback', line }); continue; }
    const params = x[2];
    add({ name, open, async: !!x[1], arrow: true, line, params: SIMPLE_PARAMS.test(params) ? params.replace(/[()\s]/g, '') : null });
  }

  // 3. class and object methods
  for (const x of m.matchAll(/(?<=^|[\s;{},])((?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?)([A-Za-z_$][\w$]*)\s*\(/gm)) {
    const name = x[2];
    const line = lineOf(starts, x.index);
    if (KEYWORDS.has(name)) continue;
    if (/\*\s*$/.test(m.slice(Math.max(0, x.index - 6), x.index + x[1].length))) continue; // `function* name` / `*name() {}`: generators are never wrapped
    const prevWord = /([A-Za-z_$][\w$]*)\s*$/.exec(m.slice(Math.max(0, x.index - 40), x.index));
    if (prevWord && /^(function|class|new|return|typeof|await|extends|else|do|in|of|case|throw|delete|void)$/.test(prevWord[1])) continue;
    const po = x.index + x[0].length - 1;
    const pc = matchClose(m, po, '(', ')');
    if (pc < 0) continue;
    const brace = /^\s*\{/.exec(m.slice(pc + 1, pc + 200));
    if (!brace) continue;
    if (name === 'constructor') { skipped.push({ reason: 'constructor', line, name }); continue; }
    add({ name, open: pc + 1 + brace[0].length - 1, async: /async/.test(x[1]), arrow: false, line });
  }

  const cands = [...found.values()].sort((a, b) => a.open - b.open);
  if (!cands.length) return { code: src, functions: [], skipped };
  // Every edit is positioned against the ORIGINAL text and applied from the end, so nested functions cannot shift each other.
  const edits = [];
  const functions = [];
  for (const c of cands) {
    const info = JSON.stringify([c.name, file, c.line]);
    const args = c.arrow ? (c.params ? `[${c.params}]` : 'undefined') : 'arguments';
    // A 'use strict' directive must stay first in the OUTER body, or the function would silently stop being strict.
    const prologue = /^(?:\s*(['"])use strict\1\s*;?)+/.exec(src.slice(c.open + 1, c.close));
    edits.push({ at: c.open + 1 + (prologue ? prologue[0].length : 0), text: `return ((__f)=>globalThis.__eib?globalThis.__eib.run(${info},__f,${args}):__f())(${c.async ? 'async ' : ''}()=>{` });
    edits.push({ at: c.close, text: '});' });
    functions.push({ name: c.name, line: c.line, endLine: lineOf(starts, c.close) });
  }
  edits.sort((a, b) => b.at - a.at);
  let out = src;
  for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.at);
  if (!parses(out)) return { code: src, functions: [], skipped, whole: 'instrumenting this file produced code that does not parse; it was left unchanged (please report this file)' };
  return { code: out, functions, skipped };
}
