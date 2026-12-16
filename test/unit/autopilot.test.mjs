import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutopilot, describeDivergence, matchRoute, sanitizePath } from '../../src/investigate/autopilot.js';
import { classifyCommand, mergeNodeOptions, planLiveDebugging } from '../../cli/start.js';
import { analyzeDataflowJs } from '../../src/engine/dataflow.js';
import { createTraceStore } from '../../src/trace/store.js';
import { hitsToSpans } from '../../src/investigate/debug-session.js';

const NOW = 1_800_000_000_000;
const INDEX = {
  files: [{ path: 'a.js' }],
  symbols: [{ id: 's1', name: 'login', file: 'a.js', line: 3, end: 9, kind: 'function' }],
  calls: [],
  routes: [{ method: 'POST', path: '/api/login', handler: 's1', file: 'a.js', line: 1 }, { method: 'GET', path: '/users/:id', handler: 's1', file: 'a.js', line: 2 }],
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timed out'); await sleep(10); } };

test('request paths are sanitised: no query, no ids or tokens, no control characters', () => {
  assert.equal(sanitizePath('/api/login?token=abc&email=a@b.co#x'), '/api/login');
  assert.equal(sanitizePath('/users/1234567/orders'), '/users/:id/orders');
  assert.equal(sanitizePath('/r/3f2504e0-4f89-11d3-9a0c-0305e82c3301'), '/r/:id');
  assert.equal(sanitizePath('/files/aGVsbG8tdG9rZW4tdmFsdWUtMTIzNDU2'), '/files/:id');
  assert.equal(sanitizePath('/a\u0000b\nc'), '/abc');
  assert.equal(sanitizePath(undefined), '/');
});

test('a concrete request is matched to its index route (a literal route beats a parameter)', () => {
  assert.equal(matchRoute(INDEX, 'POST', '/api/login').path, '/api/login');
  assert.equal(matchRoute(INDEX, 'GET', '/users/42').path, '/users/:id');
  assert.equal(matchRoute(INDEX, 'GET', '/api/login'), null, 'the method must match');
  assert.equal(matchRoute(INDEX, 'GET', '/nothing/here/at/all'), null);
});

test('the divergence names the step that had the field, the step that lost it, and the type-only shapes', () => {
  const sp = (id, fn, t, shape) => ({ spanId: id.repeat(16).slice(0, 16), traceId: 'a'.repeat(32), parentId: 'r'.repeat(16).slice(0, 16), kind: 'logpoint', source: 'node', name: fn, fn, file: `src/${fn}.js`, line: 1, t0: NOW + t, durMs: 0, outcome: 'ok', attrs: { captures: { email: shape } } });
  const spans = [{ spanId: 'r'.repeat(16), traceId: 'a'.repeat(32), parentId: null, kind: 'function', source: 'node', name: 'debug session', t0: NOW, durMs: 3, outcome: 'ok' },
    sp('1', 'authenticate', 1, { t: 'string', redacted: true }), sp('2', 'findUser', 2, { t: 'undefined', redacted: true })];
  const df = analyzeDataflowJs(spans);
  const d = describeDivergence(df);
  assert.deepEqual([d.field, d.kind, d.from.fn, d.to.fn], ['email', 'type', 'authenticate', 'findUser']);
  assert.deepEqual([d.before, d.after], [{ t: 'string', redacted: true }, { t: 'undefined', redacted: true }]);
  // A path that stays a string never diverges, and nothing but the type was ever involved.
  spans[2].attrs.captures.email = { t: 'string', redacted: true };
  assert.equal(describeDivergence(analyzeDataflowJs(spans)), null);
});

test('live debugging: NODE_OPTIONS is merged, never clobbered; non-Node apps are told plainly', async () => {
  assert.deepEqual(mergeNodeOptions('--max-old-space-size=512', '--inspect=127.0.0.1:0'), { value: '--max-old-space-size=512 --inspect=127.0.0.1:0', own: false });
  assert.deepEqual(mergeNodeOptions('', '--inspect'), { value: '--inspect', own: false });
  assert.equal(mergeNodeOptions('--inspect=9230 --x', '--inspect=127.0.0.1:0').own, true, 'the developer\'s own inspector is left alone');
  assert.deepEqual(['node server.js', 'npm run dev', '"C:\\x\\npm.cmd" start', 'dotnet run', 'FOO=1 node a.js', 'make serve'].map(classifyCommand), ['node', 'wrapper', 'wrapper', 'other', 'node', 'unknown']);

  const direct = await planLiveDebugging({ run: 'node server.js', env: { NODE_OPTIONS: '--max-old-space-size=512' } });
  assert.equal(direct.mode, 'direct');
  assert.ok(direct.port > 0);
  assert.equal(direct.env.NODE_OPTIONS, `--max-old-space-size=512 --inspect=127.0.0.1:${direct.port}`);
  assert.match(direct.line, /Live debugging is on/);
  const wrapped = await planLiveDebugging({ run: 'npm run dev', env: {} });
  assert.deepEqual([wrapped.mode, wrapped.env.NODE_OPTIONS], ['wrapped', '--inspect=127.0.0.1:0']);
  const net = await planLiveDebugging({ run: 'dotnet run', env: {} });
  assert.equal(net.mode, 'unavailable');
  assert.match(net.line, /static planning works but live watching is Node-only for now/);
  assert.equal((await planLiveDebugging({ run: 'node a.js', debug: false })).mode, 'off');
  const attach = await planLiveDebugging({ inspectPort: 9333 });
  assert.deepEqual([attach.mode, attach.port], ['attach', 9333]);
  assert.equal((await planLiveDebugging({ run: 'node a.js', env: { NODE_OPTIONS: '--inspect=9555' } })).port, 9555);
});

// A watcher that behaves like the engine: tells when it is ready, then returns what it saw when it is cancelled.
function fakeWatcher({ hits, store }) {
  const seen = { ports: [], points: null, starts: 0 };
  const watcher = async ({ port, points, signal, onReady }) => {
    seen.ports.push(port); seen.points = points; seen.starts++;
    onReady({ placed: points.length, resolved: points.length });
    await new Promise((ok) => signal.addEventListener('abort', ok, { once: true }));
    const { traceId, spans } = hitsToSpans(hits, { now: NOW });
    store.addBatch(spans);
    return { traceId, hits: hits.length, spans, dropped: 0, unresolved: [], points: [] };
  };
  return { watcher, seen };
}
const H = (i, fn, email) => ({ kind: 'hit', point: i, file: `src/${fn}.js`, line: 1, fn, t: NOW + i, captures: { email: { t: email, redacted: true } } });

test('autopilot: failure -> armed -> retry -> analysed, manual points win, nothing is replayed by itself', async () => {
  const store = createTraceStore();
  const { watcher, seen } = fakeWatcher({ hits: [H(1, 'authenticate', 'string'), H(2, 'findUser', 'undefined')], store });
  const logs = [];
  const manual = [{ file: 'src/mine.js', line: 7, capture: ['x'] }];
  const ap = createAutopilot({ root: process.cwd(), getIndex: () => INDEX, store, ports: () => [4001, 4002], manualPoints: manual, watcher, client: null, log: (l) => logs.push(l), graceMs: 20, windowMs: 5000 });
  assert.equal(ap.state().state, 'idle');
  ap.onResponse({ method: 'GET', path: '/api/ping?token=secret', status: 200, ms: 3, t: Date.now() });
  assert.equal(ap.state().state, 'idle', 'a good response raises nothing');
  assert.equal(ap.ring.list()[0].path, '/api/ping', 'the ring holds the sanitised path');
  ap.onResponse({ method: 'POST', path: '/api/login?x=1', status: 500, ms: 12, t: Date.now(), failure: true });
  await until(() => ap.state().watching);
  let s = ap.state();
  assert.deepEqual([s.state, s.failure.method, s.failure.path, s.failure.status, s.replay], ['armed', 'POST', '/api/login', 500, false]);
  assert.deepEqual(seen.points, manual, 'points the developer named always win over the plan');
  assert.equal(seen.ports[0], 4001);
  assert.equal(seen.starts, 1, 'it waits; it never sends the request again');
  // The developer retries the same route.
  ap.onResponse({ method: 'POST', path: '/api/login', status: 500, ms: 9, t: Date.now() + 5 });
  await until(() => ap.state().state === 'analysed');
  s = ap.state();
  assert.ok(s.traceId);
  assert.equal(s.verdict.found, true);
  assert.deepEqual([s.verdict.divergence.from.fn, s.verdict.divergence.to.fn, s.verdict.divergence.field], ['authenticate', 'findUser', 'email']);
  assert.ok(logs.some((l) => /POST \/api\/login returned 500 -> watched the next one .* -> verdict: email went from string to undefined between authenticate and findUser/.test(l)), logs.join('\n'));
  assert.equal(seen.starts, 1);
  await ap.replay().then((r) => assert.equal(r.ok, false), () => {});
  ap.stop();
});

test('autopilot: one watch at a time, a queue of at most 3, the same route is not queued twice', async () => {
  const store = createTraceStore();
  const { watcher } = fakeWatcher({ hits: [H(1, 'a', 'string')], store });
  const index = { ...INDEX, routes: ['/a', '/b', '/c', '/d', '/e', '/f'].map((p, i) => ({ method: 'GET', path: p, handler: 's1', file: 'a.js', line: i + 1 })) };
  const ap = createAutopilot({ root: process.cwd(), getIndex: () => index, store, ports: () => [1], manualPoints: [{ file: 'a.js', line: 1, capture: [] }], watcher, client: null, windowMs: 5000 });
  const fail = (path) => ap.onResponse({ method: 'GET', path, status: 500, ms: 1, t: Date.now(), failure: true });
  for (const p of ['/a', '/a', '/b', '/b', '/c', '/d', '/e', '/f']) fail(p);
  await until(() => ap.state().watching);
  const s = ap.state();
  assert.equal(s.failure.path, '/a');
  assert.equal(s.queued, 3, 'a, then at most three waiting: b, c, d');
  assert.ok(s.notes.some((n) => /not queued/.test(n)));
  ap.stop();
});

test('autopilot: with live watching off it says so once and never watches', () => {
  const logs = [];
  const ap = createAutopilot({ root: process.cwd(), getIndex: () => INDEX, store: createTraceStore(), ports: () => [], log: (l) => logs.push(l), disabledReason: 'Live watching is Node-only for now.' });
  for (let i = 0; i < 3; i++) ap.onResponse({ method: 'POST', path: '/api/login', status: 500, ms: 1, t: Date.now(), failure: true });
  assert.equal(ap.state().state, 'idle');
  assert.equal(ap.state().enabled, false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /POST \/api\/login returned 500\. Live watching is Node-only for now\./);
});
