// The knowledge engine end to end: build, incremental maintenance, retrieval, coverage, memory, validation.
// Numbers in the test names refer to the acceptance list in docs/architecture/knowledge-engine.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { KnowledgeEngine, openKnowledge, contextProfile } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';

const SHOP = fileURLToPath(new URL('../../demo/shop/', import.meta.url));
const skip = !KnowledgeEngine.available() && 'needs Node >= 22.5 (node:sqlite)';

function shopCopy() {
  const d = mkdtempSync(join(tmpdir(), 'eib-kg-'));
  cpSync(SHOP, d, { recursive: true, filter: (src) => !/[\\/]\.explain([\\/]|$)/.test(src) });
  return d;
}
function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'eib-kg-'));
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), text); }
  return d;
}
async function engineFor(root, o = {}) {
  const e = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder(), ...o });
  const stats = await e.build({ graph: false, git: false });
  return { e, stats };
}
/** A fake model that cites the first and last evidence items, so citations are checkable. */
const citingModel = (calls = []) => async ({ system, messages }) => {
  calls.push({ system, messages });
  const items = [...system.matchAll(/<code ref="(E\d+)" file="([^"]+)" lines="(\d+)-\d+"/g)];
  return items.length ? `Starts at \`${items[0][2]}:${items[0][3]}\` and ends at \`${items.at(-1)[2]}:${items.at(-1)[3]}\`.` : 'Nothing in the evidence answers this.';
};
const SUBSCRIBE = { id: 'sub', testId: 'subscribe-button', text: 'Subscribe', tag: 'button' };
const touch = (root, path, edit) => { const p = join(root, path); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };

test('1. a small repository is indexed and a click is traced from the UI to the data layer', { skip }, async () => {
  const root = shopCopy();
  const { e, stats } = await engineFor(root);
  assert.ok(stats.files.indexed >= 10 && stats.entities > 20);
  const pkg = e.retrieve({ question: 'What happens when I click Subscribe?', element: SUBSCRIBE });
  const names = pkg.items.map((i) => i.qname);
  for (const n of ['handleSubscribe', 'POST /api/subscribe', 'subscribeRoute', 'createSubscription', 'insertSubscription']) assert.ok(names.includes(n), `missing ${n}: ${names}`);
  assert.ok(pkg.docs.some((d) => d.adr), 'the decision record is attached');
  e.close();
});

test('6. the connected path comes back in execution order, every hop labelled', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const pkg = e.retrieve({ question: 'How does subscribing work end to end?', element: SUBSCRIBE });
  const at = (n) => pkg.items.findIndex((i) => i.qname === n);
  assert.ok(at('handleSubscribe') < at('POST /api/subscribe') && at('POST /api/subscribe') < at('subscribeRoute') && at('subscribeRoute') < at('createSubscription') && at('createSubscription') < at('insertSubscription'), pkg.items.map((i) => i.qname).join(' > '));
  const hop = (type, to) => pkg.flow.find((f) => f.type === type && f.toName === to);
  assert.equal(hop('REQUESTS', 'POST /api/subscribe').label, 'verified');
  assert.equal(hop('REQUESTS', 'POST /api/subscribe').provenance, 'framework-rule');
  assert.equal(hop('CALLS', 'createSubscription').provenance, 'import-resolved');
  const stage = (s) => pkg.coverage.stages.find((x) => x.stage === s).status;
  assert.equal(stage('ui_entry'), 'verified');
  assert.equal(stage('event_handler'), 'verified');
  assert.equal(stage('api_request'), 'verified');
  assert.equal(stage('backend_route'), 'verified');
  assert.equal(stage('data_access'), 'inferred', 'db/store.js is data access by convention only: never presented as verified');
  assert.equal(stage('middleware'), 'not_applicable', 'the shop has no middleware: not reported as missing');
  e.close();
});

test('8. an ambiguous relationship is kept ambiguous, with its candidates, and reported', { skip }, async () => {
  const root = repo({
    'a/users.js': 'export function save(x) { return x; }\n',
    'b/orders.js': 'export function save(y) { return y; }\n',
    'c/main.js': 'function run() {\n  return save(1);\n}\n',
    'd/one.js': 'export function onlyHere() { return 1; }\n',
    'd/two.js': 'function caller() {\n  return onlyHere();\n}\n',
  });
  const { e } = await engineFor(root);
  const call = e.code.edgesFrom('sym:c/main.js#run', ['CALLS'])[0];
  assert.equal(call.status, 'ambiguous');
  assert.equal(call.dst, null, 'never picks one of the candidates');
  assert.deepEqual(call.candidates.sort(), ['sym:a/users.js#save', 'sym:b/orders.js#save']);
  const unique = e.code.edgesFrom('sym:d/two.js#caller', ['CALLS'])[0];
  assert.equal(unique.provenance, 'unique-symbol', 'one definition but no import: inferred, not verified');
  assert.match(e.report('uncertain'), /run CALLS "save" — ambiguous/);
  assert.match(e.report('uncertain'), /caller CALLS onlyHere — inferred \(unique-symbol\)/);
  e.close();
});

test('9. a question the code cannot answer gets no fabricated evidence, and invented citations are caught', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const pkg = e.retrieve({ question: 'How is the quantum flux capacitor calibrated?' });
  assert.equal(pkg.items.length, 0);
  let called = false;
  const r = await e.answer({ question: 'How is the quantum flux capacitor calibrated?', askFn: async () => { called = true; return 'It is calibrated in `src/flux/capacitor.py:42`.'; } });
  assert.equal(called, false, 'no model call: a model with no evidence can only answer generically or invent');
  assert.equal(r.evidence.deterministic, true);
  assert.match(r.text, /couldn't find code in this repository that answers/);
  assert.match(r.text, /won't guess/);
  assert.match(r.text, /Searched for: `quantum`/);
  assert.equal(r.answerId, null, 'nothing found: nothing remembered');
  e.close();
});

test('10 + 3. a repeated question reuses a VERIFIED answer; a changed function makes it stale', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const calls = [];
  const ask = () => e.answer({ question: 'How does subscribing work?', element: SUBSCRIBE, askFn: citingModel(calls) });
  const first = await ask();
  assert.equal(first.evidence.status, 'unverified');
  assert.equal(first.evidence.citations.status, 'valid');
  const second = await ask();
  assert.equal(calls.length, 2, 'unverified answers are never reused');
  assert.equal(e.feedback(second.answerId, 'confirm').status, 'verified');
  const third = await ask();
  assert.equal(calls.length, 2, 'verified + unchanged evidence: no model call');
  assert.ok(third.evidence.reused);
  assert.equal(third.answerId, second.answerId);
  // Change a function on the path: the verified answer must not be served again.
  touch(root, 'server/db/store.js', (t) => t.replace('active: true', 'active: true, createdAt: Date.now()'));
  const st = await e.build({ graph: false, git: false });
  assert.equal(st.files.changed, 1);
  assert.equal(st.staleAnswers >= 1, true);
  assert.equal(e.memory.store.answer(second.answerId).status, 'stale');
  assert.match(e.memory.store.answer(second.answerId).stale_reason, /insertSubscription changed/);
  const fourth = await ask();
  assert.equal(calls.length, 3, 'stale: asked again');
  assert.equal(fourth.evidence.reused, undefined);
  e.close();
});

test('promotion needs valid citations: an answer citing code outside its evidence is not verified', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const r = await e.answer({ question: 'How does subscribing work?', element: SUBSCRIBE, askFn: async () => 'See `server/services/billing.js:9` and `server/services/billing.js:400`.' });
  assert.equal(r.evidence.citations.status, 'partial');
  const f = e.feedback(r.answerId, 'confirm');
  assert.equal(f.ok, false);
  assert.equal(e.memory.store.answer(r.answerId).status, 'unverified');
  e.close();
});

test('4. a deleted file disappears from the graph and from retrieval', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  assert.ok(e.code.entity('sym:server/services/cart.js#addToCart'));
  rmSync(join(root, 'server/services/cart.js'));
  const st = await e.build({ graph: false, git: false });
  assert.equal(st.files.deleted, 1);
  assert.equal(e.code.entitiesInFile('server/services/cart.js').length, 0);
  assert.equal(e.code.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE file = 'server/services/cart.js'").get().n, 0);
  const pkg = e.retrieve({ question: 'How does addToCart work?' });
  assert.ok(!pkg.items.some((i) => i.file === 'server/services/cart.js'));
  // The route that called it now says so, instead of pointing at nothing.
  const calls = e.code.edgesFrom('route:server/routes.js#POST /api/cart/:sku', ['CALLS']).find((x) => x.target_name === 'addToCart');
  assert.equal(calls.status, 'unresolved');
  e.close();
});

test('5. a renamed file leaves no stale duplicates and reuses its embeddings', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  renameSync(join(root, 'server/services/billing.js'), join(root, 'server/services/payments.js'));
  touch(root, 'server/routes.js', (t) => t.replace('./services/billing.js', './services/payments.js'));
  const st = await e.build({ graph: false, git: false });
  assert.equal(st.files.renamed, 1);
  assert.deepEqual(st.renamed[0], { from: 'server/services/billing.js', to: 'server/services/payments.js' });
  assert.equal(e.code.entitiesInFile('server/services/billing.js').length, 0);
  const defs = e.code.entitiesByName('createSubscription');
  assert.equal(defs.length, 1);
  assert.equal(defs[0].file, 'server/services/payments.js');
  assert.ok(st.embeddings.cached >= 2, `moved code is not re-embedded (cached ${st.embeddings.cached})`);
  const edge = e.code.edgesFrom('sym:server/routes.js#subscribeRoute', ['CALLS']).find((x) => x.target_name === 'createSubscription');
  assert.equal(edge.dst, 'sym:server/services/payments.js#createSubscription');
  e.close();
});

test('2. a large synthetic repository is indexed once, then only changed files are re-processed', { skip }, async () => {
  const files = {};
  const N = 1200;
  for (let i = 0; i < N; i++) {
    files[`pkg${i % 40}/mod${i}.js`] = `import { step${(i + 1) % N} } from '../pkg${((i + 1) % N) % 40}/mod${(i + 1) % N}.js';\n// Module ${i}.\nexport function step${i}(x) {\n  return step${(i + 1) % N}(x + ${i});\n}\nexport function helper${i}(y) {\n  return y * ${i};\n}\n`;
  }
  const root = repo(files);
  const t = Date.now();
  const { e, stats } = await engineFor(root);
  const fullMs = Date.now() - t;
  assert.equal(stats.files.indexed, N);
  assert.ok(stats.embeddings.computed >= N * 2);
  for (const i of [3, 500, 999]) touch(root, `pkg${i % 40}/mod${i}.js`, (s) => s.replace(`return y * ${i};`, `return y * ${i} + 1;`));
  const t2 = Date.now();
  const inc = await e.build({ graph: false, git: false });
  const incMs = Date.now() - t2;
  assert.equal(inc.files.changed, 3);
  assert.equal(inc.files.unchanged, N - 3);
  assert.ok(inc.embeddings.computed <= 12, `only changed content is embedded (${inc.embeddings.computed})`);
  assert.ok(incMs < fullMs, `incremental (${incMs} ms) is faster than full (${fullMs} ms)`);
  const step = e.code.edgesFrom('sym:pkg3/mod3.js#step3', ['CALLS'])[0];
  assert.equal(step.dst, 'sym:pkg4/mod4.js#step4');
  assert.equal(step.provenance, 'import-resolved');
  e.close();
});

test('7. a small model gets a bounded package: the path first, the rest outlined or listed as omitted', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const profile = contextProfile({ baseUrl: 'http://localhost:11434/v1' }, {});
  assert.equal(profile.style, 'compact');
  const pkg = e.retrieve({ question: 'What happens when I click Subscribe?', element: SUBSCRIBE, budgetTokens: 450 });
  assert.ok(pkg.tokens.used <= 450 * 1.2, `used ${pkg.tokens.used}`);
  assert.equal(pkg.items[0].shown, 'full');
  assert.ok(pkg.items.some((i) => i.shown === 'outline') || pkg.omitted.length, 'something had to give');
  if (pkg.omitted.length) assert.ok(pkg.gaps.some((g) => g.type === 'budget'), 'omissions are reported');
  const big = e.retrieve({ question: 'What happens when I click Subscribe?', element: SUBSCRIBE, budgetTokens: 8000 });
  assert.ok(big.tokens.used > pkg.tokens.used);
  e.close();
});

test('11. answers from one repository version are not served for another', { skip }, async () => {
  const a = shopCopy();
  const { e } = await engineFor(a);
  const r = await e.answer({ question: 'How does subscribing work?', element: SUBSCRIBE, askFn: citingModel() });
  assert.equal(e.feedback(r.answerId, 'confirm').status, 'verified');
  const memoryPath = e.memory.store.path;
  e.close();
  // Same memory, a different repository (different content and identity).
  const b = repo({ 'server/services/billing.js': 'export function createSubscription() { return 2; }\n' });
  const other = openKnowledge({ codePath: join(b, 'k.db'), memoryPath, root: b, embedder: createHashEmbedder() });
  await other.build({ graph: false, git: false });
  assert.equal(other.memory.findReusable({ question: 'How does subscribing work?', lens: 'explain', element: SUBSCRIBE }), null);
  assert.match(other.memory.freshness(r.answerId).reasons.join(' '), /different repository|no longer exists|changed/);
  other.close();
});

test('12. an interrupted build publishes nothing; the previous generation stays intact', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const gen = e.code.currentGeneration();
  const before = e.code.counts();
  touch(root, 'server/services/billing.js', (t) => t.replace('createSubscription', 'createSubscriptionV2'));
  rmSync(join(root, 'server/services/cart.js'));
  await assert.rejects(e.build({ graph: false, git: false, hooks: { beforeCommit: () => { throw new Error('power cut'); } } }), /power cut/);
  assert.equal(e.code.currentGeneration(), gen);
  assert.deepEqual(e.code.counts(), before);
  assert.ok(e.code.entity('sym:server/services/billing.js#createSubscription'), 'old knowledge still served');
  assert.equal(e.code.generations(1)[0].status, 'failed');
  const ok = await e.build({ graph: false, git: false });
  assert.ok(ok.generation > gen);
  assert.ok(e.code.entity('sym:server/services/billing.js#createSubscriptionV2'));
  e.close();
});

test('12b. a build killed mid-transaction (process crash) leaves the published knowledge readable', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const gen = e.code.currentGeneration();
  const entities = e.code.counts().entities;
  e.close();
  touch(root, 'server/routes.js', (t) => t + '\nexport function extraRoute() { return 1; }\n');
  const script = `
    import { openKnowledge } from ${JSON.stringify(new URL('../../src/knowledge/index.js', import.meta.url).href)};
    import { createHashEmbedder } from ${JSON.stringify(new URL('../../src/knowledge/embed.js', import.meta.url).href)};
    const e = openKnowledge({ dir: ${JSON.stringify(join(root, '.explain'))}, root: ${JSON.stringify(root)}, embedder: createHashEmbedder() });
    await e.build({ graph: false, git: false, hooks: { afterFile: () => process.exit(9) } });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(r.status, 9, r.stderr);
  const again = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder() });
  assert.equal(again.code.currentGeneration(), gen);
  assert.equal(again.code.counts().entities, entities);
  assert.equal(again.code.entity('sym:server/routes.js#extraRoute'), null);
  const st = await again.build({ graph: false, git: false });
  assert.ok(again.code.entity('sym:server/routes.js#extraRoute'));
  assert.ok(st.generation > gen);
  again.close();
});

test('13. works with no external database, no network and no API key', { skip }, async () => {
  const root = shopCopy();
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network used'); };
  try {
    const { e } = await engineFor(root);
    assert.equal(e.embedder.local, true);
    const r = await e.answer({ question: 'How does subscribing work?', element: SUBSCRIBE, askFn: citingModel() });
    assert.ok(r.pkg.items.length > 3);
    assert.ok(e.code.counts().vectors > 0);
    e.close();
  } finally { globalThis.fetch = realFetch; }
});

test('knowledge survives a restart, and questions about gaps are answered without a model', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const r = await e.answer({ question: 'How does adding to cart work?', askFn: citingModel() });
  e.close();
  const again = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder() });
  assert.ok(again.code.currentGeneration() >= 1);
  assert.ok(again.memory.store.answer(r.answerId));
  let called = false;
  const gaps = await again.answer({ question: 'What did you not find?', lastAnswerId: r.answerId, askFn: async () => { called = true; return ''; } });
  assert.equal(called, false);
  assert.equal(gaps.evidence.deterministic, true);
  assert.match(gaps.text, /Not found for the last answer/);
  const unindexed = await again.answer({ question: 'Which files have not been indexed?', askFn: async () => { called = true; return ''; } });
  assert.match(unindexed.text, /Files not indexed/);
  assert.equal(called, false);
  again.close();
});

test('a question that names another screen element wins over a stale selection', { skip }, async () => {
  const root = shopCopy();
  const { e } = await engineFor(root);
  const ADD = { id: 'add-to-cart', text: 'Add to cart', tag: 'button' };
  // The bug: Add to cart was still selected, the user asked about Subscribe, and got the cart's code path.
  const pkg = e.retrieve({ question: 'Hey how subscribe button works?', element: ADD });
  assert.equal(pkg.items[0].qname, 'click:sub');
  assert.ok(pkg.items.some((i) => i.qname === 'handleSubscribe'));
  assert.ok(!pkg.items.some((i) => i.qname === 'handleAddToCart'), 'the stale selection does not leak in');
  assert.ok(pkg.gaps.some((g) => /names "Subscribe", not the selected element "Add to cart"/.test(g.text)), 'the switch is stated, not silent');
  // Questions about the selection keep it.
  assert.equal(e.retrieve({ question: 'How does this work?', element: ADD }).items[0].qname, 'click:add-to-cart');
  assert.equal(e.retrieve({ question: 'Explain the add to cart button', element: ADD }).items[0].qname, 'click:add-to-cart');
  // Nothing selected: the named element is found by its label.
  const none = e.retrieve({ question: 'How does the subscribe button work?' });
  assert.equal(none.items[0].qname, 'click:sub');
  assert.equal(none.coverage.stages.find((s) => s.stage === 'ui_entry').status, 'inferred', 'matched by text: inferred, not verified');
  e.close();
});
