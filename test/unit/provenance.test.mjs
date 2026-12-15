// Relationships carry how they were established, guesses are never presented as facts,
// and the file:line locations a model writes are checked, not trusted.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PROVENANCE, buildIndex, isConfirmed } from '../../src/indexer/build.js';
import { mergeGraph } from '../../src/indexer/graphify.js';
import { codeOnly } from '../../src/indexer/extract.js';
import { retrieveForDev, traceFlow } from '../../src/retrieve.js';
import { checkCitations } from '../../src/citations.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { cmdAsk } from '../../cli/commands.js';

function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'eib-prov-'));
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
  return d;
}
const edges = (ix) => new Map(ix.calls.map(([a, b, via]) => [`${a.split('#')[1].split(':')[0]}>${b.split('#')[1].split(':')[0]}`, via]));

test('P6: comments, strings and calls on unknown objects never become call links', () => {
  const ix = buildIndex(repo({
    'a/users.js': "export function saveUser(u) {\n  // TODO: maybe call deleteEverything() later\n  log('then run purgeAll() by hand');\n  return u.save();\n}\n",
    'b/files.js': 'export function save(path) {\n  return 1;\n}\n',
    'c/danger.js': 'export function deleteEverything() {\n  return 0;\n}\nexport function purgeAll() {\n  return 0;\n}\n',
  }), { git: false });
  const e = edges(ix);
  assert.ok(!e.has('saveUser>deleteEverything'), 'a call inside a comment');
  assert.ok(!e.has('saveUser>purgeAll'), 'a call inside a string');
  assert.ok(!e.has('saveUser>save'), '`save` is too common to link by name, and u.save() is a method of an unknown object');
  const { context } = retrieveForDev(ix, { question: 'saveUser' });
  assert.doesNotMatch(context, /calls="[^"]*(save|deleteEverything|purgeAll)/);
});

test('codeOnly keeps code in template expressions and blanks comments and strings', () => {
  assert.match(codeOnly('const s = `total: ${formatMoney(x)} done`;'), /formatMoney\(x\)/);
  assert.doesNotMatch(codeOnly("const s = 'call helper() now'; // and other()"), /helper|other/);
  assert.doesNotMatch(codeOnly('x = 1  # run cleanup()', { hashComments: true }), /cleanup/);
  assert.doesNotMatch(codeOnly('"""Calls render() later."""\nreal()'), /render/);
  assert.equal(codeOnly('a\n/* b\nc */\nd').split('\n').length, 4, 'line count kept');
});

test('every call link says how it was resolved', () => {
  const ix = buildIndex(repo({
    'svc/billing.js': "import { charge } from './pay.js';\nexport function subscribeUser(u) {\n  validateEmail(u);\n  charge(u);\n  sendWelcomeLetter(u);\n  u.notifyCustomer();\n  return localHelper(u);\n}\nfunction localHelper(u) {\n  return u;\n}\n",
    'svc/pay.js': 'export function charge(u) {\n  return 1;\n}\n',
    'lib/validate.js': 'export function validateEmail(u) {\n  return true;\n}\n',
    'lib/mail.js': 'export function sendWelcomeLetter(u) {\n  return 1;\n}\nexport function notifyCustomer() {\n  return 2;\n}\n',
  }), { git: false });
  const e = edges(ix);
  assert.equal(e.get('subscribeUser>localHelper'), 'same-file');
  assert.equal(e.get('subscribeUser>charge'), 'import');
  assert.equal(e.get('subscribeUser>validateEmail'), 'unique-name', 'only definition, but nothing imports it');
  assert.equal(e.get('subscribeUser>notifyCustomer'), 'guess', 'u.notifyCustomer(): the object type is unknown');
  for (const via of ['same-file', 'import']) assert.equal(isConfirmed(via), true);
  for (const via of ['unique-name', 'guess', 'graphify-inferred']) assert.equal(isConfirmed(via), false);
  for (const via of e.values()) assert.ok(PROVENANCE[via], `known provenance: ${via}`);
});

test('the prompt separates confirmed links from unconfirmed ones, and guesses are not followed', () => {
  const ix = buildIndex(repo({
    'svc/billing.js': "import { charge } from './pay.js';\nexport function subscribeUser(u) {\n  validateEmail(u);\n  charge(u);\n  u.notifyCustomer();\n}\n",
    'svc/pay.js': 'export function charge(u) {\n  return 1;\n}\n',
    'lib/validate.js': 'export function validateEmail(u) {\n  return true;\n}\n',
    'lib/mail.js': 'export function notifyCustomer() {\n  return 2;\n}\n',
  }), { git: false });
  const seed = ix.symbols.find((s) => s.name === 'subscribeUser').id;
  const flow = traceFlow(ix, [seed]);
  const names = flow.symbols.map((s) => s.name);
  assert.ok(names.includes('charge') && names.includes('validateEmail'));
  assert.ok(!names.includes('notifyCustomer'), 'a guessed link does not pull code into the flow');
  assert.deepEqual(flow.unconfirmed.map((u) => u.via), ['guess']);

  const { context, shown } = retrieveForDev(ix, { question: 'how does subscribeUser work' });
  assert.match(context, /symbol="subscribeUser"[^>]* calls="charge" unconfirmed_calls="validateEmail \(name match only\), notifyCustomer \(guess\)"/);
  assert.match(context, /symbol="validateEmail"[^>]* link="unconfirmed: reached through a name match only, may be unrelated"/);
  assert.match(context, /<unresolved_calls[^>]*>\nsubscribeUser \(svc\/billing\.js:2\) may call notifyCustomer \(lib\/mail\.js:1\) \[guess\]/);
  assert.ok(shown.some((s) => s.file === 'svc/pay.js' && s.start === 1 && s.kind === 'code'), 'shown ranges are reported');
});

test('route handlers and frontend-to-server hops say how sure they are', () => {
  const ix = buildIndex(repo({
    'server/routes.js': "import express from 'express';\nimport { listItems } from './items.js';\nconst router = express.Router();\nrouter.get('/items', listItems);\nrouter.post('/inline', async (req, res) => {\n  res.json({ ok: true });\n});\nexport function mount(app) {\n  app.use('/api', router);\n}\n",
    'server/items.js': 'export function listItems(req, res) {\n  res.json([]);\n}\n',
    'web/app.js': "export async function loadItems() {\n  return fetch('/api/items');\n}\nexport async function sendInline() {\n  return fetch('/inline', { method: 'POST' });\n}\nexport async function external() {\n  return fetch('https://api.example.com/weather');\n}\n",
  }), { git: false });
  assert.equal(ix.routes.find((r) => r.path === '/items').handlerVia, 'import');
  const inline = ix.routes.find((r) => r.path === '/inline');
  assert.notEqual(inline.handlerVia, 'import', 'an inline (req, res) => handler is not resolved to a named function');
  const { context } = retrieveForDev(ix, { question: 'load items send inline external weather' });
  // fetch() without a method option: the method is unknown ("HTTP"), not assumed to be GET.
  assert.match(context, /calls HTTP \/api\/items .* -> possibly handled by GET \/items \(server\/routes\.js:4\) \[only the end of the path matches/);
  assert.match(context, /calls HTTP \/weather .* -> no server route in this repo matches it .*\[unresolved\]/);
  assert.match(context, /calls POST \/inline .* -> handled by POST \/inline \(server\/routes\.js:5\) \[path and method match; its handler was not found\]/);
});

test('graphify confidence survives the merge: INFERRED calls stay unconfirmed, EXTRACTED ones confirm', () => {
  const ix = buildIndex(repo({
    'a.js': 'export function start() {\n  helperOne();\n  return 1;\n}\n',
    'b.js': 'export function helperOne() {\n  return 2;\n}\nexport function helperTwo() {\n  return 3;\n}\n',
  }), { git: false });
  assert.equal(edges(ix).get('start>helperOne'), 'unique-name');
  mergeGraph(ix, {
    nodes: [
      { id: 's', label: 'start()', file_type: 'code', source_file: 'a.js', source_location: 'L1' },
      { id: 'h1', label: 'helperOne()', file_type: 'code', source_file: 'b.js', source_location: 'L1' },
      { id: 'h2', label: 'helperTwo()', file_type: 'code', source_file: 'b.js', source_location: 'L4' },
    ],
    links: [
      { source: 's', target: 'h1', relation: 'calls', confidence: 'EXTRACTED' },
      { source: 's', target: 'h2', relation: 'calls', confidence: 'INFERRED' },
    ],
  });
  const e = edges(ix);
  assert.equal(e.get('start>helperOne'), 'graphify-extracted', 'a parser confirmation upgrades a name match');
  assert.equal(e.get('start>helperTwo'), 'graphify-inferred');
  assert.match(retrieveForDev(ix, { question: 'start' }).context, /unconfirmed_calls="[^"]*helperTwo \(inferred by graphify\)/);
});

// ---------- citations in answers ----------

const CITE_REPO = {
  'server/routes.js': "import { createSubscription } from './billing.js';\nexport async function subscribeRoute(req, res) {\n  const sub = await createSubscription(req.body.email);\n  res.json(sub);\n}\n",
  'server/billing.js': 'export async function createSubscription(email) {\n  return { email };\n}\n',
  'server/unrelated.js': 'export function other() {\n  return 1;\n}\n\n\n\n\n\n\n\nexport function more() {\n  return 2;\n}\n',
};
const ANSWER = 'It starts in `server/routes.js:3`, then `billing.js:2`. See also server/unrelated.js:11, server/ghost.js:4 and server/billing.js:99.';

test('checkCitations: shown code is valid, real code not shown is outside the evidence, invented locations are invalid', () => {
  const ix = buildIndex(repo(CITE_REPO), { git: false });
  const { shown } = retrieveForDev(ix, { question: 'how does subscribeRoute work' });
  const c = checkCitations(ix, shown, ANSWER);
  const status = Object.fromEntries(c.list.map((x) => [x.text, x.status]));
  assert.deepEqual(status, {
    'server/routes.js:3': 'valid', 'billing.js:2': 'valid',
    'server/unrelated.js:11': 'outside_evidence', 'server/ghost.js:4': 'invalid', 'server/billing.js:99': 'invalid',
  });
  assert.deepEqual([c.status, c.total, c.valid, c.outside, c.invalid], ['partial', 5, 2, 1, 2]);
});

test('server (index path): invented citations are caught by the gate and never reach the developer; real-but-unused ones are marked', async () => {
  const index = buildIndex(repo(CITE_REPO), { git: false });
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, knowledge: false, askFn: async () => ANSWER });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/explain/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'dev', messages: [{ role: 'user', content: 'how does subscribeRoute work' }] }) });
    const data = await r.json();
    assert.equal(r.status, 200);
    // The model repeated its invented locations when asked to repair, so the gate removed them from the text.
    assert.equal(data.evidence.gate.status, 'sanitized');
    assert.deepEqual(data.evidence.gate.violations.filter((v) => v.type === 'invalid_citation').map((v) => v.text).sort(), ['server/billing.js:99', 'server/ghost.js:4']);
    assert.doesNotMatch(data.text, /ghost\.js|billing\.js:99/, 'the invented locations are not in the answer');
    assert.match(data.text, /\(location not verified\)/);
    assert.deepEqual([data.evidence.citations.valid, data.evidence.citations.outside, data.evidence.citations.invalid], [2, 1, 0]);
    assert.equal(data.citations.some((x) => x.ref === 'server/ghost.js:4'), false);
    assert.ok(!data.sources.some((s) => s.file === 'server/ghost.js'), 'an invented file never appears among the sources');
  } finally { server.close(); }
});

test('mikiwame ask (index path) runs the same gate and prints which citations are real but unused', async () => {
  const d = repo(CITE_REPO);
  const ixPath = join(d, 'ix.json');
  writeFileSync(ixPath, JSON.stringify(buildIndex(d, { git: false })));
  const fake = http.createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: ANSWER }, finish_reason: 'stop' }] }))); });
  await new Promise((ok) => fake.listen(0, '127.0.0.1', ok));
  const saved = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'EXPLAIN_PROVIDER', 'EXPLAIN_BASE_URL', 'EXPLAIN_MODEL']) delete process.env[k];
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${fake.address().port}/v1`;
  try {
    const out = await cmdAsk({ question: 'how does subscribeRoute work', indexPath: ixPath, knowledge: false });
    assert.match(out, /Citations in the answer: 2 of 3 point at the code shown\./);
    assert.doesNotMatch(out, /ghost\.js/, 'the invented location was removed by the gate');
    assert.match(out, /! server\/unrelated\.js:11 {2}real code, but not what the answer was based on/);
  } finally {
    process.env = saved;
    fake.close();
  }
});
