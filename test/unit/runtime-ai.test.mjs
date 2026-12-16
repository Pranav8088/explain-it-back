import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { stopEngine } from '../../src/engine/index.js';
import { analyzeSpans, analyzeSpansJs, diffSpans, diffSpansJs } from '../../src/engine/runtime.js';
import { adaptiveCapture, explainRunPrompt, suspectsFromAnalysis, MAX_LOGPOINTS } from '../../src/investigate/runtime-ai.js';
import { buildRuntimeEvidence } from '../../src/harness/runtime-evidence.js';
import { createTraceStore } from '../../src/trace/store.js';
import { createExplainHandler } from '../../server/explain-server.js';

const T = 'a'.repeat(32); const T2 = 'b'.repeat(32);
const sid = (n) => n.toString(16).padStart(16, '0');
const sp = (o) => ({ type: 'span', traceId: T, kind: 'function', source: 'node', outcome: 'ok', t0: 1_800_000_000_000, durMs: 1, ...o });
const run = (t, slowMs, extra = []) => [
  sp({ traceId: t, spanId: sid(1), kind: 'http.server', name: 'GET /a', durMs: 100, attrs: { 'http.status': 200 } }),
  sp({ traceId: t, spanId: sid(2), parentId: sid(1), name: 'load', file: 'src/a.js', line: 4, durMs: slowMs }),
  sp({ traceId: t, spanId: sid(3), parentId: sid(1), name: 'fast', file: 'src/b.js', line: 2, durMs: 5 }),
  ...extra,
];

test('analyze (JS fallback): methods, self time, hot, critical path, stats follow the contract', () => {
  const r = analyzeSpansJs(run(T, 80));
  assert.deepEqual(r.stats, { spans: 3, traces: 1, errors: 0, rootMs: 100, skipped: 0 });
  const load = r.methods.find((m) => m.name === 'load');
  assert.deepEqual({ key: load.key, file: load.file, line: load.line, calls: load.calls, totalMs: load.totalMs, selfMs: load.selfMs, maxMs: load.maxMs, avgMs: load.avgMs, errors: load.errors }, { key: 'src/a.js#load', file: 'src/a.js', line: 4, calls: 1, totalMs: 80, selfMs: 80, maxMs: 80, avgMs: 80, errors: 0 });
  assert.equal(r.methods.find((m) => m.name === 'GET /a').selfMs, 15, 'self = total minus children');
  assert.equal(r.methods.find((m) => m.name === 'GET /a').file, null);
  assert.equal(r.hot[0], 'src/a.js#load');
  assert.deepEqual(r.criticalPath, [sid(1), sid(2)]);
  assert.ok(r.anomalies.some((a) => a.kind === 'slow' && a.key === 'src/a.js#load' && a.spanId === sid(2)));
});

test('analyze: errors, outliers, orphans and junk input', () => {
  const spans = [
    ...run(T, 10, [sp({ spanId: sid(4), parentId: sid(2), name: 'boom', file: 'src/c.js', line: 1, outcome: 'error', error: { name: 'TypeError', message: 'x' } }), sp({ spanId: sid(5), parentId: sid(99), name: 'lost' })]),
    ...[10, 11, 12, 13].map((n) => sp({ spanId: sid(n), parentId: sid(1), name: 'loop', file: 'src/d.js', line: 1, durMs: n === 13 ? 60 : 5 })),
    null, { name: 'bad' },
  ];
  const r = analyzeSpansJs(spans);
  assert.equal(r.stats.skipped, 2);
  assert.equal(r.stats.errors, 1);
  const kinds = (k) => r.anomalies.filter((a) => a.kind === k);
  assert.equal(kinds('error')[0].key, 'src/c.js#boom');
  assert.equal(kinds('outlier')[0].spanId, sid(13));
  assert.equal(kinds('orphan')[0].spanId, sid(5));
  assert.deepEqual(analyzeSpansJs(null).methods, []);
});

test('diff (JS fallback): added, missing, slower, new errors, status changes', () => {
  const base = run(T, 20, [sp({ spanId: sid(6), parentId: sid(1), name: 'gone', file: 'src/g.js', line: 1 })]);
  const other = [
    sp({ traceId: T2, spanId: sid(1), kind: 'http.server', name: 'GET /a', durMs: 300, attrs: { 'http.status': 500 }, outcome: 'error', error: { name: 'Error', message: 'bad' } }),
    sp({ traceId: T2, spanId: sid(2), parentId: sid(1), name: 'load', file: 'src/a.js', line: 4, durMs: 200 }),
    sp({ traceId: T2, spanId: sid(3), parentId: sid(1), name: 'fast', file: 'src/b.js', line: 2, durMs: 5 }),
    sp({ traceId: T2, spanId: sid(7), parentId: sid(1), name: 'fresh', file: 'src/n.js', line: 1 }),
  ];
  const d = diffSpansJs(base, other);
  assert.deepEqual(d.added, ['src/n.js#fresh']);
  assert.deepEqual(d.missing, ['src/g.js#gone']);
  // Own time summed per method (the same rule as the Rust engine): the request itself got no slower of its own, its child did.
  assert.deepEqual(d.slower.map((s) => [s.key, s.baseMs, s.otherMs, s.ratio]), [['src/a.js#load', 20, 200, 10]]);
  assert.deepEqual(d.newErrors, [{ key: 'GET /a', error: 'Error: bad' }]);
  assert.deepEqual(d.statusChanges, [{ key: 'GET /a', base: 200, other: 500 }]);
});

test('wrappers fall back to JavaScript and say so', async () => {
  const a = await analyzeSpans(run(T, 50), { client: null });
  assert.equal(a.via, 'js'); assert.equal(a.analysis.stats.spans, 3);
  const d = await diffSpans(run(T, 10), run(T2, 50), { client: null });
  assert.equal(d.via, 'js'); assert.equal(d.diff.slower[0].key, 'src/a.js#load');
  const crashed = { request: async () => { const { EngineError } = await import('../../src/engine/index.js'); throw new EngineError('gone', { kind: 'crashed' }); } };
  assert.equal((await analyzeSpans(run(T, 50), { client: crashed })).via, 'js');
  const old = { request: async () => { const { EngineError } = await import('../../src/engine/index.js'); throw new EngineError('unknown method "runtime.analyze"', { kind: 'remote', code: 'unknown_method' }); } };
  assert.equal((await analyzeSpans(run(T, 50), { client: old })).via, 'js');
  const ok = { request: async (m) => ({ methods: [], hot: [], criticalPath: [], anomalies: [], stats: { spans: 0, traces: 0, errors: 0, rootMs: 0, skipped: 0 }, m }) };
  assert.equal((await analyzeSpans([], { client: ok })).via, 'rust');
});

test('adaptiveCapture: only suspects, never lowers, max 5, project files only', () => {
  const m = (i, file) => ({ key: `${file}#f${i}`, name: `f${i}`, file, line: i + 1 });
  const files = ['src/a.js', 'node_modules/x/i.js', '/etc/passwd', 'C:/x/y.js', '../out.js', null];
  const methods = [...files.map((f, i) => m(i, f)), ...Array.from({ length: 9 }, (_, i) => m(20 + i, `src/p${i}.js`))];
  const anomalies = methods.map((x) => ({ spanId: sid(1), key: x.key, kind: 'error', reason: 'r', score: 1 }));
  const d = adaptiveCapture({ methods, anomalies }, { level: 'basic', names: { 'src/a.js#f0': ['userId', 'password', 'bad name', 'ok'] } });
  assert.equal(d.logpoints.length, MAX_LOGPOINTS);
  assert.equal(d.level, 'detailed');
  assert.ok(d.logpoints.every((l) => /^src\//.test(l.file)));
  assert.deepEqual(d.logpoints[0].capture, ['userId', 'ok']);
  assert.equal(adaptiveCapture({ methods, anomalies }, { level: 'values' }).level, 'values', 'never lowered');
  const none = adaptiveCapture({ methods, anomalies: [{ key: methods[0].key, kind: 'orphan', score: 0.1 }] }, { level: 'basic', sampleRate: 0.2 });
  assert.deepEqual(none, { level: 'basic', sampleRate: 0.2, logpoints: [] });
  assert.equal(adaptiveCapture(null).logpoints.length, 0);
});

test('suspects and prompt: labelled and layered', () => {
  const a = analyzeSpansJs(run(T, 80, [sp({ spanId: sid(4), parentId: sid(2), name: 'boom', file: 'src/c.js', line: 1, outcome: 'error', error: { name: 'TypeError', message: 'x' } })]));
  const d = diffSpansJs(run(T, 10), run(T2, 80));
  const s = suspectsFromAnalysis(a, d);
  assert.ok(s.some((x) => x.key === 'src/c.js#boom' && x.label === 'observed'));
  assert.ok(s.every((x) => ['observed', 'inferred'].includes(x.label) && x.reason));
  const p = explainRunPrompt({ analysis: a, diff: d });
  for (const w of ['Simple explanation', 'How it ran', 'Technical details', 'what to change', '[runtime]', '[code]', '[inferred]', 'src/c.js#boom']) assert.ok(p.includes(w), w);
});

test('evidence: <runtime_analysis> cites [R#], compares with the previous run, and keeps secrets out', () => {
  const key = 'sk-ant-api03-' + 'z'.repeat(40);
  const store = createTraceStore({});
  store.addBatch(run(T, 10, []).map((s) => ({ ...s, t0: 1_800_000_000_000 })));
  store.addBatch([
    sp({ traceId: T2, spanId: sid(1), kind: 'http.server', name: 'GET /a', durMs: 300, t0: 1_800_000_100_000 }),
    sp({ traceId: T2, spanId: sid(2), parentId: sid(1), name: `load ${key}`, fn: 'load', file: 'src/a.js', line: 4, durMs: 250, t0: 1_800_000_100_001, outcome: 'error', error: { name: 'Error', message: `bad ${key}` } }),
  ]);
  const r = buildRuntimeEvidence({ store, question: 'why was GET /a slow?', traceId: T2 });
  assert.equal(r.used, true);
  const block = r.context.match(/<runtime_analysis>[\s\S]*?<\/runtime_analysis>/)[0];
  assert.match(block, /hot: .*\[R\d+\]/);
  assert.match(block, /critical path: \[R1\]/);
  assert.match(block, /slower:/);
  assert.match(block, /runtime_analysis/);
  assert.doesNotMatch(r.context, /zzzzzzzzzz/);
  assert.doesNotMatch(JSON.stringify(r.refs), /zzzzzzzzzz/);
});

async function withServer(opts, fn) {
  const handler = createExplainHandler({ index: { files: [], symbols: [], edges: [] }, dev: 'open', knowledge: false, perMinute: 0, traceDb: false, ...opts });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/explain/${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { await fn(call); } finally { server.close(); handler.close?.(); }
}

test('route investigate/analyze: dev access, validation, analysis, diff, method and rate limit', async () => {
  await withServer({}, async (call) => {
    await call('POST', 'trace/ingest', { events: [...run(T, 10), ...run(T2, 90)] });
    const r = await call('GET', `investigate/analyze?id=${T2}&base=${T}`);
    assert.equal(r.status, 200);
    assert.ok(['js', 'rust'].includes(r.json.via));
    assert.equal(r.json.analysis.stats.spans, 3);
    assert.equal(r.json.diff.slower[0].key, 'src/a.js#load');
    assert.equal((await call('GET', `investigate/analyze?id=${T2}`)).json.diff, undefined);
    assert.equal((await call('GET', 'investigate/analyze?id=nothex')).status, 400);
    assert.equal((await call('GET', `investigate/analyze?id=${'c'.repeat(32)}`)).status, 404);
    assert.equal((await call('GET', `investigate/analyze?id=${T2}&base=${'c'.repeat(32)}`)).status, 404);
    assert.equal((await call('POST', `investigate/analyze?id=${T2}`, {})).status, 405);
  });
  await withServer({ dev: 'off' }, async (call) => assert.equal((await call('GET', `investigate/analyze?id=${T}`)).status, 403));
  await withServer({ dev: 'token', devToken: 's3cret' }, async (call) => {
    assert.equal((await call('GET', `investigate/analyze?id=${T}`)).status, 403);
    assert.equal((await call('GET', `investigate/analyze?id=${T}`, null, { 'x-explain-dev-token': 's3cret' })).status, 404);
  });
  await withServer({}, async (call) => {
    let last = 0;
    for (let i = 0; i < 1210 && last !== 429; i++) last = (await call('GET', 'investigate/analyze?id=nothex')).status;
    assert.equal(last, 429);
  });
});

test.after(() => stopEngine());
