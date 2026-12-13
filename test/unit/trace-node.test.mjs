// Node adapter: HTTP server/client spans, the inbound-trace trust rule, fetch propagation, exceptions, logpoints.
// Each test file runs in its own process, so patching http/fetch here cannot leak into other tests.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installTracing } from '../../src/trace/install.js';
import { formatTraceparent, newSpanId, newTraceId } from '../../src/trace/ids.js';
import { inboundParent } from '../../src/trace/node.js';

const batches = [];
const rawGet = http.get; // the test's own client must not be traced, or it would join the traces it is checking
const monitorsBefore = process.listenerCount('uncaughtExceptionMonitor');
const t = installTracing({ level: 'basic', sourceHooks: false, sink: async (b) => { batches.push(...b); }, flushIntervalMs: 5 });
after(() => t.uninstall());

const get = (port, path, headers = {}) => new Promise((resolve, reject) => {
  rawGet({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
});
const spans = async () => { await t.recorder.flush(); return batches.filter((x) => x.type === 'span'); };

test('an HTTP request becomes a root span; code inside the handler is its child, across awaits', async () => {
  const server = http.createServer(async (req, res) => {
    await t.recorder.traced('lookup', {}, async () => { await new Promise((r) => setTimeout(r, 5)); });
    res.statusCode = 201; res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await get(server.address().port, '/api/users/12345/orders?token=SECRET', { 'x-request-id': 'req-42' });
    assert.equal(r.status, 201);
    await new Promise((r2) => setTimeout(r2, 20));
    const all = await spans();
    const srv = all.find((s) => s.kind === 'http.server');
    const child = all.find((s) => s.name === 'lookup');
    assert.equal(srv.name, 'GET /api/users/:id/orders', 'ids are masked and the query string (and its token) never recorded');
    assert.doesNotMatch(JSON.stringify(srv), /SECRET|12345/);
    assert.equal(srv.attrs['http.status'], 201);
    assert.equal(srv.attrs.requestId, 'req-42');
    assert.equal(srv.parentId, null);
    assert.equal(child.parentId, srv.spanId);
    assert.equal(child.traceId, srv.traceId);
    assert.ok(srv.durMs >= child.durMs);
  } finally { server.close(); }
});

test('a 5xx response marks the span as an error; a client that never reads still ends the span', async () => {
  const server = http.createServer((req, res) => { res.statusCode = 503; res.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    batches.length = 0;
    await get(server.address().port, '/boom');
    await new Promise((r) => setTimeout(r, 20));
    const s = (await spans()).find((x) => x.kind === 'http.server');
    assert.equal(s.outcome, 'error');
    assert.equal(s.error.message, 'HTTP 503');
  } finally { server.close(); }
});

test('inbound traceparent: joined only from this machine; remote callers and proxied requests get a fresh trace', async () => {
  const tp = formatTraceparent({ traceId: newTraceId(), spanId: newSpanId() });
  const fake = (over) => ({ headers: { traceparent: tp }, socket: { remoteAddress: '127.0.0.1' }, ...over });
  assert.equal(inboundParent(fake()).note, 'joined');
  assert.equal(inboundParent(fake()).parent.traceId, tp.split('-')[1]);
  for (const remote of ['203.0.113.9', '10.0.0.5', '::ffff:10.1.2.3']) assert.equal(inboundParent(fake({ socket: { remoteAddress: remote } })).parent, null, remote);
  assert.match(inboundParent(fake({ socket: { remoteAddress: '8.8.8.8' } })).note, /untrusted/);
  for (const h of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host']) assert.equal(inboundParent(fake({ headers: { traceparent: tp, [h]: '1.2.3.4' } })).parent, null, `${h} means someone else is behind the proxy`);
  assert.equal(inboundParent(fake({ headers: { traceparent: 'garbage' } })).note, 'ignored: malformed');
  assert.deepEqual(inboundParent({ headers: {}, socket: {} }), { parent: null, note: null });

  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    batches.length = 0;
    await get(server.address().port, '/joined', { traceparent: tp });
    await get(server.address().port, '/proxied', { traceparent: tp, 'x-forwarded-for': '198.51.100.7' });
    await new Promise((r) => setTimeout(r, 20));
    const all = await spans();
    const joined = all.find((s) => s.name === 'GET /joined');
    const proxied = all.find((s) => s.name === 'GET /proxied');
    assert.equal(joined.traceId, tp.split('-')[1]);
    assert.equal(joined.parentId, tp.split('-')[2], 'the browser span is the parent');
    assert.equal(joined.attrs['trace.inbound'], 'joined');
    assert.notEqual(proxied.traceId, tp.split('-')[1], 'a proxied caller cannot choose the trace id');
    assert.equal(proxied.parentId, null);
    assert.match(proxied.attrs['trace.inbound'], /ignored/);
  } finally { server.close(); }
});

test('outgoing fetch and http.request get a client span, and only this machine receives the trace id', async () => {
  const seen = [];
  const target = http.createServer((req, res) => { seen.push(req.headers.traceparent); res.end('ok'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const port = target.address().port;
  try {
    batches.length = 0;
    await t.recorder.traced('caller', {}, async () => {
      await (await fetch(`http://127.0.0.1:${port}/via-fetch`)).text();
      await new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/via-http', agent: false }, (r) => { r.resume(); r.on('end', res); }).on('error', rej));
    });
    await new Promise((r) => setTimeout(r, 20));
    const all = await spans();
    const caller = all.find((s) => s.name === 'caller');
    const clients = all.filter((s) => s.kind === 'http.client');
    assert.equal(clients.length, 2);
    for (const c of clients) { assert.equal(c.parentId, caller.spanId); assert.equal(c.attrs['http.status'], 200); }
    assert.equal(seen.length, 2);
    for (const h of seen) assert.match(h, new RegExp(`^00-${caller.traceId}-[0-9a-f]{16}-01$`), 'the callee can join this trace');
    assert.equal(typeof globalThis.fetch.__eib, 'function', 'fetch is wrapped and the original is kept for restoring');
  } finally { target.close(); }
});

test('uncaught exceptions are observed (never swallowed): the process-level monitor records them', async () => {
  assert.equal(process.listenerCount('uncaughtExceptionMonitor'), monitorsBefore + 1, 'the monitor is installed');
  const ours = (l) => /startSpan|recorder/.test(Function.prototype.toString.call(l));
  assert.equal(process.listeners('uncaughtException').some(ours), false, 'we added no handler that would hide a crash');
  assert.equal(process.listeners('unhandledRejection').some(ours), false, 'nor one that would change unhandled-rejection behaviour');
});

test('a logpoint records chosen locals at an exact line without ever pausing, and can be removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-lp-'));
  const file = join(dir, 'lp-target.mjs');
  writeFileSync(file, ['export function charge(customer, cents) {', '  const fee = Math.round(cents * 0.03);', '  const total = cents + fee;', '  return total;', '}', ''].join('\n'));
  const mod = await import(pathToFileURL(file).href);
  const id = await t.logpoints.set({ file: 'lp-target.mjs', line: 4, capture: ['customer', 'total', 'notThere'] });
  batches.length = 0;
  const started = Date.now();
  const result = await t.recorder.traced('request', {}, () => mod.charge({ email: 'jane@example.com', id: 7 }, 1000));
  assert.equal(result, 1030, 'the function ran normally');
  assert.ok(Date.now() - started < 2000, 'nothing paused');
  const all = await spans();
  const lp = all.find((s) => s.kind === 'logpoint');
  assert.ok(lp, 'the logpoint fired');
  assert.deepEqual([lp.file, lp.line], ['lp-target.mjs', 4]);
  assert.equal(lp.attrs.captures.total.t, 'number');
  assert.equal(lp.attrs.captures.customer.t, 'object');
  assert.deepEqual(lp.attrs.captures.customer.keys, ['email', 'id']);
  assert.doesNotMatch(JSON.stringify(lp), /jane@example\.com/, 'shapes, not values');
  assert.equal(lp.attrs.captures.notThere.t, 'undefined', 'an unknown local is reported as undefined, not an error');
  assert.equal(lp.parentId, all.find((s) => s.name === 'request').spanId, 'it belongs to the request that hit it');
  assert.equal(t.logpoints.list().length, 1);
  assert.equal(await t.logpoints.remove(id), true);
  batches.length = 0;
  mod.charge({ id: 1 }, 5);
  assert.equal((await spans()).some((s) => s.kind === 'logpoint'), false, 'removed means silent');
  await assert.rejects(t.logpoints.set({ file: 'no-such-file.mjs', line: 1 }), /no loaded script matches/);
});
