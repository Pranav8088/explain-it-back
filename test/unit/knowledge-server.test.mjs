// The server with the knowledge engine: evidence in responses, feedback/promotion, deterministic reports, and the
// same developer-mode gate (token, or provably-local open mode) in front of the new routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startDemo } from '../../demo/shop/run.mjs';
import { KnowledgeEngine } from '../../src/knowledge/index.js';

const skip = !KnowledgeEngine.available() && 'needs Node >= 22.5 (node:sqlite)';

function post(url, route, body, headers = {}) {
  return new Promise((ok, fail) => {
    const u = new URL(`explain/${route}`, url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', host: `127.0.0.1:${u.port}`, ...headers }, agent: false }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', fail);
    req.end(JSON.stringify(body));
  });
}
const SUB = { id: 'sub', testId: 'subscribe-button', text: 'Subscribe', tag: 'button' };
const citing = (calls) => async ({ system }) => {
  calls.push(system);
  const m = [...system.matchAll(/<code ref="E\d+" file="([^"]+)" lines="(\d+)-/g)];
  return `It starts at \`${m[0][1]}:${m[0][2]}\` and saves in \`${m.at(-1)[1]}:${m.at(-1)[2]}\`.`;
};

test('dev answers carry evidence: coverage, gaps, citation check, confidence and an answer id', { skip }, async () => {
  const calls = [];
  const { server, url } = await startDemo({ port: 0, askFn: citing(calls) });
  try {
    const r = await post(url, 'ask', { mode: 'dev', lens: 'flow', messages: [{ role: 'user', content: 'Trace the full flow of this.' }], element: SUB });
    assert.equal(r.status, 200);
    assert.ok(Number.isInteger(r.body.answerId));
    assert.equal(r.body.evidence.status, 'unverified');
    assert.equal(r.body.evidence.coverage.stages.find((s) => s.stage === 'backend_route').status, 'verified');
    assert.equal(r.body.evidence.citations.status, 'valid');
    assert.ok(r.body.citations.every((c) => c.status === 'valid'));
    assert.match(calls[0], /<evidence_package/);
    assert.match(calls[0], /Trace the full flow|numbered chain/, 'lens rules still apply');
    assert.ok(r.body.sources.some((s) => s.file === 'server/services/billing.js' && s.name === 'createSubscription'));

    // Promotion, then reuse without a model call.
    const f = await post(url, 'feedback', { answerId: r.body.answerId, verdict: 'confirm' });
    assert.equal(f.body.status, 'verified');
    const again = await post(url, 'ask', { mode: 'dev', lens: 'flow', messages: [{ role: 'user', content: 'Trace the full flow of this.' }], element: SUB });
    assert.equal(calls.length, 1);
    assert.ok(again.body.evidence.reused);

    // "What did you not find?" is answered from the store.
    const gaps = await post(url, 'ask', { mode: 'dev', messages: [{ role: 'user', content: 'What did you not find?' }], lastAnswerId: r.body.answerId });
    assert.equal(calls.length, 1);
    assert.equal(gaps.body.evidence.deterministic, true);
    const rep = await post(url, 'knowledge', { report: 'unindexed' });
    assert.match(rep.body.text, /Files not indexed/);
  } finally { server.close(); }
});

test('knowledge and feedback routes refuse non-local requests in open mode (DNS rebinding)', { skip }, async () => {
  const { server, url } = await startDemo({ port: 0, askFn: async () => 'x' });
  try {
    for (const route of ['knowledge', 'feedback']) {
      const r = await post(url, route, { report: 'status', answerId: 1, verdict: 'confirm' }, { host: 'evil.example:80', origin: 'http://evil.example' });
      assert.equal(r.status, 403, `${route} must be developer-only`);
    }
  } finally { server.close(); }
});

test('with a token server, feedback needs the token; user mode never touches the engine', { skip }, async () => {
  const calls = [];
  const { server, url } = await startDemo({ port: 0, devToken: 'team-secret', askFn: async ({ system }) => { calls.push(system); return 'ok'; } });
  try {
    assert.equal((await post(url, 'feedback', { answerId: 1, verdict: 'confirm' })).status, 403);
    const u = await post(url, 'ask', { mode: 'user', messages: [{ role: 'user', content: 'how do I subscribe?' }] });
    assert.equal(u.status, 200);
    assert.equal(u.body.answerId, undefined);
    assert.doesNotMatch(calls[0], /<evidence_package|createSubscription/);
  } finally { server.close(); }
});

test('observe and screen are developer-only, re-validate input, and work without an AI provider', { skip }, async () => {
  const { server, url } = await startDemo({ port: 0, askFn: async () => 'x' });
  try {
    for (const route of ['observe', 'screen']) {
      const r = await post(url, route, { element: { id: 'add-to-cart' }, elements: [], requests: [] }, { host: 'evil.example:80', origin: 'http://evil.example' });
      assert.equal(r.status, 403, `${route} must be developer-only`);
    }
    const o = await post(url, 'observe', { element: { id: 'add-to-cart', text: 'Add to cart' }, requests: [{ method: 'POST', path: '/api/cart/kb-1?secret=1', status: 200, ms: 5 }, { method: 'TRACE', path: '/x' }] });
    assert.equal(o.status, 200);
    assert.equal(o.body.observed.length, 1, 'invalid methods are dropped server-side');
    assert.equal(o.body.observed[0].path, '/api/cart/kb-1', 'query strings are dropped server-side');
    assert.equal(o.body.observed[0].route.name, 'POST /api/cart/:sku');
    const s = await post(url, 'screen', { elements: [{ tag: 'button', id: 'sub', text: 'Subscribe' }, { tag: 'button', text: 'Nope' }] });
    assert.equal(s.body.counts.connected, 1);
    assert.equal(s.body.counts.not_found, 1);
    assert.equal((await post(url, 'observe', { requests: [] })).status, 400);
  } finally { server.close(); }
});
