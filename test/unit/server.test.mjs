import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex } from '../../src/indexer/build.js';
import { locateElement, retrieveForDev, retrieveForUser, search } from '../../src/retrieve.js';
import { createExplainHandler } from '../../server/explain-server.js';

const SHOP = join(import.meta.dirname, '../../demo/shop');
const index = buildIndex(SHOP, { git: false });
const SUBSCRIBE = { tag: 'button', id: 'sub', testId: 'subscribe-button', text: 'Subscribe' };

test('locateElement maps a clicked button to its markup and its event handler', () => {
  const loc = locateElement(index, SUBSCRIBE);
  assert.ok(loc.matches.some((m) => m.file === 'public/index.html' && m.how === 'test id'));
  assert.deepEqual(loc.handlers.map((s) => s.name), ['handleSubscribe']);
});

test('retrieveForDev follows click -> handler -> API -> route -> service -> db, plus the decision record', () => {
  const r = retrieveForDev(index, { question: 'how does this work?', element: SUBSCRIBE });
  const order = [...r.context.matchAll(/symbol="([^"]+)"/g)].map((m) => m[1]);
  for (const n of ['handleSubscribe', 'subscribeRoute', 'createSubscription', 'findActiveSubscription', 'insertSubscription']) assert.ok(order.includes(n), `missing ${n} in ${order}`);
  assert.ok(order.indexOf('handleSubscribe') < order.indexOf('subscribeRoute') && order.indexOf('subscribeRoute') < order.indexOf('createSubscription'), order.join(' > '));
  assert.ok(!order.includes('handleAddToCart'), 'unrelated code stays out');
  assert.match(r.context, /calls POST \/api\/subscribe .* handled by POST \/api\/subscribe \(server\/routes\.js:6\)/);
  assert.match(r.context, /type="architecture-decision"[\s\S]*charging some people twice/);
  assert.match(r.context, /\n  10    const existing = findActiveSubscription\(email\);/, 'code keeps real line numbers');
  assert.ok(r.sources.some((s) => s.file === 'server/services/billing.js'));
});

test('retrieveForDev works from a plain question, and in other languages', () => {
  const r = retrieveForDev(index, { question: 'how are welcome emails sent?' });
  assert.match(r.context, /symbol="WelcomeMailer\.send_welcome"/);
  assert.match(r.context, /render_welcome/);
  // Unknown words find nothing. (Both tokens must be nonsense: the demo's own files may contain any real word.)
  assert.equal(search(index, 'zzqxjv-qqvxzz').length, 0);
});

test('retrieveForUser returns help docs only: no code, no internals', () => {
  const r = retrieveForUser(index, { question: 'how do I subscribe?' });
  assert.match(r.context, /Help for users/);
  assert.doesNotMatch(r.context, /<code|createSubscription|idempotency/);
});

async function withServer(opts, fn) {
  const calls = [];
  const askFn = async ({ system, messages }) => { calls.push({ system, messages }); return '**Answer** from fake model'; };
  const handler = createExplainHandler({ index, askFn, ...opts });
  const server = http.createServer(async (req, res) => { if (!(await handler(req, res))) res.writeHead(418).end(); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try { await fn({ base, post, calls }); } finally { server.close(); }
}

const ask = (extra) => ({ messages: [{ role: 'user', content: 'how does this work?' }], ...extra });

test('server: user mode answers from help docs and never sends code to the model', () =>
  withServer({ dev: 'token', devToken: 's3cret' }, async ({ post, calls }) => {
    const res = await post('/explain/ask', ask({ mode: 'user', element: SUBSCRIBE, page: { url: 'http://x/', title: 'Shop' } }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.text, '**Answer** from fake model');
    assert.deepEqual(data.sources, []);
    assert.match(calls[0].system, /Never reveal source code/);
    assert.doesNotMatch(calls[0].system, /<code |createSubscription/);
  }));

test('server: dev mode needs the token; with it the model gets the code chain and the lens', () =>
  withServer({ dev: 'token', devToken: 's3cret' }, async ({ base, post, calls }) => {
    assert.equal((await post('/explain/ask', ask({ mode: 'dev' }))).status, 403);
    assert.equal((await post('/explain/ask', ask({ mode: 'dev' }), { 'x-explain-dev-token': 'wrong' })).status, 403);
    const res = await post('/explain/ask', ask({ mode: 'dev', lens: 'why', element: SUBSCRIBE }), { 'x-explain-dev-token': 's3cret' });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.sources.some((s) => s.name === 'createSubscription'));
    assert.match(calls[0].system, /Recorded reasons/);
    assert.match(calls[0].system, /createSubscription/);
    const cfg = await (await fetch(`${base}/explain/config`, { headers: { 'x-explain-dev-token': 's3cret' } })).json();
    assert.deepEqual([cfg.modes.dev, cfg.devUnlocked, cfg.ai], ['token', true, true]);
    assert.ok(cfg.lenses.why);
  }));

test('server: overview, quiz focus, validation, static files and errors', () =>
  withServer({ dev: 'open' }, async ({ base, post, calls }) => {
    const ov = await post('/explain/overview', {});
    assert.equal(ov.status, 200);
    assert.match(calls.at(-1).system, /architecture overview/);
    assert.match(calls.at(-1).system, /POST \/api\/subscribe/);

    await post('/explain/ask', { mode: 'dev', lens: 'quiz', focus: 'Subscribe', messages: [{ role: 'user', content: 'Start the quiz. Ask question 1 of 3.' }] });
    assert.match(calls.at(-1).system, /ONE question per turn/);
    assert.match(calls.at(-1).system, /handleSubscribe/, 'retrieval uses the quiz focus, not the quiz text');

    assert.equal((await post('/explain/ask', '{not json')).status, 400);
    assert.equal((await post('/explain/ask', { messages: [] })).status, 400);
    assert.equal((await post('/explain/ask', { messages: [{ role: 'assistant', content: 'hi' }] })).status, 400);
    assert.equal((await post('/explain/ask', { messages: [{ role: 'user', content: 'x'.repeat(300_000) }] })).status, 413);

    const w = await fetch(`${base}/explain/widget/explain-widget.js`);
    assert.equal(w.status, 200);
    assert.match(w.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${base}/explain/src/indexer/build.js`)).status, 404, 'only browser files are served');
    assert.equal((await fetch(`${base}/explain/../package.json`)).status, 418, 'outside /explain is not handled');
    assert.equal((await fetch(`${base}/other`)).status, 418);
  }));

test('server: rate limit, no AI configured, dev off, AI failure', async () => {
  await withServer({ perMinute: 2 }, async ({ post }) => {
    await post('/explain/ask', ask());
    await post('/explain/ask', ask());
    assert.equal((await post('/explain/ask', ask())).status, 429);
  });
  const h = createExplainHandler({ index, llm: null });
  const server = http.createServer((req, res) => h(req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/explain/ask`, { method: 'POST', body: JSON.stringify(ask()) });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /no AI provider/);
  server.close();
  await withServer({}, async ({ post }) => {
    const res = await post('/explain/ask', ask({ mode: 'dev' }));
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /turned off/);
  });
  await withServer({ askFn: async () => { throw new Error('upstream 500'); } }, async ({ post }) => {
    const res = await post('/explain/ask', ask());
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /upstream 500/);
  });
});

test('CLI: index, ask --dry-run and overview --dry-run on a repo', () => {
  const cli = join(import.meta.dirname, '../../cli/explain.js');
  const out = join(mkdtempSync(join(tmpdir(), 'eib-ix-')), 'index.json');
  assert.match(execFileSync('node', [cli, 'index', SHOP, '--out', out], { encoding: 'utf8' }), /Indexed \d+ files \(javascript/);
  const askOut = execFileSync('node', [cli, 'ask', 'why', 'no', 'double', 'charge?', '--index', out, '--lens', 'why', '--dry-run'], { encoding: 'utf8' });
  assert.match(askOut, /Recorded reasons/);
  assert.match(askOut, /createSubscription/);
  assert.match(askOut, /USER:\nwhy no double charge\?/);
  assert.match(execFileSync('node', [cli, 'overview', '--index', out, '--dry-run'], { encoding: 'utf8' }), /<most_connected_code>/);
  assert.throws(() => execFileSync('node', [cli, 'ask', 'x', '--index', join(tmpdir(), 'nope.json')], { stdio: 'pipe' }), /No code index/);
});

test('nearby context never drops an exact id match (the handler file has no headings)', () => {
  const r = retrieveForDev(index, { question: 'explain', element: { ...SUBSCRIBE, near: ['Pricing'] } });
  assert.match(r.context, /symbol="handleSubscribe"/);
  assert.match(r.context, /symbol="createSubscription"/);
});

test('server: the bugs lens gets the bug-hunting rules and static signals for the code shown', () =>
  withServer({ dev: 'open' }, async ({ post, calls }) => {
    const res = await post('/explain/ask', ask({ mode: 'dev', lens: 'bugs', element: SUBSCRIBE }));
    assert.equal(res.status, 200);
    assert.match(calls[0].system, /Hunt for REAL bugs/);
    assert.match(calls[0].system, /createSubscription/);
    const cfg = await post('/explain/ask', ask({ mode: 'user', lens: 'bugs' }));
    assert.equal(cfg.status, 200);
    assert.doesNotMatch(calls[1].system, /Hunt for REAL bugs|<code /, 'user mode never gets code, even with the bugs lens');
  }));
