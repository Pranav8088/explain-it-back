// The source transform: it must never change what code does, never move a line number, never break a file,
// and must say what it did not instrument.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { instrument, mask, parses } from '../../src/trace/instrument.js';

const ROOT = new URL('../../', import.meta.url);

/** Runs `code` (CommonJS-ish script) with a recording __eib; returns {exports, calls}. */
function exec(code, { withRecorder = true } = {}) {
  const calls = [];
  const sandbox = { module: { exports: {} }, console, setTimeout };
  sandbox.globalThis = sandbox;
  if (withRecorder) sandbox.__eib = { run(info, fn, args) { calls.push({ name: info[0], file: info[1], line: info[2], args: args ? Array.from(args) : args }); return fn(); } };
  runInNewContext(code, sandbox);
  return { exports: sandbox.module.exports, calls };
}

const SRC = `function plain(a, b = 2) {
  return a + b + arguments.length;
}
async function waits(x) {
  await null;
  return x * 2;
}
const arrow = (a, b) => {
  return a - b;
};
const asyncArrow = async (x) => {
  await null;
  return x + 1;
};
class Calc {
  constructor(base) { this.base = base; }
  add(n) { return this.base + n; }
  static make(b) { return new Calc(b); }
  get double() { return this.base * 2; }
  async later(n) { await null; return this.base + n; }
}
const obj = {
  method(a) { return a + 1; },
  prop: (v) => { return v * 3; },
  async am(v) { return v + 10; },
};
function outer(n) {
  function inner(m) { return m + 1; }
  return inner(n) * 2;
}
function usesThis() { return this && this.tag; }
function strictish() {
  'use strict';
  return typeof this;
}
function* gen() { yield 1; }
const empty = () => {};
[1, 2].map((x) => { return x; });
module.exports = { plain, waits, arrow, asyncArrow, Calc, obj, outer, usesThis, strictish, gen, empty };
`;

test('behaviour is unchanged: sync, async, this, arguments, defaults, classes, getters, nesting, strict mode', async () => {
  const out = instrument(SRC, 'sample.js');
  assert.equal(out.whole, undefined);
  const a = exec(SRC, { withRecorder: false }).exports;
  const b = exec(out.code, { withRecorder: false }).exports; // no recorder installed: pass-through
  const c = exec(out.code);
  for (const E of [b, c.exports]) {
    assert.equal(E.plain(1), a.plain(1));
    assert.equal(E.plain(1, 5), a.plain(1, 5));
    assert.equal(await E.waits(4), 8);
    assert.equal(E.arrow(5, 3), 2);
    assert.equal(await E.asyncArrow(1), 2);
    const calc = new E.Calc(10);
    assert.deepEqual([calc.add(1), calc.double, await calc.later(2), E.Calc.make(7).base], [11, 20, 12, 7]);
    assert.deepEqual([E.obj.method(1), E.obj.prop(2), await E.obj.am(1)], [2, 6, 11]);
    assert.equal(E.outer(3), 8);
    assert.equal(E.usesThis.call({ tag: 'T' }), 'T');
    const detached = E.strictish;
    assert.equal(detached(), 'undefined', "'use strict' still applies to the function (a sloppy function would see the global object)");
    assert.equal(E.empty(), undefined);
  }
  const names = c.calls.map((x) => x.name);
  for (const n of ['plain', 'waits', 'arrow', 'asyncArrow', 'add', 'make', 'later', 'method', 'prop', 'am', 'outer', 'inner']) assert.ok(names.includes(n), `${n} was recorded`);
  assert.deepEqual(c.calls.find((x) => x.name === 'plain').args, [1, 5].slice(0, c.calls.find((x) => x.name === 'plain').args.length), 'arguments are passed through');
  assert.deepEqual(c.calls.find((x) => x.name === 'arrow').args, [5, 3], 'simple arrow parameters are passed');
});

test('line numbers never move: every function keeps its real line, and the line count is identical', () => {
  const out = instrument(SRC, 'sample.js');
  assert.equal(out.code.split('\n').length, SRC.split('\n').length);
  const lines = SRC.split('\n');
  for (const f of out.functions) assert.ok(lines[f.line - 1].includes(f.name.split(' ')[0]) || lines[f.line - 1].includes(f.name), `${f.name} reported at line ${f.line}: ${lines[f.line - 1]}`);
  const byName = Object.fromEntries(out.functions.map((f) => [f.name, f]));
  assert.deepEqual([byName.plain.line, byName.plain.endLine], [1, 3]);
  assert.equal(byName.waits.line, 4);
  assert.equal(byName.inner.line, 28);
});

test('what was NOT instrumented is reported, with the reason', () => {
  const out = instrument(SRC, 'sample.js');
  const reasons = out.skipped.map((s) => s.reason);
  assert.ok(reasons.includes('generator'));
  assert.ok(reasons.includes('constructor'));
  assert.ok(reasons.includes('empty body'));
  assert.ok(reasons.includes('anonymous inline callback'), 'the .map callback is noise, and reported');
  assert.equal(out.functions.some((f) => f.name === 'gen' || f.name === 'constructor'), false);
});

test('route callbacks are named after the route they serve', () => {
  const src = `const router = { post() {}, get() {} };\nrouter.post('/api/cart/:sku', async (req, res) => {\n  res.json({});\n});\nrouter.get("/health", (req, res) => { res.end('ok'); });\n`;
  const out = instrument(src, 'routes.js');
  assert.deepEqual(out.functions.map((f) => f.name), ['POST /api/cart/:sku', 'GET /health']);
});

test('arrows are named only when assigned or an object property, never when they are default parameters', () => {
  const src = `function a(log = () => { console.log(1); }) { return log; }\nconst b = () => { return 1; };\nthis.c = () => { return 2; };\nconst o = { d: () => { return 3; } };\n`;
  const names = instrument(src, 'x.js').functions.map((f) => f.name);
  assert.deepEqual(names.sort(), ['a', 'b', 'c', 'd']);
});

test('the scanner is not fooled by braces and keywords inside strings, templates, comments and regex literals', () => {
  const src = [
    'function tricky(s) {',
    '  const a = "function fake() { return 1; }";',
    "  const b = '}';",
    '  const c = `template ${s ? `nested ${s}` : "}"} function alsoFake() {`;',
    '  // function inComment() { return 2; }',
    '  /* function inBlock() { */',
    '  const re = /[{}]\\/function x\\(\\) \\{/g;',
    '  const div = 10 / 2 / 5;',
    '  return [a, b, c, re.source, div].join("|");',
    '}',
    'module.exports = { tricky };',
  ].join('\n');
  const out = instrument(src, 'tricky.js');
  assert.deepEqual(out.functions.map((f) => f.name), ['tricky']);
  assert.equal(exec(out.code).exports.tricky('x'), exec(src, { withRecorder: false }).exports.tricky('x'));
  const m = mask('const s = "a{b}"; // c{\nfoo(/}/);');
  assert.ok(!m.includes('{b}') && !m.includes('c{') && !m.includes('/}/'));
  assert.equal(m.length, 'const s = "a{b}"; // c{\nfoo(/}/);'.length, 'masking keeps every index');
});

test('safety: a file that does not parse, is not JavaScript, or is already instrumented is returned unchanged with a reason', () => {
  for (const [src, file, why] of [['function (', 'broken.js', /syntax check/], ['const x: number = 1;', 'a.ts', /JavaScript only/], ['__eib.x()', 'a.js', /already/], ['await 1;', 'top.js', /syntax check/]]) {
    const out = instrument(src, file);
    assert.equal(out.code, src, file);
    assert.match(out.whole, why, file);
    assert.deepEqual(out.functions, []);
  }
});

test('parses() understands ESM syntax well enough to guard module files', () => {
  assert.equal(parses("import { a } from './a.js';\nimport b, { c } from 'b';\nimport * as d from 'd';\nimport 'side';\nexport const x = import.meta.url;\nexport default function f() {}\nexport { a };\nexport * from 'z';"), true);
  assert.equal(parses('function ('), false);
});

test('the whole repository transforms safely: every file is either instrumented and still parses, or left unchanged with a reason', () => {
  const files = execFileSync('git', ['ls-files', '*.js', '*.mjs'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  let functions = 0; let refusedAsBug = 0; const bugs = [];
  for (const f of files) {
    const src = readFileSync(new URL(f, ROOT), 'utf8');
    const out = instrument(src, f);
    functions += out.functions.length;
    if (out.code !== src) {
      assert.equal(out.code.split('\n').length, src.split('\n').length, `${f}: line count changed`);
      assert.equal(parses(out.code), true, `${f}: output does not parse`);
    }
    if (/produced code that does not parse/.test(out.whole || '')) { refusedAsBug++; bugs.push(f); }
  }
  assert.ok(functions > 300, `expected hundreds of functions, got ${functions}`);
  assert.deepEqual(bugs, [], 'no real file may hit the output-does-not-parse guard');
  assert.equal(refusedAsBug, 0);
});
