// End to end, no mocks: a real app process is started with the tracing preload, real HTTP requests hit it, its spans
// travel over HTTP to the real explain server, and the traces are read back through the server's API.
// Every span's file:line is checked against the static index, so "observed" and "statically known" agree on location.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { formatTraceparent, newSpanId, newTraceId } from '../../src/trace/ids.js';

const APP_DIR = join(import.meta.dirname, '..', 'fixtures', 'trace-app');
const REGISTER = pathToFileURL(join(import.meta.dirname, '..', '..', 'src', 'trace', 'register.js')).href;
const index = buildIndex(APP_DIR, { git: false });

let explain; let explainPort; const children = [];

before(async () => {
  const handler = createExplainHandler({ index, askFn: async () => 'x', dev: 'open', knowledge: false, perMinute: 0 });
  explain = http.createServer((req, res) => handler(req, res).then((h) => { if (!h) res.writeHead(418).end(); }));
  await new Promise((r) => explain.listen(0, '127.0.0.1', r));
  explainPort = explain.address().port;
});
after(() => { for (const c of children) c.kill(); explain.close(); });

const rawGet = http.get;
function call(port, { method = 'GET', path, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
const explainApi = async (path, o = {}) => { const r = await call(explainPort, { path: `/explain/${path}`, ...o }); return { status: r.status, json: r.body ? JSON.parse(r.body) : null }; };

function startApp(level = 'detailed') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', REGISTER, join(APP_DIR, 'server.js')], {
      cwd: APP_DIR, windowsHide: true,
      env: { ...process.env, PORT: '0', EXPLAIN_NO_DOTENV: '1', EXPLAIN_TRACE_LEVEL: level, EXPLAIN_TRACE_ROOT: APP_DIR, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${explainPort}/explain/trace/ingest` },
    });
    children.push(child);
    let out = ''; let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => { out += d; const m = /LISTENING (\d+)/.exec(out); if (m) resolve({ child, port: Number(m[1]) }); });
    child.on('exit', (c) => reject(new Error(`app exited early (${c}): ${err}`)));
    setTimeout(() => reject(new Error(`app did not start: ${out} ${err}`)), 15000);
  });
}
const until = async (fn, ms = 8000) => { for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 40))) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('condition not met in time'); } };
const getTrace = (id) => until(async () => { const r = await explainApi(`trace/get?id=${id}`); return r.status === 200 ? r.json.trace : null; });
/** A trace that has at least `n` spans (the app flushes in batches). */
const getTraceWith = (id, n) => until(async () => { const t = await getTrace(id); return t.spans >= n ? t : null; });
const byName = (t) => Object.fromEntries(t.spansFlat.map((s) => [s.name, s]));
const symbol = (file, name) => index.symbols.find((s) => s.file === file && s.name === name);
const srcLine = (file, needle) => readFileSync(join(APP_DIR, file), 'utf8').split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

let app;
test('start the instrumented app', async () => { app = await startApp('detailed'); assert.ok(app.port > 0); });

test('a browser-initiated request: one trace from the browser span through the route, service and repository, with real locations', async () => {
  const traceId = newTraceId(); const browserSpan = newSpanId();
  const r = await call(app.port, { method: 'POST', path: '/api/orders', headers: { traceparent: formatTraceparent({ traceId, spanId: browserSpan }) }, body: { sku: 'pro-9', qty: 2, owner: 'ana', password: 'hunter2-SECRET' } });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { id: 2, total: '$20.00' });

  const t = await getTraceWith(traceId, 7);
  const s = byName(t);
  assert.equal(s['POST /api/orders'].parentId, browserSpan, 'the server span hangs under the browser span');
  assert.equal(s['POST /api/orders'].kind, 'http.server');
  // the call chain, as it really ran
  const chain = [['createOrder', 'routes.js'], ['placeOrder', 'services/orders.js'], ['insertOrder', 'db/repo.js']];
  for (const [name, file] of chain) assert.equal(s[name].file, file, name);
  assert.equal(s.createOrder.parentId, s['POST /api/orders'].spanId);
  assert.equal(s.placeOrder.parentId, s.createOrder.spanId);
  assert.equal(s.priceFor.parentId, s.placeOrder.spanId);
  assert.equal(s.insertOrder.parentId, s.placeOrder.spanId);
  assert.equal(s.formatTotal.parentId, s.createOrder.spanId, 'the ESM module was instrumented through the loader hook');
  assert.equal(s.formatTotal.file, 'lib/format.mjs');
  // observed location == statically indexed location, for every function span
  for (const sp of t.spansFlat.filter((x) => x.kind === 'function')) {
    const sym = symbol(sp.file, sp.fn);
    assert.ok(sym, `${sp.fn} in ${sp.file} is in the static index`);
    assert.equal(sp.line, sym.line, `${sp.fn}: observed line ${sp.line} equals indexed line ${sym.line}`);
    assert.equal(sp.locationSource, 'declared');
    assert.equal(sp.provenance, 'observed');
  }
  // async timing is real: insertOrder awaits a 5 ms timer
  assert.ok(s.insertOrder.durMs >= 4, `insertOrder took ${s.insertOrder.durMs} ms`);
  assert.ok(s.placeOrder.durMs >= s.insertOrder.durMs);
  // metadata only: shapes, never values, and the password never left the app
  assert.deepEqual(s.createOrder.args[0].keys, ['params', 'body', 'query']);
  assert.equal(s.placeOrder.args[0].t, 'object');
  assert.doesNotMatch(JSON.stringify(t), /hunter2|SECRET/, 'no secret anywhere in the stored trace');
  assert.doesNotMatch(JSON.stringify(t), /"ana"/, 'no argument values at the "detailed" level');
});

test('a validation failure: the route runs and fails, the service is provably NOT reached', async () => {
  const traceId = newTraceId();
  const r = await call(app.port, { method: 'POST', path: '/api/orders', headers: { traceparent: formatTraceparent({ traceId, spanId: newSpanId() }) }, body: {} });
  assert.equal(r.status, 400);
  const t = await getTraceWith(traceId, 2);
  const s = byName(t);
  assert.equal(s.createOrder.outcome, 'error');
  assert.equal(s.createOrder.error.message, 'sku is required');
  assert.equal(s['POST /api/orders'].attrs['http.status'], 400);
  assert.equal(s.placeOrder, undefined, 'placeOrder never ran, and the trace says so by not having it');
  assert.equal(t.spansFlat.some((x) => x.fn === 'insertOrder'), false);
});

test('an exception: the failing function, the error, and where it was thrown', async () => {
  const traceId = newTraceId();
  const r = await call(app.port, { path: '/api/fail', headers: { traceparent: formatTraceparent({ traceId, spanId: newSpanId() }) } });
  assert.equal(r.status, 500);
  const t = await getTraceWith(traceId, 3);
  const s = byName(t);
  assert.equal(s.summarize.outcome, 'error');
  assert.equal(s.summarize.error.name, 'TypeError');
  assert.equal(s.summarize.error.file, 'services/orders.js');
  assert.equal(s.summarize.error.line, srcLine('services/orders.js', 'order.id'), 'the thrown-at line is the real one');
  assert.equal(s.failing.outcome, 'error', 'the error propagated up the observed call chain');
  assert.equal(s['GET /api/fail'].outcome, 'error');
  assert.equal(t.errors >= 3, true);
});

test('missing instrumentation is disclosed, not papered over', async () => {
  const traceId = newTraceId();
  assert.equal((await call(app.port, { path: '/api/gen', headers: { traceparent: formatTraceparent({ traceId, spanId: newSpanId() }) } })).status, 200);
  const t = await getTraceWith(traceId, 2);
  assert.ok(t.spansFlat.some((x) => x.fn === 'viaGenerator'));
  assert.equal(t.spansFlat.some((x) => x.fn === 'numbers'), false, 'a generator is not wrapped, so it cannot appear as observed');
  const cov = (await explainApi('trace/coverage')).json.files;
  const numbers = cov.find((f) => f.file === 'lib/numbers.js');
  assert.ok(numbers, 'the manifest for the generator file arrived');
  assert.deepEqual(numbers.functions, []);
  assert.ok(numbers.skipped.some((x) => x.reason === 'generator' && x.name === 'numbers'));
  const routes = cov.find((f) => f.file === 'routes.js');
  assert.ok(routes.functions.map((f) => f.name).includes('createOrder'));
  assert.ok(cov.find((f) => f.file === 'lib/format.mjs'), 'ESM manifests come from the loader thread');
});

test('twenty concurrent requests produce twenty clean, separate traces', async () => {
  const ids = Array.from({ length: 20 }, () => newTraceId());
  const results = await Promise.all(ids.map((id, i) => call(app.port, { path: `/api/slow?ms=${20 + (i % 5) * 10}`, headers: { traceparent: formatTraceparent({ traceId: id, spanId: newSpanId() }) } })));
  assert.ok(results.every((r) => r.status === 200));
  for (const [i, id] of ids.entries()) {
    const t = await getTraceWith(id, 4);
    assert.equal(t.spans, 4, `trace ${i}: exactly the server span, matchRoute, slow and pause`);
    const s = byName(t);
    assert.equal(s.slow.parentId, s['GET /api/slow'].spanId);
    assert.equal(s.pause.parentId, s.slow.spanId, 'no cross-request context leakage');
    assert.ok(s.pause.durMs >= 18, `pause ran its own ${20 + (i % 5) * 10} ms timer: ${s.pause.durMs}`);
  }
});

test('a request that does not come from this machine cannot choose or join a trace', async () => {
  const wanted = newTraceId();
  const r = await call(app.port, { path: '/api/slow?ms=5', headers: { traceparent: formatTraceparent({ traceId: wanted, spanId: newSpanId() }), 'x-forwarded-for': '198.51.100.20' } });
  assert.equal(r.status, 200);
  await new Promise((res) => setTimeout(res, 700));
  assert.equal((await explainApi(`trace/get?id=${wanted}`)).status, 404, 'the claimed trace id was not adopted');
  const list = (await explainApi('trace/list?limit=200')).json.traces;
  assert.ok(list.some((x) => x.name === 'GET /api/slow'));
});

test('the ingest route is access-controlled and validates everything it is sent', async () => {
  // a DNS-rebinding style caller (foreign Host) is refused
  const evil = await new Promise((resolve, reject) => rawGet({ host: '127.0.0.1', port: explainPort, path: '/explain/trace/list', headers: { host: 'attacker.example' }, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
  assert.equal(evil, 403);
  const bad = await explainApi('trace/ingest', { method: 'POST', body: { events: [
    { type: 'span', traceId: 'nope' }, 'text', null, { type: 'span', traceId: newTraceId(), spanId: newSpanId(), kind: 'function', source: 'node', name: 'forged', t0: Date.now(), durMs: 1, provenance: 'static', attrs: { token: 'sk-ant-api03-' + 'q'.repeat(40) } },
  ] } });
  assert.deepEqual([bad.status, bad.json.accepted, bad.json.rejected], [200, 1, 3]);
  const forged = (await explainApi('trace/list?limit=200')).json.traces.find((x) => x.name === 'forged');
  const full = (await explainApi(`trace/get?id=${forged.traceId}`)).json.trace.spansFlat[0];
  assert.equal(full.provenance, 'observed', 'a sender cannot label its own claim as anything else');
  assert.doesNotMatch(JSON.stringify(full), /qqqqqqqq/, 'secrets in attributes are scrubbed on ingest');
  assert.equal((await explainApi('trace/ingest', { method: 'POST', body: { events: 'x' } })).json.accepted, 0);
});

test('store limits hold: a flood cannot grow memory without bound', async () => {
  const { createTraceStore } = await import('../../src/trace/store.js');
  const st = createTraceStore({ maxSpans: 500, maxSpansPerTrace: 50 });
  const mkSpan = (traceId) => ({ type: 'span', traceId, spanId: newSpanId(), kind: 'function', source: 'node', name: 'f', t0: Date.now(), durMs: 1 });
  const one = newTraceId();
  const r = st.addBatch(Array.from({ length: 200 }, () => mkSpan(one)));
  assert.deepEqual([r.accepted, r.rejected], [50, 150], 'per-trace cap');
  for (let i = 0; i < 40; i++) st.addBatch(Array.from({ length: 40 }, () => mkSpan(newTraceId())));
  assert.ok(st.stats().spans <= 540 && st.stats().evicted > 0, JSON.stringify(st.stats()));
  const dup = mkSpan(newTraceId());
  st.addBatch([dup, dup]);
  assert.equal(st.get(dup.traceId).spans, 1, 're-sent spans are not duplicated');
});

test('mikiwame trace -- <command> starts the app with recording and the spans reach the server', async () => {
  const CLI = join(import.meta.dirname, '..', '..', 'cli', 'explain.js');
  const child = spawn(process.execPath, [CLI, 'trace', '--level', 'basic', '--server', `http://127.0.0.1:${explainPort}`, '--', process.execPath, join(APP_DIR, 'server.js')], { cwd: APP_DIR, windowsHide: true, env: { ...process.env, PORT: '0', EXPLAIN_NO_DOTENV: '1' } });
  children.push(child);
  let out = '';
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { out += d; const m = /LISTENING (\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    child.on('exit', (c) => reject(new Error(`trace exited early (${c}): ${out}`)));
    setTimeout(() => reject(new Error(`no start: ${out}`)), 15000);
  });
  assert.match(out, /Recording to http:\/\/127\.0\.0\.1:\d+ \(level basic\)/, 'it checked the server and said where spans go');
  const traceId = newTraceId();
  await call(port, { path: '/api/orders/1', headers: { traceparent: formatTraceparent({ traceId, spanId: newSpanId() }) } });
  const t = await getTraceWith(traceId, 4);
  assert.ok(t.spansFlat.some((x) => x.fn === 'selectOrder' && x.file === 'db/repo.js'));
  assert.equal(t.spansFlat.every((x) => !('args' in x)), true, 'level basic records no argument data');
  child.kill();
});

test('mikiwame trace rejects bad input before starting anything', async () => {
  const { cmdTrace } = await import('../../cli/commands.js');
  await assert.rejects(cmdTrace({ command: [] }), /Usage: mikiwame trace/);
  await assert.rejects(cmdTrace({ command: ['node'], level: 'everything' }), /--level must be/);
  await assert.rejects(cmdTrace({ command: ['node'], level: 'off' }), /--level must be/);
  await assert.rejects(cmdTrace({ command: ['node'], sample: '2' }), /--sample/);
  await assert.rejects(cmdTrace({ command: ['definitely-not-a-real-binary-xyz'], log: () => {} }), /Could not start/);
});

test('capture level "values": harmless values appear, sensitive ones are replaced, secrets never leave the process', async () => {
  const { child, port } = await startApp('values');
  const traceId = newTraceId();
  await call(port, { method: 'POST', path: '/api/orders', headers: { traceparent: formatTraceparent({ traceId, spanId: newSpanId() }) }, body: { sku: 'basic-1', qty: 3, owner: 'ana@example.com', password: 'hunter2-SECRET', apiToken: 'sk-ant-api03-' + 'k'.repeat(40) } });
  const t = await getTraceWith(traceId, 7);
  const place = byName(t).placeOrder;
  const props = place.args[0].props;
  assert.equal(props.sku.v, 'basic-1');
  assert.equal(props.qty.v, 3);
  for (const k of ['password', 'apiToken']) { assert.equal(props[k].redacted, true, `${k} is redacted`); assert.equal('v' in props[k], false); }
  assert.equal(props.owner.v, '[email]', 'personal data under a harmless key is scrubbed by pattern');
  assert.doesNotMatch(JSON.stringify(t), /hunter2|SECRET|ana@example|kkkkkkkk/);
  child.kill();
});
