// Runtime adjustment: the explain server may ask a traced process to OBSERVE suspect functions more closely. It is
// observation only (a capture level up to `detailed`, at most 5 logpoints that never pause), and the process re-checks
// every hint itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { acceptControl, controlForBatch } from '../../src/investigate/runtime-ai.js';
import { createTraceStore } from '../../src/trace/store.js';
import { httpSink } from '../../src/trace/sink.js';
import { installTracing } from '../../src/trace/install.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { newSpanId, newTraceId } from '../../src/trace/ids.js';

const T = Date.now();
const span = (o) => ({ type: 'span', source: 'node', kind: 'function', t0: T, durMs: 5, outcome: 'ok', ...o });
function failingTrace() {
  const traceId = newTraceId(); const root = newSpanId(); const bad = newSpanId();
  return { traceId, events: [
    span({ traceId, spanId: root, kind: 'http.server', name: 'GET /api/x', durMs: 50, attrs: { 'http.status': 200 } }),
    span({ traceId, spanId: bad, parentId: root, name: 'query', fn: 'query', file: 'server/db.js', line: 12, durMs: 40, outcome: 'error', error: { name: 'TimeoutError', message: 'slow' } }),
    span({ traceId, spanId: newSpanId(), parentId: root, name: 'vendor', fn: 'vendor', file: 'node_modules/lib/x.js', line: 3, durMs: 1, outcome: 'error', error: { name: 'Error', message: 'x' } }),
  ] };
}

test('a failing recording yields a hint: level detailed and a logpoint on the failing project function, never on node_modules', () => {
  const store = createTraceStore(); const { events } = failingTrace();
  store.addBatch(events);
  const c = controlForBatch(store, events);
  assert.equal(c.level, 'detailed');
  assert.deepEqual(c.logpoints.map((l) => `${l.file}:${l.line}`), ['server/db.js:12']);
});
test('a healthy recording yields no hint', () => {
  const store = createTraceStore(); const traceId = newTraceId();
  const events = [span({ traceId, spanId: newSpanId(), kind: 'http.server', name: 'GET /', durMs: 3 })];
  store.addBatch(events);
  assert.equal(controlForBatch(store, events), null);
});
test('the process never trusts a hint: no values level, no paths outside the project, no secret names, at most 5, valid lines', () => {
  const lp = (file, line = 3, capture = []) => ({ file, line, capture });
  const ok = acceptControl({ level: 'values', logpoints: [lp('a.js'), lp('/etc/passwd'), lp('../x.js'), lp('node_modules/y.js'), lp('C:\\x.js'), lp('b.js', 0), lp('c.js', 1.5), lp('d.js', 4, ['count', 'password', 'token', 'x y', 'ok_1'])] });
  assert.equal(ok.level, null, 'values is a developer choice, never automatic');
  assert.deepEqual(ok.logpoints.map((l) => l.file), ['a.js', 'd.js']);
  assert.deepEqual(ok.logpoints[1].capture, ['count', 'ok_1']);
  const many = acceptControl({ logpoints: Array.from({ length: 20 }, (_, i) => lp(`f${i}.js`)) });
  assert.equal(many.logpoints.length, 5);
  assert.equal(acceptControl({ logpoints: [lp('a.js')] }, { activeLogpoints: 5 }), null, 'the cap counts logpoints already set');
  assert.equal(acceptControl('nope'), null); assert.equal(acceptControl(null), null);
});

async function withServer(handler, fn) {
  const server = http.createServer(async (req, res) => { if (!(await handler(req, res))) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('end to end: ingest answers with a hint, the sink hands it over, and the process raises its capture level', async () => {
  const handler = createExplainHandler({ index: { files: [], symbols: [], calls: [], routes: [], clientCalls: [], docs: [], hashes: {} }, dev: 'open', llm: null, knowledge: false, perMinute: 0, traceDb: false });
  await withServer(handler, async (base) => {
    const { events } = failingTrace();
    // the route itself
    const raw = await (await fetch(`${base}/explain/trace/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }) })).json();
    assert.equal(raw.control.level, 'detailed'); assert.equal(raw.control.logpoints[0].file, 'server/db.js');
    // the sink
    let got = null;
    await httpSink(`${base}/explain/trace/ingest`, { onControl: (h) => { got = h; } })(failingTrace().events);
    assert.equal(got.level, 'detailed');
    // the installed process applies it (only ever raising the level)
    const handle = installTracing({ root: process.cwd(), level: 'basic', sinkUrl: `${base}/explain/trace/ingest`, sourceHooks: false, flushIntervalMs: 20 });
    try {
      assert.equal(handle.recorder.level, 'basic');
      for (const e of failingTrace().events) handle.recorder.event(e);
      await handle.recorder.flush();
      assert.equal(handle.recorder.level, 'detailed', 'the process now observes suspect functions more closely');
    } finally { await handle.uninstall(); }
  });
});
test('adaptive: false keeps the process exactly as configured', async () => {
  const handler = createExplainHandler({ index: { files: [], symbols: [], calls: [], routes: [], clientCalls: [], docs: [], hashes: {} }, dev: 'open', llm: null, knowledge: false, perMinute: 0, traceDb: false });
  await withServer(handler, async (base) => {
    const handle = installTracing({ root: process.cwd(), level: 'basic', sinkUrl: `${base}/explain/trace/ingest`, sourceHooks: false, flushIntervalMs: 20, adaptive: false });
    try {
      for (const e of failingTrace().events) handle.recorder.event(e);
      await handle.recorder.flush();
      assert.equal(handle.recorder.level, 'basic');
    } finally { await handle.uninstall(); }
  });
});
