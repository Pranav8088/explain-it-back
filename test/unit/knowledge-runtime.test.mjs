// Runtime Screen Intelligence, engine side: recorded clicks as corroborating evidence, and the screen map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KnowledgeEngine, openKnowledge } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { cleanRequests } from '../../src/knowledge/runtime.js';
import { MemoryStore } from '../../src/knowledge/store.js';
import { sanitizeRequestUrl } from '../../src/sanitize-path.js';

const SHOP = fileURLToPath(new URL('../../demo/shop/', import.meta.url));
const skip = !KnowledgeEngine.available() && 'needs Node >= 22.5 (node:sqlite)';
const ADD = { id: 'add-to-cart', text: 'Add to cart', tag: 'button' };

function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'eib-rt-'));
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
  return d;
}
async function engineFor(root) {
  const e = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder() });
  await e.build({ graph: false, git: false });
  return e;
}
async function shop() {
  const d = mkdtempSync(join(tmpdir(), 'eib-rt-'));
  cpSync(SHOP, d, { recursive: true, filter: (s) => !/[\\/]\.explain([\\/]|$)/.test(s) });
  return engineFor(d);
}

test('paths are sanitized: emails, tokens, ids and query strings never get stored', () => {
  assert.deepEqual(sanitizeRequestUrl('/users/jane@x.com/orders?token=abc'), { path: '/users/:email/orders', host: null });
  assert.equal(sanitizeRequestUrl('/reset/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.c2lnbmF0dXJl').path, '/reset/:token');
  assert.equal(sanitizeRequestUrl('/api/items/42').path, '/api/items/:id');
  assert.equal(sanitizeRequestUrl('/o/550e8400-e29b-41d4-a716-446655440000').path, '/o/:id');
  assert.deepEqual(sanitizeRequestUrl('https://api.stripe.com/v1/charges/ch_3Nx92kd8ZZ', 'http://localhost:3000'), { path: '/v1/charges/:token', host: 'api.stripe.com' });
  assert.equal(sanitizeRequestUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeRequestUrl('/api/cart/kb-1').path, '/api/cart/kb-1', 'ordinary slugs survive');
});

test('the server re-validates recordings: bad methods, statuses and oversized input are dropped or capped', () => {
  const out = cleanRequests([
    { method: 'EVIL', path: '/x' },
    { method: 'post', path: '/users/a@b.co?x=1', status: 999, ms: -4 },
    { method: 'GET', path: '/' + 'a/'.repeat(500) },
    ...Array.from({ length: 40 }, () => ({ method: 'GET', path: '/ok', status: 200 })),
  ]);
  assert.equal(out[0].method, 'POST');
  assert.equal(out[0].path, '/users/:email');
  assert.equal(out[0].status, null);
  assert.equal(out[0].ms, null);
  assert.ok(out[1].path.length <= 300);
  assert.ok(out.length <= 20);
  assert.equal(cleanRequests('nope').length, 0);
});

test('a recorded click corroborates the code path but never upgrades an inferred link to verified', { skip }, async () => {
  const e = await shop();
  const before = e.retrieve({ question: 'How does adding to the cart work?', element: ADD });
  const staticEdge = before.flow.find((f) => f.type === 'REQUESTS' && f.toName === 'POST /api/cart/:sku');
  assert.equal(staticEdge.label, 'inferred', 'the HTTP method of this fetch cannot be read from the code');
  const r = e.observe({ element: ADD, page: { url: 'http://localhost/index.html' }, requests: [{ method: 'POST', path: '/api/cart/kb-1', status: 200, ms: 12 }] });
  assert.equal(r.observed[0].route.name, 'POST /api/cart/:sku');
  assert.equal(r.observed[0].match, 'exact');
  const after = e.retrieve({ question: 'How does adding to the cart work?', element: ADD });
  const edge = after.flow.find((f) => f.type === 'REQUESTS' && f.toName === 'POST /api/cart/:sku');
  assert.ok(edge.provenances.includes('runtime-observed'));
  assert.equal(edge.label, 'inferred', 'client-reported evidence corroborates, it does not confirm');
  assert.ok(after.gaps.some((g) => g.type === 'runtime' && /matching what the code shows/.test(g.text)));
  e.close();
});

test('a request only seen at runtime is linked as inferred, and the backend path behind it is still followed', { skip }, async () => {
  const root = repo({
    'web/app.js': "// The URL is built at runtime, so the index cannot link the click to the route.\nasync function placeOrder() {\n  const url = ['', 'api', 'orders'].join('/');\n  return fetch(url, { method: 'POST' });\n}\ndocument.getElementById('order').addEventListener('click', placeOrder);\n",
    'server/routes.js': "import { createOrder } from './orders.js';\nexport function register(app) {\n  app.post('/api/orders', ordersRoute);\n}\nasync function ordersRoute(req, res) {\n  res.json(await createOrder(req.body));\n}\n",
    'server/orders.js': "export async function createOrder(o) {\n  return db.query('INSERT INTO orders (item) VALUES ($1)', [o.item]);\n}\n",
  });
  const e = await engineFor(root);
  const el = { id: 'order', text: 'Order', tag: 'button' };
  e.observe({ element: el, requests: [{ method: 'POST', path: '/api/orders', status: 201, ms: 30 }, { method: 'GET', path: '/api/unknown', status: 404 }, { method: 'POST', path: '/v1/track', host: 'analytics.example.com', status: 200 }] });
  const pkg = e.retrieve({ question: 'What happens when I click Order?', element: el });
  const edge = pkg.flow.find((f) => f.type === 'REQUESTS' && f.toName === 'POST /api/orders');
  assert.equal(edge.provenance, 'runtime-correlated');
  assert.equal(edge.label, 'inferred');
  const names = pkg.items.map((i) => i.qname);
  for (const n of ['placeOrder', 'POST /api/orders', 'ordersRoute', 'createOrder']) assert.ok(names.includes(n), `${n} missing: ${names}`);
  assert.equal(pkg.coverage.stages.find((s) => s.stage === 'api_request').status, 'inferred');
  assert.ok(pkg.gaps.some((g) => /GET \/api\/unknown → 404, which matches no route/.test(g.text)));
  assert.ok(pkg.gaps.some((g) => /third-party service analytics\.example\.com/.test(g.text)));
  e.close();
});

test('recordings are bounded per element', { skip }, async () => {
  const e = await shop();
  for (let i = 0; i < 60; i++) e.observe({ element: ADD, requests: [{ method: 'POST', path: `/api/cart/kb-${i}`, status: 200 }] });
  assert.equal(e.memory.store.db.prepare("SELECT COUNT(*) AS n FROM observations WHERE element_key = 'add-to-cart'").get().n, 50);
  assert.throws(() => e.observe({ element: {}, requests: [] }), /no identifiable element/);
  e.close();
});

test('screen map: connected, form-submit, no handler found, not in the code index, links and fields', { skip }, async () => {
  const root = repo({
    'web/index.html': '<nav><a href="/about">About</a></nav>\n<form id="login-form"><input id="email" placeholder="Email"><button type="submit" id="login">Log in</button></form>\n<button id="save">Save</button>\n<button id="export">Export</button>\n<script src="app.js"></script>\n',
    'web/app.js': "async function save() {\n  return fetch('/api/save', { method: 'POST' });\n}\nasync function login(e) {\n  e.preventDefault();\n}\ndocument.getElementById('save').addEventListener('click', save);\ndocument.getElementById('login-form').addEventListener('submit', login);\n",
    'server/app.js': "app.post('/api/save', saveRoute);\nfunction saveRoute(req, res) { res.json({}); }\n",
  });
  const e = await engineFor(root);
  const m = e.screenMap({ page: { title: 'Home' }, elements: [
    { tag: 'button', id: 'save', text: 'Save' },
    { tag: 'button', id: 'login', text: 'Log in', type: 'submit', form: { id: 'login-form' } },
    { tag: 'button', id: 'export', text: 'Export' },
    { tag: 'button', text: 'Delete account' },
    { tag: 'a', text: 'About', href: '/about' },
    { tag: 'input', id: 'email', placeholder: 'Email' },
    { tag: 'button', id: 'save', text: 'Save' },
  ] });
  const by = (label) => m.rows.find((r) => r.label === label);
  assert.equal(m.rows.length, 6, 'duplicates are merged');
  assert.equal(by('Save').status, 'connected');
  assert.equal(by('Save').requests[0].route, 'POST /api/save');
  assert.equal(by('Log in').status, 'connected');
  assert.equal(by('Log in').via, 'form submit handler');
  assert.equal(by('Export').status, 'no_handler');
  assert.equal(by('Delete account').status, 'not_found');
  assert.equal(by('About').status, 'navigation');
  assert.equal(by('Email').status, 'field');
  assert.match(m.text, /\*\*Not found in the code index\*\* \(1\)/);
  assert.doesNotMatch(m.text, /\b(dead|unused)\b/i, 'never claims an element is dead: the index can miss wiring');
  e.close();
});

test('memory.db written by the previous version (schema 1) is upgraded in place, answers kept', { skip }, async () => {
  const p = join(mkdtempSync(join(tmpdir(), 'eib-rt-')), 'memory.db');
  const m1 = new MemoryStore(p);
  m1.db.exec("DROP TABLE observations; UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  const qid = m1.upsertQuestion({ key: 'k', text: 'q', normalized: 'q', lens: 'explain' });
  m1.close();
  const m2 = new MemoryStore(p);
  assert.equal(m2.question(qid).text, 'q');
  assert.equal(m2.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '2');
  assert.deepEqual(m2.observationsFor('x', null), []);
  m2.close();
});
