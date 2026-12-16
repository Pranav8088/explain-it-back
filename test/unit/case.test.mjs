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

const dropped = () => [root(), fn(2, 1, 'authenticate', [obj(['email', 'password'])]), fn(3, 2, 'lookupUser', [obj(['password'])])];
const droppedAndFailed = () => [root(T, { attrs: { 'http.status': 500 }, outcome: 'error' }), fn(2, 1, 'authenticate', [obj(['email', 'password'])], { outcome: 'error' }), fn(3, 2, 'lookupUser', [obj(['password'])], { outcome: 'error', error: { name: 'TypeError', message: 'cannot read email', file: 'src/lookupUser.js', line: 9 } })];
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
  assert.equal(c.verdict.headline, '`authenticate` had `email` in argument 1, but `lookupUser` got it without it.');
  assert.deepEqual({ file: c.where.file, line: c.where.line, fn: c.where.fn, spanId: c.where.spanId }, { file: 'src/lookupUser.js', line: 3, fn: 'lookupUser', spanId: sid(3) });
  assert.ok(c.evidence.some((x) => x.kind === 'divergence' && x.spanId === sid(3) && x.label === 'observed'));
  assert.ok(c.whatHappened.length >= 1 && c.whatHappened.length <= 5);
  assert.ok(c.nextSteps.some((s) => /src\/lookupUser\.js:3/.test(s)));
  const f = buildCase({ trace: trace(droppedAndFailed()) });
  assert.ok(f.evidence.some((x) => x.kind === 'error' && x.spanId === sid(3)));
  assert.ok(f.evidence.some((x) => x.kind === 'status'));
  assert.equal(f.where.spanId, sid(3));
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
