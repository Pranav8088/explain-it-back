import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { stopEngine } from '../../src/engine/index.js';
import { buildCase, caseToMarkdown } from '../../src/investigate/case.js';
import { createExplainHandler } from '../../server/explain-server.js';

const T = 'a'.repeat(32); const T2 = 'b'.repeat(32);
const sid = (n) => n.toString(16).padStart(16, '0');
const sp = (o) => ({ type: 'span', traceId: T, kind: 'function', source: 'node', outcome: 'ok', t0: 1_800_000_000_000, durMs: 1, ...o });
const obj = (keys) => ({ t: 'object', n: keys.length, keys });
let tick = 0;
const fn = (id, parent, name, args, extra = {}) => sp({ spanId: sid(id), parentId: parent ? sid(parent) : undefined, name, fn: name, file: `src/${name}.js`, line: 3, t0: 1_800_000_000_000 + (++tick), args, ...extra });
const trace = (spans, name = 'POST /login') => ({ traceId: spans[0].traceId, name, t0: 1_800_000_000_000, durMs: 40, spansFlat: spans });
const root = (t = T, extra = {}) => sp({ traceId: t, spanId: sid(1), kind: 'http.server', name: 'POST /login', durMs: 40, attrs: { 'http.status': 200 }, ...extra });

// A real tracepoint signal: the same variable is captured twice under one root and its type changes in the second hit.
const lp = (id, parent, f, captures) => sp({ kind: 'logpoint', spanId: sid(id), parentId: sid(parent), name: `logpoint src/${f}.js:3`, fn: f, file: `src/${f}.js`, line: 3, t0: 1_800_000_000_000 + (++tick), durMs: 0, attrs: { captures } });
const had = { email: { t: 'string', n: 12, redacted: true } };
const lost = { email: { t: 'undefined', redacted: true } };
const dropped = () => [root(), fn(2, 1, 'authenticate'), lp(4, 2, 'authenticate', had), fn(3, 2, 'lookupUser'), lp(5, 3, 'lookupUser', lost)];
const droppedAndFailed = () => [root(T, { attrs: { 'http.status': 500 }, outcome: 'error' }), fn(2, 1, 'authenticate', undefined, { outcome: 'error' }), lp(4, 2, 'authenticate', had), fn(3, 2, 'lookupUser', undefined, { outcome: 'error' }), lp(5, 3, 'lookupUser', lost), fn(6, 3, 'save', undefined, { outcome: 'error', error: { name: 'TypeError', message: 'cannot read email', file: 'src/save.js', line: 9 } })];
const failedOnly = () => [root(T, { outcome: 'error', attrs: { 'http.status': 500 } }), fn(2, 1, 'charge', [{ t: 'number' }], { outcome: 'error', error: { name: 'RangeError', message: 'bad amount' } })];
const slowOnly = () => [root(T, { durMs: 400 }), sp({ spanId: sid(2), parentId: sid(1), name: 'heavy', fn: 'heavy', file: 'src/heavy.js', line: 4, durMs: 350 })];
const healthy = () => [root(), fn(2, 1, 'ping', [obj(['a'])]), fn(3, 2, 'pong', [obj(['a'])])];

test('ranking: failed step with a nearby divergence beats divergence beats error beats slow beats nothing', () => {
  const v = (s) => buildCase({ trace: trace(s) });
  const a = v(droppedAndFailed()); const b = v(dropped()); const c = v(failedOnly()); const d = v(slowOnly()); const e = v(healthy());
  assert.equal(a.verdict.confidence, 'high'); assert.match(a.verdict.headline, /failed with TypeError/); assert.match(a.verdict.headline, /`email`/);
  assert.equal(b.verdict.confidence, 'medium'); assert.equal(b.verdict.label, 'inferred'); assert.doesNotMatch(b.verdict.headline, /failed/);
  assert.equal(c.verdict.confidence, 'medium'); assert.equal(c.verdict.label, 'observed'); assert.match(c.verdict.headline, /charge.*RangeError/);
  assert.equal(d.verdict.confidence, 'low'); assert.match(d.verdict.headline, /^Nothing failed\. `heavy`/);
  assert.equal(e.verdict.headline, 'No problem found in what was recorded.'); assert.equal(e.where, null);
});

test('wording and location: plain sentence, clickable where, evidence rows point at spans', () => {
  const c = buildCase({ trace: trace(dropped()) });
  assert.match(c.verdict.headline, /^the variable `email` changed type between `authenticate` and `lookupUser`: it was a text value, now it is undefined\.$/i);
  assert.deepEqual({ file: c.where.file, line: c.where.line, fn: c.where.fn, spanId: c.where.spanId }, { file: 'src/lookupUser.js', line: 3, fn: 'lookupUser', spanId: sid(5) });
  assert.ok(c.evidence.some((x) => x.kind === 'divergence' && x.spanId === sid(5) && x.label === 'observed'));
  assert.ok(c.whatHappened.length >= 1 && c.whatHappened.length <= 5);
  assert.ok(c.nextSteps.some((s) => /src\/lookupUser\.js:3/.test(s)));
  const f = buildCase({ trace: trace(droppedAndFailed()) });
  assert.ok(f.evidence.some((x) => x.kind === 'error' && x.spanId === sid(6)));
  assert.ok(f.evidence.some((x) => x.kind === 'status'));
  assert.equal(f.where.spanId, sid(5));
});

test('gaps are never hidden: no shapes, no earlier run, one run only; healthy run keeps its gaps', () => {
  const plain = [root(), fn(2, 1, 'ping', undefined), fn(3, 2, 'pong', undefined)];
  const c = buildCase({ trace: trace(plain) });
  assert.equal(c.verdict.headline, 'No problem found in what was recorded.');
  assert.ok(c.gaps.some((g) => /shapes were not recorded/.test(g)));
  assert.ok(c.gaps.some((g) => /not compared with an earlier run/.test(g)));
  assert.ok(c.gaps.some((g) => /one run/i.test(g)));
  const withBase = buildCase({ trace: trace(healthy()), base: trace(healthy().map((s) => ({ ...s, traceId: T2 })), 'POST /login') });
  assert.ok(!withBase.gaps.some((g) => /not compared/.test(g)));
});

test('comparison with an earlier run: new error and slower steps become evidence', () => {
  const base = trace(healthy().map((s) => ({ ...s, traceId: T2 })));
  const c = buildCase({ trace: trace(failedOnly()), base });
  assert.ok(c.evidence.some((e) => e.kind === 'error' && /charge/.test(e.text)));
  const slow = buildCase({ trace: trace([root(T, { durMs: 400 }), sp({ spanId: sid(2), parentId: sid(1), name: 'pong', fn: 'pong', file: 'src/pong.js', line: 1, durMs: 350 })]), base: trace([root(T2, { durMs: 40 }), sp({ traceId: T2, spanId: sid(2), parentId: sid(1), name: 'pong', fn: 'pong', file: 'src/pong.js', line: 1, durMs: 10 })]) });
  assert.ok(slow.evidence.some((e) => e.kind === 'slow'));
});

test('secrets and personal data never appear; output is deterministic and makes no network or AI call', async () => {
  const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const spans = [root(), fn(2, 1, 'authenticate', [obj(['email'])], { outcome: 'error', error: { name: 'Error', message: `bad key ${secret} for bob@example.com` } })];
  const real = globalThis.fetch; let calls = 0; globalThis.fetch = () => { calls++; throw new Error('no network'); };
  try {
    const one = JSON.stringify(buildCase({ trace: trace(spans) })); const two = JSON.stringify(buildCase({ trace: trace(spans) }));
    assert.equal(one, two, 'same recording, same case');
    assert.ok(!one.includes(secret) && !one.includes('bob@example.com'));
    const md = caseToMarkdown(buildCase({ trace: trace(spans) }));
    assert.ok(!md.includes(secret) && !md.includes('bob@example.com') && md.includes('# Case file'));
  } finally { globalThis.fetch = real; }
  assert.equal(calls, 0);
});

test('junk input does not throw', () => {
  assert.equal(buildCase().verdict.headline, 'No problem found in what was recorded.');
  assert.doesNotThrow(() => buildCase({ trace: { spansFlat: [null, 7, { spanId: 'x' }] } }));
});

async function withServer(opts, fn2) {
  const handler = createExplainHandler({ index: { files: [], symbols: [], edges: [] }, dev: 'open', knowledge: false, perMinute: 0, traceDb: false, ...opts });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/explain/${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { await fn2(call); } finally { server.close(); handler.close?.(); }
}

test('route investigate/case: dev access, validation, case + markdown, base, method and rate limit', async () => {
  await withServer({}, async (call) => {
    await call('POST', 'trace/ingest', { events: [...droppedAndFailed(), ...healthy().map((s) => ({ ...s, traceId: T2, spanId: s.spanId, t0: s.t0 }))] });
    const r = await call('GET', `investigate/case?id=${T}&base=${T2}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.case.traceId, T); assert.equal(r.json.case.verdict.confidence, 'high');
    assert.match(r.json.markdown, /^# Case file/);
    assert.equal((await call('GET', 'investigate/case?id=nothex')).status, 400);
    assert.equal((await call('GET', `investigate/case?id=${'c'.repeat(32)}`)).status, 404);
    assert.equal((await call('GET', `investigate/case?id=${T}&base=${'c'.repeat(32)}`)).status, 404);
    assert.equal((await call('POST', `investigate/case?id=${T}`, {})).status, 405);
  });
  await withServer({ dev: 'off' }, async (call) => assert.equal((await call('GET', `investigate/case?id=${T}`)).status, 403));
  await withServer({}, async (call) => {
    let last = 0;
    for (let i = 0; i < 1210 && last !== 429; i++) last = (await call('GET', 'investigate/case?id=nothex')).status;
    assert.equal(last, 429);
  });
  await stopEngine();
});

test('shape wording: class name, at most 3 keys, plain scalars, sensitive values type-only', async () => {
  const { shapeWords } = await import('../../src/investigate/case.js');
  assert.equal(shapeWords({ t: 'object', n: 9, keys: ['_events', '_readableState', 'socket'], class: 'IncomingMessage' }), 'an IncomingMessage object');
  assert.equal(shapeWords({ t: 'object', n: 2, keys: ['a', 'b'], class: 'Object' }), 'an object with a, b');
  assert.equal(shapeWords({ t: 'object', n: 8, keys: ['id', 'name', 'role', 'x', 'y'] }), 'an object with id, name, role and 5 more');
  assert.equal(shapeWords({ t: 'object', n: 0, keys: [] }), 'an object');
  assert.equal(shapeWords({ t: 'string', n: 12 }), 'a text value');
  assert.equal(shapeWords({ t: 'string', n: 8, redacted: true }), 'a text value');
  assert.equal(shapeWords({ t: 'number' }), 'a number');
  assert.equal(shapeWords({ t: 'array', n: 4 }), 'a list of 4');
  const c = buildCase({ trace: trace([root(), fn(2, 1, 'a'), lp(4, 2, 'a', { req: { t: 'object', n: 9, keys: ['_events', 'socket'], class: 'IncomingMessage' } }), fn(3, 2, 'b'), lp(5, 3, 'b', { req: { t: 'string', n: 5 } })]) });
  assert.match(c.verdict.headline, /an IncomingMessage object.*a text value/);
  assert.doesNotMatch(JSON.stringify(c) + caseToMarkdown(c), /_events|string\(|\(5\)/);
});

test('negative: a controller (req, res) calling a service (email, password) is not a divergence', () => {
  const spans = [root(), fn(2, 1, 'loginController', [obj(['body', 'headers']), obj(['status', 'json'])]), fn(3, 2, 'loginService', [{ t: 'string', n: 12 }, { t: 'string', n: 8, redacted: true }])];
  const c = buildCase({ trace: trace(spans) });
  assert.equal(c.verdict.headline, 'No problem found in what was recorded.');
  assert.equal(c.evidence.filter((e) => e.kind === 'divergence').length, 0);
});
