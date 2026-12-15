// `mikiwame start`: the chat icon is added to a running app with no code change, and nothing else about the app changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { askForKey, createAppProxy, injectWidget, parseTarget, providerForKey } from '../../cli/start.js';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const get = (port, path, { method = 'GET', headers = {} } = {}) => new Promise((res, rej) => {
  http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: Buffer.concat(c).toString() })); }).on('error', rej).end();
});

async function withProxy(fn, { appUp = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mk-start-'));
  mkdirSync(join(root, 'src'), { recursive: true }); writeFileSync(join(root, 'src', 'a.js'), 'export const a = 1;\n');
  const app = http.createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'", etag: 'x' }).end('<html><body><h1>Vortex</h1></body></html>');
    if (req.url === '/api/x') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"a":1}');
    if (req.url === '/old') return res.writeHead(302, { location: `http://localhost:${app.address().port}/new` }).end();
    if (req.url === '/echo') { let b = ''; req.on('data', (d) => { b += d; }); return req.on('end', () => res.end(`got:${b}`)); }
    res.writeHead(404).end('nope');
  });
  app.on('upgrade', (req, socket) => {
    // Like Next.js dev: an upgrade whose Origin or Host is an IP address is refused with raw text, not HTTP.
    if (!/^http:\/\/localhost:\d+$/.test(req.headers.origin || 'http://localhost:1') || /^\d+\.\d+\.\d+\.\d+/.test(req.headers.host || '')) { socket.end('Unauthorized'); return; }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`); socket.end();
  });
  const appPort = appUp ? await listen(app) : 1; // port 1: nothing listens
  const explain = createExplainHandler({ index: buildIndex(root, { git: false }), root, dev: 'open', knowledge: false, perMinute: 0, traceDb: false });
  const proxy = createAppProxy({ target: parseTarget(String(appPort)), explain, publicOrigin: 'http://localhost:4500' });
  const port = await listen(proxy);
  try { await fn({ port, appPort }); } finally { proxy.close(); app.close(); explain.close(); }
}

test('HTML pages get the chat icon; the app\'s own page is otherwise untouched', () => withProxy(async ({ port }) => {
  const r = await get(port, '/');
  assert.equal(r.status, 200);
  assert.match(r.body, /<h1>Vortex<\/h1>[\s\S]*explain-widget\.js[\s\S]*<explain-widget server="\/explain"><\/explain-widget><\/body>/);
  assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body), 'content-length matches the changed page');
  assert.equal(r.headers['content-security-policy'], "default-src 'self'", 'the app\'s security policy is kept');
}));
test('non-HTML, POST bodies, statuses and redirects pass through; redirects stay on the proxy', () => withProxy(async ({ port }) => {
  assert.equal((await get(port, '/api/x')).body, '{"a":1}');
  assert.equal((await get(port, '/missing')).status, 404);
  assert.equal((await get(port, '/echo', { method: 'POST' })).body, 'got:');
  const red = await get(port, '/old');
  assert.equal(red.status, 302); assert.equal(red.headers.location, 'http://localhost:4500/new');
}));
test('/explain is the assistant (not the app), and works without any AI key', () => withProxy(async ({ port }) => {
  const c = JSON.parse((await get(port, '/explain/config')).body);
  assert.equal(c.unlocked, true); assert.equal(c.readiness.ai.status === 'ready', false);
  assert.equal((await get(port, '/explain/widget/explain-widget.js')).status, 200);
}));
test('WebSockets (hot reload) are passed through', () => withProxy(async ({ port }) => {
  const status = await new Promise((ok, fail) => {
    const rq = http.request({ host: '127.0.0.1', port, path: '/_next/webpack-hmr', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Origin: 'http://localhost:4500' } });
    rq.on('upgrade', (res, socket) => { socket.destroy(); ok(res.statusCode); }); rq.on('error', fail); rq.on('response', (r) => ok(r.statusCode)); rq.end();
  });
  assert.equal(status, 101);
}));
test('when the app is not running the page says so, still has the icon, and does not crash', () => withProxy(async ({ port }) => {
  const r = await get(port, '/');
  assert.equal(r.status, 502); assert.match(r.body, /not running on port 1/); assert.match(r.body, /explain-widget/);
  assert.equal((await get(port, '/explain/config')).status, 200, 'the assistant itself is unaffected');
}, { appUp: false }));
test('only this computer can be the target; targets parse from a port or URL', () => {
  // The app is addressed as a browser would: Next.js dev answers a WebSocket upgrade from Origin http://127.0.0.1:3000 with a raw "Unauthorized".
  assert.deepEqual(parseTarget('3000'), { host: '127.0.0.1', port: 3000, origin: 'http://localhost:3000', authority: 'localhost:3000' });
  assert.equal(parseTarget('127.0.0.1:3000').origin, 'http://127.0.0.1:3000', 'an explicit address is kept');
  assert.equal(parseTarget('http://localhost:5173').port, 5173);
  for (const bad of ['http://example.com', '10.0.0.5:3000', 'http://169.254.169.254']) assert.throws(() => parseTarget(bad), /this computer/, bad);
  assert.equal(injectWidget('<p>x</p>').endsWith('</explain-widget>'), true);
});
test('the key prompt: provider from the key\'s shape; no question when set or when not a terminal', async () => {
  assert.equal(providerForKey('sk-ant-abc').provider, 'anthropic');
  assert.equal(providerForKey('sk-abc123').provider, 'openai');
  assert.equal(providerForKey('AIzaSyXXXX').provider, 'gemini');
  assert.equal(providerForKey('hello'), null);
  const logs = [];
  const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-' + 'a'.repeat(40) };
  assert.equal((await askForKey({ root: tmpdir(), log: (m) => logs.push(m), env })).configured, true);
  assert.equal((await askForKey({ root: tmpdir(), log: (m) => logs.push(m), env: {}, input: { isTTY: false }, output: { isTTY: false } })).configured, false);
  assert.deepEqual(logs, [], 'nothing was asked');
});
