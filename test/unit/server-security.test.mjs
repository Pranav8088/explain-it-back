// Security and reliability regressions for the HTTP surface: the mounted handler and `mikiwame serve --static`.
// Everything goes over real sockets, the way an attacker or a broken client would send it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler, isLocalRequest } from '../../server/explain-server.js';
import { cmdServe } from '../../cli/commands.js';

const SHOP = join(import.meta.dirname, '../../demo/shop');
const index = buildIndex(SHOP, { git: false });
const JSON_HEADERS = { 'content-type': 'application/json' };
const question = (extra = {}) => JSON.stringify({ messages: [{ role: 'user', content: 'how does subscribe work?' }], ...extra });

/** Any request that escapes the handler as an unhandled rejection or exception fails the test. */
function watchProcess() {
  const escaped = [];
  const onErr = (e) => escaped.push(e);
  process.on('unhandledRejection', onErr);
  process.on('uncaughtException', onErr);
  return () => { process.off('unhandledRejection', onErr); process.off('uncaughtException', onErr); return escaped; };
}

/** A host app that mounts the handler the way the README shows: no try/catch of its own. */
async function withHandler(opts, fn) {
  const calls = [];
  const askFn = opts.askFn || (async ({ system, messages }) => { calls.push({ system, messages }); return `answer to: ${messages.at(-1).content}`; });
  const handler = createExplainHandler({ index, askFn, dev: 'open', perMinute: 0, onError: () => {}, ...opts });
  const server = http.createServer(async (req, res) => { if (await handler(req, res)) return; res.writeHead(418).end('host app'); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  const stop = watchProcess();
  try {
    await fn({ port, calls, server });
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    const escaped = stop();
    assert.deepEqual(escaped.map(String), [], 'no error escaped the handler');
  }
}

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Sends bytes as-is (no client-side validation) and returns the status line's code. */
function raw(port, text) {
  return new Promise((resolve) => {
    let data = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    s.setEncoding('latin1');
    s.on('data', (c) => (data += c));
    const done = () => resolve({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(data)?.[1]) || null, data });
    s.on('end', done);
    s.on('error', done);
    s.setTimeout(3000, () => { s.destroy(); done(); });
  });
}

// ---------- malformed input never takes the host app down ----------

test('malformed request targets do not crash an app that mounts the handler', () =>
  withHandler({ dev: 'open' }, async ({ port }) => {
    // Absolute-form target that the URL parser rejects (was an unhandled rejection: P2b).
    const bad = await raw(port, 'GET http://[::1/explain/config HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.ok(bad.status, 'got an HTTP answer');
    const enc = await raw(port, 'GET /explain/%E0%A4%A HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.equal(enc.status, 404);
    const alive = await request(port, { path: '/explain/config', headers: { host: 'localhost' } });
    assert.equal(alive.status, 200, 'still serving after malformed requests');
  }));

test('unexpected methods get 405 with Allow; prototype names are not routes', () =>
  withHandler({ dev: 'open' }, async ({ port }) => {
    const put = await request(port, { method: 'PUT', path: '/explain/ask', headers: JSON_HEADERS, body: question() });
    assert.equal(put.status, 405);
    assert.equal(put.headers.allow, 'POST, OPTIONS');
    assert.equal((await request(port, { path: '/explain/ask' })).status, 405);
    assert.equal((await request(port, { method: 'DELETE', path: '/explain/config' })).status, 405);
    const head = await request(port, { method: 'HEAD', path: '/explain/widget/explain-widget.js' });
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    const opt = await request(port, { method: 'OPTIONS', path: '/explain/ask' });
    assert.equal(opt.status, 204);
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.equal((await request(port, { path: `/explain/${name}` })).status, 404, name);
    }
  }));

test('bodies: only JSON objects, within the size limit, and unknown lenses fall back safely', () =>
  withHandler({ dev: 'open' }, async ({ port, calls }) => {
    const post = (body, headers = JSON_HEADERS) => request(port, { method: 'POST', path: '/explain/ask', headers: { host: 'localhost', ...headers }, body });
    // Cross-site "simple" requests (text/plain, forms) cannot reach the model.
    assert.equal((await post(question(), { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post(question(), { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await post(question(), {})).status, 415);
    assert.equal(calls.length, 0, 'the model was never called for rejected content types');
    for (const body of ['null', '[]', '"text"', '42', '{not json']) assert.equal((await post(body)).status, 400, body);
    assert.equal((await post(JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(300_000) }] }))).status, 413);
    const chunked = await raw(port, `POST /explain/ask HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${(250_000).toString(16)}\r\n${'x'.repeat(250_000)}\r\n0\r\n\r\n`);
    assert.equal(chunked.status, 413, 'size limit also applies without a content-length');
    const proto = await post(question({ mode: 'dev', lens: 'constructor' }));
    assert.equal(proto.status, 200);
    assert.equal(JSON.parse(proto.text).lens, 'explain');
    assert.match(calls.at(-1).system, /Simple explanation/);
  }));

// ---------- developer "open" mode: DNS rebinding and remote access ----------

test('open mode: DNS rebinding (foreign Host) cannot reach source code', () =>
  withHandler({ dev: 'open' }, async ({ port, calls }) => {
    const dev = (headers) => request(port, { method: 'POST', path: '/explain/ask', headers: { ...JSON_HEADERS, ...headers }, body: question({ mode: 'dev' }) });
    for (const host of ['attacker.example', `attacker.example:${port}`, 'localhost.attacker.example', '127.0.0.1.nip.io', 'localhost.', 'xn--localhost']) {
      const r = await dev({ host });
      assert.equal(r.status, 403, `Host: ${host}`);
      assert.match(JSON.parse(r.text).error, /only answers requests from this computer/);
    }
    assert.equal(calls.length, 0, 'no code was sent to the model for a foreign Host');
    for (const host of ['localhost', `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'LOCALHOST']) {
      assert.equal((await dev({ host })).status, 200, `Host: ${host}`);
    }
    // No Host header at all (HTTP/1.0): the request's safety cannot be established.
    const body = question({ mode: 'dev' });
    const noHost = await raw(port, `POST /explain/ask HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    assert.equal(noHost.status, 403);
    // The page config tells the widget the truth.
    const cfg = (host) => request(port, { path: '/explain/config', headers: { host } }).then((r) => JSON.parse(r.text));
    assert.equal((await cfg('attacker.example')).unlocked, false);
    assert.equal((await cfg('localhost')).unlocked, true);
    // There is no anonymous tier any more: a foreign host gets nothing, and the model is never called for it.
    const before = calls.length;
    const foreign = await request(port, { method: 'POST', path: '/explain/ask', headers: { ...JSON_HEADERS, host: 'attacker.example' }, body: question() });
    assert.equal(foreign.status, 403);
    assert.equal(calls.length, before);
  }));

test('open mode: foreign or opaque Origins and proxied requests are refused', () =>
  withHandler({ dev: 'open' }, async ({ port }) => {
    const dev = (headers) => request(port, { method: 'POST', path: '/explain/ask', headers: { ...JSON_HEADERS, host: 'localhost', ...headers }, body: question({ mode: 'dev' }) });
    for (const origin of ['http://attacker.example', 'https://localhost.attacker.example', 'null', 'file://', 'chrome-extension://abc']) {
      assert.equal((await dev({ origin })).status, 403, `Origin: ${origin}`);
    }
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:5173', 'http://[::1]:8080']) {
      assert.equal((await dev({ origin })).status, 200, `Origin: ${origin}`);
    }
    for (const [h, v] of [['x-forwarded-for', '203.0.113.9'], ['forwarded', 'for=203.0.113.9'], ['x-real-ip', '203.0.113.9'], ['x-forwarded-host', 'app.example']]) {
      assert.equal((await dev({ [h]: v })).status, 403, `${h} means a proxy is relaying a remote user`);
    }
  }));

test('isLocalRequest: only a loopback socket counts, whatever the headers claim', () => {
  const req = (remoteAddress, headers = { host: 'localhost' }) => ({ socket: { remoteAddress }, headers });
  assert.equal(isLocalRequest(req('192.168.1.20')), false, 'a LAN client cannot claim to be localhost');
  assert.equal(isLocalRequest(req('203.0.113.9')), false);
  assert.equal(isLocalRequest(req(undefined)), false);
  assert.equal(isLocalRequest(req('127.0.0.1')), true);
  assert.equal(isLocalRequest(req('::1')), true);
  assert.equal(isLocalRequest(req('::ffff:127.0.0.1')), true);
});

// ---------- token guessing and rate limits ----------

test('wrong developer tokens are rate limited, on /config too', () =>
  withHandler({ dev: 'token', devToken: 'right-token', authFailuresPerMinute: 3, trustProxy: true }, async ({ port }) => {
    const cfg = (token, client = '198.51.100.1') => request(port, { path: '/explain/config', headers: { 'x-explain-dev-token': token, 'x-forwarded-for': client } });
    for (let i = 0; i < 3; i++) assert.equal(JSON.parse((await cfg(`guess-${i}`)).text).unlocked, false);
    assert.equal((await cfg('guess-4')).status, 429, 'the 4th wrong token in a minute is refused');
    assert.equal((await cfg('right-token')).status, 429, 'even a right guess is refused while locked out');
    assert.equal(JSON.parse((await cfg('right-token', '198.51.100.2')).text).unlocked, true, 'other clients are not affected');
  }));

test('rate limiter: flooding it with new clients never resets an active one', () =>
  withHandler({ dev: 'token', devToken: 'right-token', perMinute: 2, trustProxy: true, maxTrackedClients: 20 }, async ({ port }) => {
    const ask = (client) => request(port, { method: 'POST', path: '/explain/ask', headers: { ...JSON_HEADERS, 'x-explain-dev-token': 'right-token', 'x-forwarded-for': client }, body: question() });
    assert.equal((await ask('10.0.0.1')).status, 200);
    assert.equal((await ask('10.0.0.1')).status, 200);
    for (let i = 2; i <= 20; i++) assert.equal((await ask(`10.0.1.${i}`)).status, 200);
    assert.equal((await ask('10.0.2.1')).status, 429, 'table full of active clients: new clients wait (fail closed)');
    assert.equal((await ask('10.0.0.1')).status, 429, 'the busy client is still limited (the old code cleared everyone)');
  }));

test('trustProxy keys on the address the proxy saw (last X-Forwarded-For entry), not a spoofable first entry', () =>
  withHandler({ dev: 'token', devToken: 'right-token', perMinute: 1, trustProxy: true }, async ({ port }) => {
    const ask = (xff) => request(port, { method: 'POST', path: '/explain/ask', headers: { ...JSON_HEADERS, 'x-explain-dev-token': 'right-token', 'x-forwarded-for': xff }, body: question() });
    assert.equal((await ask('1.1.1.1, 192.0.2.50')).status, 200);
    assert.equal((await ask('2.2.2.2, 192.0.2.50')).status, 429, 'changing the client-written part does not reset the limit');
    assert.equal((await ask('2.2.2.2, 192.0.2.51')).status, 200, 'a different client behind the same proxy has its own limit');
  }));

// ---------- failures are reported honestly ----------

test('provider failures are 502; bugs in the server are 500 and logged, not blamed on the AI', async () => {
  await withHandler({ askFn: async () => { throw new Error('upstream exploded'); } }, async ({ port }) => {
    const r = await request(port, { method: 'POST', path: '/explain/ask', headers: JSON_HEADERS, body: question() });
    assert.equal(r.status, 502);
    assert.match(JSON.parse(r.text).error, /The AI request failed: upstream exploded/);
  });
  const logged = [];
  const broken = { ...index, docs: null }; // a corrupt index makes retrieval throw a TypeError
  const handler = createExplainHandler({ index: broken, askFn: async () => 'x', dev: 'open', perMinute: 0, onError: (m, e) => logged.push(e) });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const r = await request(server.address().port, { method: 'POST', path: '/explain/ask', headers: JSON_HEADERS, body: question() });
    assert.equal(r.status, 500);
    const msg = JSON.parse(r.text).error;
    assert.doesNotMatch(msg, /AI request failed|TypeError|docs/);
    assert.equal(logged.length, 1);
    assert.ok(logged[0] instanceof TypeError);
  } finally { server.close(); }
});

test('a corrupt index file: config still works, questions get a clear 503', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-sec-'));
  writeFileSync(join(dir, 'index.json'), '{ half written');
  const handler = createExplainHandler({ indexPath: join(dir, 'index.json'), askFn: async () => 'x', dev: 'open', perMinute: 0 });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const port = server.address().port;
    assert.equal((await request(port, { path: '/explain/config' })).status, 200);
    const r = await request(port, { method: 'POST', path: '/explain/ask', headers: JSON_HEADERS, body: question() });
    assert.equal(r.status, 503);
    assert.match(JSON.parse(r.text).error, /could not be read/);
  } finally { server.close(); }
});

// ---------- concurrency, disconnects, shutdown ----------

test('concurrent requests each get their own answer', () =>
  withHandler({ askFn: async ({ messages }) => { await new Promise((r) => setTimeout(r, Math.random() * 30)); return `answer to: ${messages.at(-1).content}`; } }, async ({ port }) => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => request(port, { method: 'POST', path: '/explain/ask', headers: JSON_HEADERS, body: JSON.stringify({ messages: [{ role: 'user', content: `question ${i}` }] }) })));
    results.forEach((r, i) => {
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.text).text, `answer to: question ${i}`);
    });
  }));

test('a client that disconnects mid-answer does not break the server', () => {
  let finished = false;
  return withHandler({ askFn: async () => { await new Promise((r) => setTimeout(r, 200)); finished = true; return 'late'; } }, async ({ port }) => {
    const ctrl = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/explain/ask`, { method: 'POST', headers: JSON_HEADERS, body: question(), signal: ctrl.signal }).catch((e) => e.name);
    setTimeout(() => ctrl.abort(), 50);
    assert.equal(await pending, 'AbortError');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(finished);
    assert.equal((await request(port, { path: '/explain/config' })).status, 200);
  });
});

test('server.close() lets an in-flight answer finish', async () => {
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, askFn: async () => { await new Promise((r) => setTimeout(r, 150)); return 'finished'; } });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const inFlight = request(server.address().port, { method: 'POST', path: '/explain/ask', headers: JSON_HEADERS, body: question() });
  await new Promise((r) => setTimeout(r, 30));
  const closed = new Promise((r) => server.close(r));
  const r = await inFlight;
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.text).text, 'finished');
  await closed;
});

// ---------- mikiwame serve --static ----------

async function staticServer() {
  const dir = mkdtempSync(join(tmpdir(), 'eib-static-'));
  const pub = join(dir, 'public');
  for (const [p, t] of Object.entries({
    'index.html': '<h1>app</h1>', 'app.js': 'console.log(1)', 'sub/index.html': 'sub', 'data.bin': 'bytes',
    '.env': 'SECRET=1', '.git/config': '[core]', '.explain/index.json': '{"symbols":[{"body":"SOURCE-CODE"}]}',
    'ix.json': '{"symbols":[{"body":"SOURCE-CODE"}]}', 'dev-token': 'TEAM-TOKEN',
  })) { mkdirSync(join(pub, p, '..'), { recursive: true }); writeFileSync(join(pub, p), t); }
  writeFileSync(join(dir, 'outside.txt'), 'OUTSIDE');
  const logs = [];
  // The worst realistic setup: the index and token live inside the folder being served.
  const server = await cmdServe({ indexPath: join(pub, 'ix.json'), port: 0, staticDir: pub, dev: 'off', log: (m) => logs.push(m) });
  return { server, port: server.address().port, pub, dir, logs };
}

test('serve --static: malformed paths are a 400, never a crash', async () => {
  const { server, port } = await staticServer();
  const stop = watchProcess();
  try {
    assert.equal((await raw(port, 'GET /%E0%A4%A HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')).status, 400);
    assert.equal((await raw(port, 'GET /%ZZ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')).status, 400);
    assert.equal((await request(port, { path: '/index.html' })).status, 200, 'still serving');
  } finally {
    server.close();
    assert.deepEqual(stop().map(String), []);
  }
});

test('serve --static: never serves dot files, the index, the token, or anything outside the folder', async () => {
  const { server, port, logs } = await staticServer();
  try {
    const get = (path) => request(port, { path });
    for (const path of ['/.env', '/.git/config', '/.explain/index.json', '/ix.json', '/IX.JSON', '/ix.json.', '/ix.json%20', '/ix.json::$DATA', '/dev-token', '/dev-token.',
      '/%2e%2e/outside.txt', '/..%2foutside.txt', '/..%5coutside.txt', '/sub/..%2f..%2foutside.txt', '/%00']) {
      const r = await get(path);
      assert.doesNotMatch(r.text, /SOURCE-CODE|TEAM-TOKEN|SECRET|OUTSIDE|core/, `${path} leaked content`);
      assert.ok([400, 404].includes(r.status), `${path} -> ${r.status}`);
    }
    assert.equal((await get('/')).status, 200);
    assert.equal((await get('/sub/')).status, 200);
    const js = await get('/app.js');
    assert.match(js.headers['content-type'], /javascript/);
    assert.equal(js.headers['x-content-type-options'], 'nosniff');
    assert.equal((await get('/data.bin')).headers['content-type'], 'application/octet-stream', 'unknown types are not sniffed as HTML');
    assert.equal((await request(port, { method: 'POST', path: '/index.html' })).status, 405);
    assert.equal((await request(port, { method: 'HEAD', path: '/app.js' })).text, '');
    assert.ok(logs.some((l) => /index is inside --static/.test(l)), 'the risky layout is pointed out at startup');
  } finally { server.close(); }
});

test('serve --static: a symlink pointing out of the folder is not followed', async (t) => {
  const { server, port, pub, dir } = await staticServer();
  try {
    try { symlinkSync(join(dir, 'outside.txt'), join(pub, 'link.txt'), 'file'); } catch (e) { return t.skip(`cannot create symlinks on this machine (${e.code})`); }
    const r = await request(port, { path: '/link.txt' });
    assert.equal(r.status, 404);
    assert.doesNotMatch(r.text, /OUTSIDE/);
  } finally { server.close(); }
});

test('CLI: mikiwame serve starts and answers; a busy port exits 1 with a clear message', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const cli = join(import.meta.dirname, '../../cli/explain.js');
  const dir = mkdtempSync(join(tmpdir(), 'eib-cli-serve-'));
  const child = spawn(process.execPath, [cli, 'serve', '--port', '0', '--index', join(dir, 'ix.json'), '--dev', 'off'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (c) => { out += c; const m = /at http:\/\/127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(Number(m[1])); });
      child.on('exit', (code) => reject(new Error(`exited early (${code}): ${out}`)));
      setTimeout(() => reject(new Error('did not start')), 10_000);
    });
    const cfg = await request(port, { path: '/explain/config' });
    assert.equal(cfg.status, 200);
    const busy = spawnSync(process.execPath, [cli, 'serve', '--port', String(port), '--index', join(dir, 'ix.json'), '--dev', 'off'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /already in use/);
    assert.doesNotMatch(busy.stderr, /at Server|node:net/, 'no stack trace');
  } finally { child.kill(); }
});

test('serve: a busy port is a clear error, not a crash', async () => {
  const blocker = http.createServer();
  await new Promise((ok) => blocker.listen(0, '127.0.0.1', ok));
  try {
    const dir = mkdtempSync(join(tmpdir(), 'eib-port-'));
    await assert.rejects(cmdServe({ indexPath: join(dir, 'ix.json'), port: blocker.address().port, dev: 'off', log: () => {} }), /already in use/);
  } finally { blocker.close(); }
});
