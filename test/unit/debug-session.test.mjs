import { EngineError } from '../../src/engine/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTraceStore } from '../../src/trace/store.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { MAX_POINTS, autoPoints, hitsToSpans, parseWatchSpec, validateWatch, watchProcess } from '../../src/investigate/debug-session.js';
import { buildDebugEvidence, explainDebugPrompt } from '../../src/investigate/debug-report.js';
import { inspectAnswer } from '../../src/harness/gate.js';
import { cmdDebug, parseDebugArgs } from '../../cli/commands.js';

const NOW = 1_800_000_000_000;
const hit = (i, fn, file, line, captures) => ({ kind: 'hit', point: 0, file, line, t: NOW + i * 5, fn, captures });
const HITS = [
  hit(2, 'price', 'src/price.js', 12, { total: 'number', user: { name: 'string' } }),
  hit(0, 'parse', 'src/parse.js', 3, { total: 'string' }),
  hit(4, 'save', 'src/save.js', 40, { total: 'undefined', password: { t: 'string', n: 14, v: 'hunter2hunter2' }, token: 'string' }),
];

function fakeClient({ hits = HITS, result = {}, fail } = {}) {
  const calls = [];
  return {
    calls,
    async request(method, params, o = {}) {
      calls.push({ method, params, o });
      if (fail) throw fail;
      // Only inspect.watch is faked; any other engine method (runtime.dataflow, ...) behaves like an engine without it, so the JavaScript reference answers.
      if (method !== 'inspect.watch') throw new EngineError(`unknown method "${method}"`, { kind: 'remote', code: 'unknown_method' });
      for (const h of hits) o.onProgress?.(h);
      return { hits: hits.length, dropped: 0, resumed: true, points: params.points.map((p) => ({ file: p.file, line: p.line, resolved: true })), stats: {}, ...result };
    },
  };
}

test('hits become ordered logpoint spans under one root, stored via the validated path', async () => {
  const store = createTraceStore();
  const seen = [];
  const r = await watchProcess({ client: fakeClient(), store, port: 9229, points: [{ file: 'src/price.js', line: 12, capture: ['total'] }], durationMs: 2000, onHit: (h) => seen.push(h.fn) });
  assert.equal(r.hits, 3);
  assert.equal(seen.length, 3);
  const t = store.get(r.traceId);
  assert.equal(t.spansFlat.length, 4);
  const root = t.spansFlat.find((s) => s.name === 'debug session');
  const lps = t.spansFlat.filter((s) => s.kind === 'logpoint');
  assert.deepEqual(lps.map((s) => s.fn), ['parse', 'price', 'save']); // by time, not arrival
  assert.ok(lps.every((s) => s.parentId === root.spanId && s.source === 'node' && s.provenance === 'observed'));
  assert.deepEqual(lps[1].attrs.captures, { total: 'number', user: { name: 'string' } });
  // A secret-looking name is kept by TYPE ONLY: no length, no value, whatever the sender put in the shape.
  assert.deepEqual(lps[2].attrs.captures.password, { t: 'string', redacted: true });
  assert.equal(lps[2].attrs.captures.token, undefined, 'a shape that carries no type is dropped');
  assert.ok(!JSON.stringify(store.get(r.traceId)).includes('hunter2'));
});

test('hits in the same millisecond keep the order they ran in (the data-flow analysis depends on it)', () => {
  const same = ['a', 'b', 'c', 'd'].map((fn) => ({ kind: 'hit', file: `src/${fn}.js`, line: 1, fn, t: NOW, captures: {} }));
  const { spans } = hitsToSpans(same);
  const steps = spans.filter((s) => s.kind === 'logpoint');
  assert.deepEqual(steps.map((s) => s.fn), ['a', 'b', 'c', 'd']);
  assert.ok(steps.every((s, i) => i === 0 || s.t0 > steps[i - 1].t0), 'strictly increasing, so no tie is left to a random span id');
});

test('engine request is observation only and bounded', async () => {
  const c = fakeClient();
  await watchProcess({ client: c, store: createTraceStore(), port: 9229, points: [{ file: 'a.js', line: 1, capture: ['x', 'password', '1bad'] }], durationMs: 3000 });
  const { method, params } = c.calls[0];
  assert.equal(method, 'inspect.watch');
  assert.equal(params.values, false);
  assert.deepEqual(params.points[0].capture, ['x']);
  assert.deepEqual(params.points[0].typeOnly, ['password'], 'sent to the engine to be watched by type only');
  assert.equal(params.durationMs, 3000);
});

test('no points: picks them from the newest failing trace, project files only, max 5', async () => {
  const store = createTraceStore();
  const T = 'a'.repeat(32);
  const ev = [{ type: 'span', traceId: T, spanId: '1'.repeat(16), kind: 'http.server', source: 'node', name: 'GET /x', t0: NOW, durMs: 50, outcome: 'ok' }];
  for (let i = 0; i < 7; i++) ev.push({ type: 'span', traceId: T, spanId: String(i + 2).repeat(16), parentId: '1'.repeat(16), kind: 'function', source: 'node', name: `f${i}`, fn: `f${i}`, file: i === 0 ? 'node_modules/x/i.js' : `src/f${i}.js`, line: 10 + i, t0: NOW + i, durMs: 1, outcome: 'error', error: { name: 'Error', message: 'boom' } });
  store.addBatch(ev);
  const pts = autoPoints(store);
  assert.ok(pts.length >= 1 && pts.length <= 5);
  assert.ok(pts.every((p) => !p.file.includes('node_modules')));
  const c = fakeClient();
  await watchProcess({ client: c, store, port: 9229, durationMs: 1000 });
  assert.equal(c.calls[0].params.points.length, pts.length);
  await assert.rejects(watchProcess({ client: fakeClient(), store: createTraceStore(), port: 9229 }), /Nothing to watch/);
});

test('validation: loopback only, port, limits, project files', () => {
  assert.throws(() => validateWatch({ port: 0, points: [] }), /port/);
  assert.throws(() => validateWatch({ port: 9229, host: '10.0.0.5', points: [] }), /this computer/);
  assert.throws(() => validateWatch({ port: 9229, host: 'example.com', points: [] }), /this computer/);
  assert.doesNotThrow(() => validateWatch({ port: 9229, host: '127.0.0.1', points: [] }));
  assert.throws(() => validateWatch({ port: 9229, points: Array.from({ length: MAX_POINTS + 1 }, (_, i) => ({ file: 'a.js', line: i + 1 })) }), /At most/);
  for (const file of ['/etc/passwd', 'C:/x.js', '../x.js', 'node_modules/a/b.js']) assert.throws(() => validateWatch({ port: 9229, points: [{ file, line: 1 }] }), /project/);
  assert.throws(() => validateWatch({ port: 9229, points: [{ file: 'a.js', line: 0 }] }), /line/);
  assert.throws(() => validateWatch({ port: 9229, points: [], durationMs: 10 }), /watch time/);
  assert.throws(() => validateWatch({ port: 9229, points: [], durationMs: 10 * 60 * 1000 }), /watch time/);
  assert.equal(validateWatch({ port: 9229, points: [], values: 'yes' }).values, false);
  assert.deepEqual(parseWatchSpec('a/b.js:3, c.js:9'), [{ file: 'a/b.js', line: 3, capture: [] }, { file: 'c.js', line: 9, capture: [] }]);
  assert.throws(() => parseWatchSpec('nocolon'), /file:line/);
});

test('an engine without inspect.watch gives a plain message', async () => {
  const fail = Object.assign(new Error('unknown method inspect.watch'), { kind: 'remote' });
  await assert.rejects(watchProcess({ client: fakeClient({ fail }), store: createTraceStore(), port: 9229, points: [{ file: 'a.js', line: 1 }] }), /cannot watch/);
});

const DF = {
  journeys: [{ path: 'total', steps: [] }],
  divergences: [{ path: 'total', spanId: '', key: 'src/save.js#save', kind: 'shape', before: 'number', after: 'undefined', reason: 'value lost', score: 9 }],
  stats: {},
};

test('evidence cites only real [R#], never leaks secrets, and passes the validation gate', () => {
  const { spans } = hitsToSpans([...HITS, hit(5, 'leak', 'src/leak.js', 1, { note: 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA' })], { now: NOW });
  const save = spans.find((s) => s.fn === 'save');
  const df = { ...DF, divergences: [{ ...DF.divergences[0], spanId: save.spanId, before: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789' }] };
  df.first = df.divergences[0];
  const ev = buildDebugEvidence({ spans, dataflow: df });
  assert.ok(ev.used);
  assert.match(ev.context, /FIRST DIVERGENCE: total in src\/save\.js#save/);
  assert.match(ev.context, /call chain around it/);
  const real = new Set(ev.refs.map((r) => r.ref));
  for (const m of ev.context.matchAll(/\[(R\d+)\]/g)) assert.ok(real.has(m[1]), m[1]);
  assert.doesNotMatch(ev.context, /sk-ant-api03|abcdefghijklmnopqrstuvwxyz0123/);
  assert.match(ev.context, /"password":\{"t":"string","redacted":true\}/, 'a secret-looking name appears by type only');
  assert.doesNotMatch(ev.context, /hunter2|"token"|"password":\{[^}]*"n"/);
  const bad = inspectAnswer({ text: 'The function save returned undefined [R99].', runtime: ev });
  assert.ok(bad.violations.some((v) => v.type === 'unknown_runtime_ref'));
  const ref = ev.refs.find((r) => r.spanId === save.spanId).ref;
  const good = inspectAnswer({ text: `The data lost its total in save [${ref}].`, runtime: ev });
  assert.equal(good.violations.filter((v) => v.type === 'unknown_runtime_ref').length, 0);
  const p = explainDebugPrompt({ evidence: ev });
  for (const w of ['[runtime]', '[code]', '[inferred]', 'What to verify']) assert.ok(p.includes(w));
  assert.equal(buildDebugEvidence({ spans: [] }).used, false);
});

test('CLI argument parsing', () => {
  const a = parseDebugArgs(['--attach', '9229', '--watch', 'a.js:3,b.js:4', '--seconds', '5', '--ask', '--verbose']);
  assert.deepEqual([a.attach, a.watch, a.seconds, a.ask, a.rest], [9229, 'a.js:3,b.js:4', 5, true, ['--verbose']]);
  assert.equal(parseDebugArgs(['--attach=9230']).attach, 9230);
  assert.throws(() => parseDebugArgs([]), /Usage/);
  assert.throws(() => parseDebugArgs(['--attach', 'x']), /--attach/);
  assert.throws(() => parseDebugArgs(['--attach', '99999']), /--attach/);
  assert.throws(() => parseDebugArgs(['--attach', '1', '--seconds', '9999']), /--seconds/);
  assert.throws(() => parseDebugArgs(['--attach', '1', '--watch']), /needs a value/);
});

test('cmdDebug prints hits live and summary; --ask goes through the gate with a fake model', async () => {
  const out = [];
  const store = createTraceStore();
  const r = await cmdDebug({ attach: 9229, watch: 'src/price.js:12', seconds: 2, client: fakeClient(), store, log: (m) => out.push(m) });
  assert.equal(r.hits, 3);
  assert.ok(out.some((l) => /price src\/price\.js:12\s+total: "number"/.test(l)));
  assert.ok(out.some((l) => /Recorded as trace/.test(l)));
  let prompt = '';
  const out2 = [];
  const r2 = await cmdDebug({ attach: 9229, watch: 'src/price.js:12', seconds: 2, ask: true, client: fakeClient(), store, askFn: async ({ messages }) => { prompt = messages[0].content; return 'The data went wrong in save [runtime] [R1].'; }, log: (m) => out2.push(m) });
  assert.match(prompt, /<runtime_evidence/);
  assert.ok(r2.answer);
});

async function withServer(opts, fn) {
  const handler = createExplainHandler({ index: { files: [], symbols: [], edges: [] }, dev: 'open', knowledge: false, perMinute: 0, traceDb: false, ...opts });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/explain/${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { await fn(call); } finally { server.close(); handler.close?.(); }
}

test('routes: watch and dataflow need dev access, are rate limited, validate, and use no AI', async () => {
  let asked = 0;
  const askFn = async () => { asked++; return 'x'; };
  await withServer({ engineClient: fakeClient(), askFn }, async (call) => {
    const w = await call('POST', 'investigate/watch', { port: 9229, points: [{ file: 'src/price.js', line: 12, capture: ['total'] }], durationMs: 1000 });
    assert.equal(w.status, 200);
    assert.equal(w.json.hits, 3);
    assert.match(w.json.traceId, /^[0-9a-f]{32}$/);
    assert.ok('dataflow' in w.json && 'first' in w.json);
    const d = await call('GET', `investigate/dataflow?id=${w.json.traceId}`);
    assert.equal(d.status, 200);
    assert.ok('dataflow' in d.json && 'via' in d.json);
    assert.equal((await call('GET', 'investigate/dataflow?id=nothex')).status, 400);
    assert.equal((await call('GET', `investigate/dataflow?id=${'c'.repeat(32)}`)).status, 404);
    assert.equal((await call('GET', 'investigate/watch')).status, 405);
    assert.equal((await call('POST', 'investigate/watch', { port: 9229, host: '10.1.1.1', points: [{ file: 'a.js', line: 1 }] })).status, 400);
    assert.equal((await call('POST', 'investigate/watch', { port: 9229, points: [{ file: '/etc/passwd', line: 1 }] })).status, 400);
  });
  assert.equal(asked, 0);
  await withServer({ dev: 'off', engineClient: fakeClient() }, async (call) => assert.equal((await call('POST', 'investigate/watch', { port: 9229 })).status, 403));
  await withServer({ dev: 'token', devToken: 's3cret', engineClient: fakeClient() }, async (call) => {
    assert.equal((await call('POST', 'investigate/watch', { port: 9229, points: [{ file: 'a.js', line: 1 }] })).status, 403);
    assert.equal((await call('POST', 'investigate/watch', { port: 9229, points: [{ file: 'a.js', line: 1 }] }, { 'x-explain-dev-token': 's3cret' })).status, 200);
  });
  await withServer({ engineClient: fakeClient() }, async (call) => {
    let last = 0;
    for (let i = 0; i < 1210 && last !== 429; i++) last = (await call('GET', 'investigate/dataflow?id=nothex')).status;
    assert.equal(last, 429);
  });
});
