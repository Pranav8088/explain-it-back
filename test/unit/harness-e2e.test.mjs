// The harness end to end, with nothing faked except the language model (which is scripted so it can lie):
// a real app process recorded by the real recorder, a real knowledge engine over its code, the real server.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { KnowledgeEngine, openKnowledge } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { formatTraceparent, newSpanId, newTraceId } from '../../src/trace/ids.js';

const skip = KnowledgeEngine.available() ? false : 'needs node:sqlite (Node 22.5+)';
const APP_DIR = join(import.meta.dirname, '..', 'fixtures', 'trace-app');
const REGISTER = pathToFileURL(join(import.meta.dirname, '..', '..', 'src', 'trace', 'register.js')).href;

let engine; let server; let port; let app; let appPort; const calls = []; let script = () => 'default';

before(async () => {
  if (skip) return;
  const index = buildIndex(APP_DIR, { git: false });
  engine = openKnowledge({ codePath: ':memory:', memoryPath: ':memory:', root: APP_DIR, embedder: createHashEmbedder() });
  await engine.build({ graph: false });
  const handler = createExplainHandler({ index, root: APP_DIR, knowledge: engine, dev: 'open', perMinute: 0, traceDb: false, askFn: async (o) => { calls.push(o); return script(o, calls.length); } });
  server = http.createServer((req, res) => handler(req, res).then((h) => { if (!h) res.writeHead(418).end(); }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  app = spawn(process.execPath, ['--import', REGISTER, join(APP_DIR, 'server.js')], { cwd: APP_DIR, windowsHide: true, env: { ...process.env, PORT: '0', EXPLAIN_NO_DOTENV: '1', EXPLAIN_TRACE_LEVEL: 'detailed', EXPLAIN_TRACE_ROOT: APP_DIR, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${port}/explain/trace/ingest` } });
  let out = '';
  appPort = await new Promise((resolve, reject) => { app.stdout.on('data', (d) => { out += d; const m = /LISTENING (\d+)/.exec(out); if (m) resolve(Number(m[1])); }); app.on('exit', (c) => reject(new Error(`app exited ${c}`))); setTimeout(() => reject(new Error('app did not start')), 15000); });
});
after(() => { app?.kill(); server?.close(); engine?.close(); });

const request = (p, { method = 'GET', body, path, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port: p, method, path, agent: false, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
  req.on('error', reject); req.end(data);
});
const ask = async (question, extra = {}) => { const r = await request(port, { method: 'POST', path: '/explain/ask', body: { lens: 'how', messages: [{ role: 'user', content: question }], ...extra } }); return { status: r.status, json: JSON.parse(r.text) }; };
const until = async (fn, ms = 8000) => { for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 40))) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('condition not met'); } };
const refOf = (system, name) => new RegExp(`\\[(R\\d+)\\][^\\n]*${name} ·`).exec(system)?.[1];

let failTrace;
test('record a real failing request and a real successful one', { skip }, async () => {
  failTrace = newTraceId();
  assert.equal((await request(appPort, { method: 'POST', path: '/api/orders', body: {}, headers: { traceparent: formatTraceparent({ traceId: failTrace, spanId: newSpanId() }) } })).status, 400);
  await until(async () => { const r = await request(port, { path: `/explain/trace/get?id=${failTrace}` }); return r.status === 200 && JSON.parse(r.text).trace.spans >= 2; });
  const ok = newTraceId();
  assert.equal((await request(appPort, { path: '/api/gen', headers: { traceparent: formatTraceparent({ traceId: ok, spanId: newSpanId() }) } })).status, 200);
  await until(async () => (await request(port, { path: `/explain/trace/get?id=${ok}` })).status === 200);
});

test('a model that invents execution is caught, repaired once, and the developer sees only supported statements', { skip }, async () => {
  calls.length = 0;
  script = (o, n) => {
    if (n === 1) return 'The `createOrder` route failed and then `insertOrder` was called to save a draft order. It stored the order in the database.';
    const r = refOf(o.system, 'createOrder');
    return `The route runs \`createOrder\` [${r}]. It failed with "sku is required" [${r}]. \`placeOrder\` was not executed in this trace.`;
  };
  const r = await ask('What happened when createOrder failed? Did insertOrder run?');
  assert.equal(r.status, 200);
  assert.equal(calls.length, 2, 'one answer, one repair');
  const repairPrompt = calls[1].messages.at(-1).content;
  assert.match(repairPrompt, /unsupported runtime claim/);
  assert.match(repairPrompt, /insertOrder. was called to save a draft order/);
  assert.equal(r.json.evidence.gate.status, 'repaired');
  assert.doesNotMatch(r.json.text, /draft order|insertOrder\W+was called/);
  assert.match(r.json.text, /It failed with "sku is required"/);
  // what the model was shown, in the first call
  const sys = calls[0].system;
  assert.match(sys, /<runtime_evidence trace="[^"]*" /);
  assert.match(sys, /FAILED ValidationError: sku is required|FAILED Error: sku is required/);
  assert.match(sys, /<runtime_rules>/);
  assert.match(sys, /Use 25 words or fewer in a sentence/, 'the controlled-language rules are part of every request');
  assert.match(sys, /placeOrder[^\n]*INSTRUMENTED BUT NOT EXECUTED/);
  // the deterministic part
  assert.match(r.json.text, /\*\*Evidence notes\*\*/);
  assert.match(r.json.text, /Instrumented but not executed in this trace: .*`placeOrder`/);
  assert.equal(r.json.evidence.recording.used, true);
  assert.equal(r.json.evidence.recording.states.find((s) => s.name === 'placeOrder').state, 'not_run');
  assert.equal(r.json.evidence.recording.states.find((s) => s.name === 'createOrder').state, 'observed');
  assert.ok(r.json.evidence.recording.refs.some((x) => x.name === 'createOrder' && x.outcome === 'error'));
  assert.ok(['medium', 'low'].includes(r.json.evidence.confidence.level), 'a repaired answer is never reported as high confidence');
  assert.match(r.json.evidence.confidence.reasons.join(' '), /gate/);
});

test('an honest, cited answer passes with no repair and no removal', { skip }, async () => {
  calls.length = 0;
  script = (o) => { const r = refOf(o.system, 'createOrder'); return `The route runs \`createOrder\` [${r}]. It stopped with the error "sku is required" [${r}].`; };
  const r = await ask('What happened when createOrder ran?');
  assert.equal(calls.length, 1);
  assert.equal(r.json.evidence.gate.status, 'passed');
  assert.equal(r.json.evidence.gate.removed, 0);
  assert.match(r.json.text, /sku is required/);
});

test('a pinned trace (the one open in the workspace) is the one the model is shown', { skip }, async () => {
  calls.length = 0;
  script = () => 'The code defines `createOrder`.';
  await ask('Explain createOrder', { traceId: failTrace });
  assert.match(calls[0].system, /<runtime_evidence trace="POST \/api\/orders"/);
  calls.length = 0;
  await ask('Explain createOrder', { traceId: 'not-a-trace-id' });
  assert.ok(calls.length >= 1, 'a malformed trace id is ignored, not an error');
});

test('a question about what happened, with no recording at all, is told so and cannot get invented runtime facts', { skip }, async () => {
  const empty = createExplainHandler({ index: buildIndex(APP_DIR, { git: false }), root: APP_DIR, knowledge: engine, dev: 'open', perMinute: 0, traceDb: false, askFn: async (o) => { calls.push(o); return 'The request failed and `createOrder` returned an error. The code defines `createOrder`.'; } });
  const s = http.createServer((req, res) => empty(req, res));
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    calls.length = 0;
    const r = await request(s.address().port, { method: 'POST', path: '/explain/ask', body: { lens: 'how', messages: [{ role: 'user', content: 'What happened when createOrder ran?' }] } });
    const j = JSON.parse(r.text);
    assert.match(calls[0].system, /<runtime_evidence status="none">/);
    assert.equal(j.evidence.recording.used, false);
    assert.doesNotMatch(j.text, /request failed|returned an error/);
    assert.match(j.text, /comes from the code only/);
  } finally { s.close(); empty.close(); }
});

test('the same quality bar on the JSON-index path (no knowledge graph)', { skip }, async () => {
  const handler = createExplainHandler({ index: buildIndex(APP_DIR, { git: false }), root: APP_DIR, knowledge: false, dev: 'open', perMinute: 0, traceDb: false, askFn: async (o) => { calls.push(o); return 'It is defined in `server.js:2` and in `server.js:9999`, and `ghostFn` was called.'; } });
  const s = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    calls.length = 0;
    const r = await request(s.address().port, { method: 'POST', path: '/explain/ask', body: { lens: 'how', messages: [{ role: 'user', content: 'how does matchRoute work' }] } });
    const j = JSON.parse(r.text);
    assert.equal(r.status, 200);
    assert.match(calls[0].system, /Use 25 words or fewer/, 'language rules on this path too');
    assert.ok(j.evidence.gate.violations.some((v) => v.type === 'invalid_citation' && /9999/.test(v.text)));
    assert.doesNotMatch(j.text, /9999/);
  } finally { s.close(); handler.close(); }
});
