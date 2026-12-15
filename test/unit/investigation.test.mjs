import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanNet, redactBody, redactHeaders, redactUrl } from '../../src/trace/net.js';
import { validateSpan } from '../../src/trace/schema.js';
import { createSqliteTraceStore } from '../../src/trace/sqlite-store.js';
import { createTraceStore } from '../../src/trace/store.js';
import { buildFlow, flowForModel, roleOf, samePath } from '../../src/investigate/flow.js';
import { newSpanId, newTraceId } from '../../src/trace/ids.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv';

test('bodies: values are redacted by key name, secret-looking strings by shape, shape is kept', () => {
  const out = JSON.parse(redactBody(JSON.stringify({ email: 'a@b.com', password: 'hunter2', token: 'x', user: { id: 7, name: 'Ann', apiKey: 'k', note: `see ${JWT}` }, items: [1, 2, 3] }), 'application/json'));
  assert.equal(out.email, '[REDACTED]'); assert.equal(out.password, '[REDACTED]'); assert.equal(out.token, '[REDACTED]');
  assert.equal(out.user.id, 7); assert.equal(out.user.name, 'Ann'); assert.equal(out.user.apiKey, '[REDACTED]');
  assert.ok(!out.user.note.includes('eyJ'), 'a JWT hiding in an ordinary field is still removed');
  assert.deepEqual(out.items, [1, 2, 3]);
});
test('bodies: form posts, HTML, truncation and cut-off JSON never leak', () => {
  assert.deepEqual(JSON.parse(redactBody('user=ann&password=hunter2', 'application/x-www-form-urlencoded')), { user: 'ann', password: '[REDACTED]' });
  assert.match(redactBody('<!doctype html><html>secret page</html>', 'text/html', { bytes: 40 }), /HTML page, 40 bytes/);
  assert.ok(redactBody(JSON.stringify({ a: 'x'.repeat(9000) }), 'application/json').length < 4100);
  assert.ok(!redactBody(`{"password":"hunter2","x":"${'y'.repeat(9000)}`, 'application/json').includes('hunter2'), 'cut-off JSON is scrubbed as text');
  assert.equal(redactBody(undefined), undefined);
});
test('headers: secrets by name, cookies, our own traceparent dropped, names lower-cased', () => {
  const h = redactHeaders({ Authorization: 'Bearer abc', Cookie: 'sid=1', 'X-Api-Key': 'k', 'X-Session-Id': 's', 'Content-Type': 'application/json', traceparent: '00-a-b-01', 'X-Client': '1.0' });
  assert.deepEqual(h, { authorization: '[REDACTED]', cookie: '[REDACTED]', 'x-api-key': '[REDACTED]', 'x-session-id': '[REDACTED]', 'content-type': 'application/json', 'x-client': '1.0' });
  assert.deepEqual(redactHeaders(new Headers({ Authorization: 'x', Accept: 'a' })), { authorization: '[REDACTED]', accept: 'a' });
});
test('urls: ids and tokens in the path and secrets in the query are replaced', () => {
  const u = redactUrl('http://app.test/users/42/reset/ch_3Nx92kd8Abcd?token=abc123&page=2', 'http://app.test');
  assert.equal(u, '/users/:id/reset/:token?token=[REDACTED]&page=2');
});
test('the server never trusts the sender: cleanNet redacts again, and only http.client spans carry it', () => {
  const net = cleanNet({ url: 'http://x.test/login?password=pw', method: 'post', status: 200, reqHeaders: { authorization: 'Bearer zzz' }, reqBody: '{"password":"hunter2"}', resBody: `{"jwt":"${JWT}","ok":true}`, resHeaders: { 'set-cookie': 'a=b' } }, 'http://x.test');
  const all = JSON.stringify(net);
  for (const s of ['hunter2', 'zzz', 'eyJ', 'a=b', 'pw']) assert.ok(!all.includes(s), `leaked ${s}`);
  assert.equal(net.method, 'POST');
  const span = (kind) => ({ type: 'span', traceId: newTraceId(), spanId: newSpanId(), kind, source: 'browser', name: 'POST /x', t0: Date.now(), durMs: 3, net: { reqBody: '{"password":"hunter2"}' } });
  assert.ok(validateSpan(span('http.client')).span.net);
  assert.equal(validateSpan(span('function')).span.net, undefined);
  assert.ok(!JSON.stringify(validateSpan(span('http.client')).span).includes('hunter2'));
});
for (const [name, make] of [['memory', () => createTraceStore()], ['sqlite', () => createSqliteTraceStore({ path: ':memory:' })]]) {
  test(`[${name}] a request's redacted detail survives storage`, () => {
    const s = make(); const traceId = newTraceId(); const spanId = newSpanId();
    s.addBatch([{ type: 'span', traceId, spanId, kind: 'http.client', source: 'browser', name: 'POST /api/login', t0: Date.now(), durMs: 12, attrs: { 'http.status': 401 }, net: { url: '/api/login', status: 401, reqBody: '{"password":"p"}', resBody: '{"error":"no"}' } }]);
    const t = s.get(traceId);
    assert.equal(JSON.parse(t.spansFlat[0].net.reqBody).password, '[REDACTED]');
    assert.equal(JSON.parse(t.spansFlat[0].net.resBody).error, 'no');
    s.close?.();
  });
}

test('samePath and roleOf', () => {
  assert.ok(samePath('/api/users/:id', '/api/users/{id}')); assert.ok(samePath('/api/auth/login', '/auth/login'));
  assert.ok(!samePath('/api/login', '/api/logout')); assert.ok(!samePath('/a/b', '/a/b/c'));
  assert.equal(roleOf('server/middleware/validateLogin.js', 'validateLogin'), 'middleware');
  assert.equal(roleOf('server/services/authService.js', 'authenticate'), 'service');
  assert.equal(roleOf('server/db/userRepository.js', 'findUserByEmail'), 'database');
  assert.equal(roleOf('server/controllers/authController.js', 'loginController'), 'controller');
  assert.equal(roleOf('lib/util.js', 'format'), 'other');
});

const T = Date.now();
const sp = (o) => ({ type: 'span', v: 1, provenance: 'observed', parentId: null, durMs: 5, outcome: 'ok', ...o });
function trace(spans) { const t0 = Math.min(...spans.map((s) => s.t0)); return { traceId: 'a'.repeat(32), name: 'click', t0, durMs: 100, spansFlat: spans }; }
const INDEX = { files: [], symbols: [{ id: 'h', name: 'loginHandler', file: 'api/login.js', line: 3, end: 9 }, { id: 'db', name: 'getUser', file: 'api/db.js', line: 1, end: 4 }], calls: [['h', 'db', 'import']], routes: [{ method: 'POST', path: '/api/login', file: 'api/login.js', line: 3, handler: 'h', handlerVia: 'import' }], clientCalls: [{ method: 'POST', path: '/api/login', file: 'app.js', line: 9, from: null, route: 0 }], docs: [] };

test('flow: only what the recording shows is observed; the rest is labelled static or not observed, never invented', () => {
  const click = sp({ traceId: 'a'.repeat(32), spanId: '1'.repeat(16), kind: 'dom.event', source: 'browser', name: 'click button#go', t0: T, attrs: { tag: 'button', id: 'go', label: 'Go' } });
  const req = sp({ traceId: 'a'.repeat(32), spanId: '2'.repeat(16), parentId: '1'.repeat(16), kind: 'http.client', source: 'browser', name: 'POST /api/login', t0: T + 5, durMs: 30, attrs: { 'http.method': 'POST', 'http.path': '/api/login', 'http.status': 401 }, net: { url: '/api/login', status: 401 } });
  const f = buildFlow({ trace: trace([click, req]), index: INDEX });
  const by = Object.fromEntries(f.stages.map((s) => [s.key, s]));
  assert.equal(by.click.state, 'observed'); assert.equal(by.request.state, 'observed'); assert.equal(by.response.state, 'observed');
  assert.equal(by.route.state, 'static', 'the backend was not recorded: the route comes from the index and says so');
  assert.equal(by.ui.state, 'not_observed');
  assert.deepEqual(f.requests[0].steps.map((s) => s.name), ['loginHandler', 'getUser'], 'static call chain, flagged as static');
  assert.ok(f.requests[0].steps.every((s) => s.static));
  assert.equal(f.requests[0].backend.state, 'static'); assert.equal(f.requests[0].frontend.state, 'static');
  assert.ok(f.notes.some((n) => /Only the browser side was recorded/.test(n)));
  assert.ok(f.requests[0].failed);
  const text = flowForModel(f, { refOf: (id) => (id === req.spanId ? 'R2' : null) });
  assert.match(text, /STATIC \(code index, not proof it ran\)/); assert.match(text, /NOT OBSERVED/); assert.match(text, /<request n="1" ref="R2">/);
});
test('flow: with a recorded backend the steps are observed, in order, and a missing function is simply absent', () => {
  const tid = 'b'.repeat(32);
  const client = sp({ traceId: tid, spanId: '2'.repeat(16), kind: 'http.client', source: 'browser', name: 'POST /api/login', t0: T, durMs: 40, attrs: { 'http.method': 'POST', 'http.path': '/api/login', 'http.status': 200 } });
  const server = sp({ traceId: tid, spanId: '3'.repeat(16), parentId: client.spanId, kind: 'http.server', source: 'node', name: 'POST /api/login', t0: T + 3, durMs: 30, attrs: { 'http.method': 'POST', 'http.path': '/api/login', 'http.status': 200 } });
  const a = sp({ traceId: tid, spanId: '4'.repeat(16), parentId: server.spanId, kind: 'function', source: 'node', name: 'loginHandler', fn: 'loginHandler', file: 'api/login.js', line: 3, t0: T + 4, durMs: 20 });
  const b = sp({ traceId: tid, spanId: '5'.repeat(16), parentId: a.spanId, kind: 'function', source: 'node', name: 'getUser', fn: 'getUser', file: 'api/db.js', line: 1, t0: T + 6, durMs: 8 });
  const f = buildFlow({ trace: { ...trace([client, server, a, b]), traceId: tid }, index: INDEX });
  assert.equal(f.requests[0].backend.state, 'observed');
  assert.deepEqual(f.requests[0].steps.map((s) => [s.name, s.role, s.roleBasis, !!s.static]), [['loginHandler', 'controller', 'route', false], ['getUser', 'database', 'name', false]]);
  assert.ok(!f.notes.some((n) => /Only the browser side/.test(n)));
});
test('flow: a click that made no request yields no requests and says so', () => {
  const click = sp({ traceId: 'c'.repeat(32), spanId: '1'.repeat(16), kind: 'dom.event', source: 'browser', name: 'click h1', t0: T, attrs: { tag: 'h1' } });
  const f = buildFlow({ trace: { ...trace([click]), traceId: 'c'.repeat(32) }, index: INDEX });
  assert.equal(f.requests.length, 0); assert.deepEqual(f.stages.map((s) => s.key), ['click']);
  assert.ok(f.notes.some((n) => /No network request was made/.test(n)));
});
