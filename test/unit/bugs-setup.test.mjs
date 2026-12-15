import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanSignals } from '../../src/signals.js';
import { buildIndex } from '../../src/indexer/build.js';
import { mergeGraph, graphifyCommand } from '../../src/indexer/graphify.js';
import { retrieveForDev, overviewContext } from '../../src/retrieve.js';
import { cmdBugs, cmdDoctor, cmdIndex, cmdInit, detectFrontend } from '../../cli/commands.js';

const SHOP = join(import.meta.dirname, '../../demo/shop');
const quiet = () => {};
const sh = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A git repo copy of the demo shop with one commit. */
function shopRepo() {
  const d = mkdtempSync(join(tmpdir(), 'eib-git-'));
  cpSync(SHOP, d, { recursive: true, filter: (p) => !p.includes('.explain') && !p.includes('graphify-out') });
  sh(d, 'init', '-q');
  sh(d, 'add', '-A');
  sh(d, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return d;
}

// ---------- signals ----------
test('scanSignals flags common bug patterns on the right lines, and only changed lines when asked', () => {
  const code = [
    'try { save() } catch (e) {}',
    'db.query("SELECT * FROM users WHERE id = " + id);',
    'el.innerHTML = userName;',
    'const resetToken = Math.random().toString(36);',
    'requests.get(url, verify=False)',
    'def add(item, items=[]):',
    'console.log("login", password);',
    'const total = items.length;',
  ].join('\n');
  const hits = scanSignals([{ file: 'x.js', line: 10, code }]);
  const at = Object.fromEntries(hits.map((h) => [h.id, h.line]));
  assert.deepEqual(at, { 'empty-catch': 10, 'sql-concat': 11, 'html-injection': 12, 'weak-random': 13, 'tls-off': 14, 'mutable-default': 15, 'secret-logged': 16 });
  assert.ok(!hits.some((h) => h.line === 17), 'plain code is not flagged');
  assert.equal(hits[0].severity, 'high', 'most severe first');
  const only = scanSignals([{ file: 'x.js', line: 10, code }], { onlyLines: new Map([['x.js', new Set([12])]]) });
  assert.deepEqual(only.map((h) => h.id), ['html-injection']);
});

// ---------- graphify ----------
const GRAPH = {
  nodes: [
    { id: 'f_app', label: 'app.js', file_type: 'code', source_file: 'public/app.js', source_location: 'L1' },
    { id: 'sub', label: 'handleSubscribe()', file_type: 'code', source_file: 'public/app.js', source_location: 'L4', community: 1 },
    { id: 'valid', label: 'isValidEmail()', file_type: 'code', source_file: 'public/app.js', source_location: 'L24', community: 1 },
    { id: 'create', label: 'createSubscription()', file_type: 'code', source_file: 'server/services/billing.js', source_location: 'L9', community: 2 },
    { id: 'prices', label: 'PRICES', file_type: 'code', source_file: 'server/services/billing.js', source_location: 'L4', community: 2 },
    { id: 'show', label: 'showStatus()', file_type: 'code', source_file: 'public/app.js', source_location: 'L28', community: 1 },
    { id: 'why', label: 'Retries must never charge twice.', file_type: 'rationale', source_file: 'server/services/billing.js', source_location: 'L7' },
  ],
  links: [
    { source: 'f_app', target: 'sub', relation: 'contains', confidence: 'EXTRACTED' },
    { source: 'valid', target: 'show', relation: 'calls', confidence: 'EXTRACTED' }, // a call our regexes don't see
    { source: 'why', target: 'create', relation: 'rationale_for', confidence: 'EXTRACTED' },
    { source: 'create', target: 'prices', relation: 'references', confidence: 'INFERRED', confidence_score: 0.8 },
  ],
};

test('mergeGraph: confirms symbols, adds missed ones, adds calls, attaches rationale, keeps confidence and communities', () => {
  const index = buildIndex(SHOP, { git: false });
  const before = index.symbols.length;
  const lines = readFileSync(join(SHOP, 'server/services/billing.js'), 'utf8').split('\n');
  mergeGraph(index, GRAPH, { readLines: (f) => (f === 'server/services/billing.js' ? lines : null) });
  const s = index.graph.stats;
  assert.equal(s.matched, 4);
  assert.equal(s.added, 1);
  const prices = index.symbols.find((x) => x.name === 'PRICES');
  assert.deepEqual([prices.kind, prices.source, prices.line], ['value', 'graphify', 4]);
  assert.equal(index.symbols.length, before + 1);
  assert.ok(index.calls.some(([a, b]) => a.includes('isValidEmail') && b.includes('showStatus')), 'graphify call edge added');
  const create = index.symbols.find((x) => x.name === 'createSubscription');
  assert.equal(create.rationale[0].text, 'Retries must never charge twice.');
  assert.equal(create.community, 2);
  assert.deepEqual(index.graph.relations[0], { from: create.id, to: prices.id, relation: 'references', confidence: 'INFERRED', score: 0.8 });

  const r = retrieveForDev(index, { question: 'how does subscribing work?', element: { id: 'sub', text: 'Subscribe' } });
  assert.match(r.context, /<recorded_rationale at="server\/services\/billing\.js:7" confidence="EXTRACTED">Retries must never charge twice\./);
  assert.match(r.context, /createSubscription references PRICES \[INFERRED 0\.8\]/);
  assert.match(overviewContext(index).context, /<modules source="graphify/);
});

test('real graphify, if installed: mikiwame index --graphify builds and merges a tree-sitter graph', { skip: !graphifyCommand() && 'graphify not installed (pip install graphifyy)' }, () => {
  const d = shopRepo();
  const { index } = cmdIndex({ dir: d, graphify: true, log: quiet });
  assert.ok(index.graph.stats.matched > 10, JSON.stringify(index.graph.stats));
  assert.ok(index.graph.communities.length > 1);
  assert.ok(!index.docs.some((x) => x.file.startsWith('graphify-out/')), "graphify's own report is not indexed as project docs");
});

// ---------- bugs ----------
test('mikiwame bugs: current changes -> only touched functions, their diff, callers and signals on changed lines', async () => {
  const d = shopRepo();
  cmdIndex({ dir: d, graphify: false, log: quiet });
  const f = join(d, 'server/services/billing.js');
  writeFileSync(f, readFileSync(f, 'utf8').replace('if (existing) return existing;', 'if (existing) return existing;\n  console.log("charging", email, token);\n  db.query("SELECT * FROM subs WHERE email = " + email);'));
  const out = await cmdBugs({ root: d, dryRun: true });
  assert.match(out, /<code file="server\/services\/billing\.js" lines="9-\d+" symbol="createSubscription" changed_lines="12-13"/);
  assert.doesNotMatch(out, /symbol="chargeCard"/, 'untouched functions are left out');
  assert.match(out, /<diff>[\s\S]*\+  db\.query/);
  assert.match(out, /<callers_of_changed_code>\nsubscribeRoute \(server\/routes\.js:14\) calls createSubscription/);
  assert.match(out, /billing\.js:13 \[high\] sql-concat/);
  assert.match(out, /Hunt for REAL bugs/);
  assert.match(out, /USER:\nFind bugs in my current changes/);

  // With a model: findings are returned, and --fail-on high turns them into a failing exit code.
  const before = process.exitCode;
  const res = await cmdBugs({ root: d, failOn: 'high', askFn: async () => '**[high] SQL injection** — `server/services/billing.js:13`' });
  assert.match(res, /SQL injection[\s\S]*Checked:\n  server\/services\/billing\.js:9  createSubscription/);
  assert.equal(process.exitCode, 1);
  process.exitCode = before;
  await cmdBugs({ root: d, failOn: 'high', askFn: async () => 'No bugs found in the code shown.' });
  assert.ok(!process.exitCode, 'no findings, no failure');
  process.exitCode = before;
});

test('mikiwame bugs: files, folders, features, multiple passes, and clear errors', async () => {
  const d = shopRepo();
  assert.match(await cmdBugs({ root: d, dryRun: true }), /No changes to check/);
  const file = await cmdBugs({ root: d, target: 'server/routes.js', dryRun: true });
  assert.match(file, /symbol="subscribeRoute"/);
  assert.match(file, /symbol="registerRoutes"/);
  await assert.rejects(cmdBugs({ root: d, target: 'checkout flow', dryRun: true }), /no code index/);
  cmdIndex({ dir: d, graphify: false, log: quiet });
  assert.match(await cmdBugs({ root: d, target: 'subscription billing', dryRun: true }), /symbol="createSubscription"/);

  // A tiny budget forces several passes; whatever is left is listed, never silently dropped.
  const calls = [];
  const multi = await cmdBugs({ root: d, target: 'server', budget: 900, passes: 2, askFn: async ({ system }) => { calls.push(system); return 'No bugs found in the code shown.'; } });
  assert.equal(calls.length, 2);
  assert.match(multi, /## Part 1 of 2[\s\S]*## Part 2 of 2/);
  assert.match(multi, /Not checked \(still too much after 2 passes/);
  await assert.rejects(cmdBugs({ root: d, base: 'no-such-branch', dryRun: true }), /Cannot compare with "no-such-branch"/);
});

// ---------- init / doctor ----------
test('mikiwame init: index, dev token, .gitignore and where to paste the widget, in one command', () => {
  const d = shopRepo();
  const logs = [];
  const r = cmdInit({ dir: d, graphify: false, manual: true, log: (m) => logs.push(m) });
  assert.ok(existsSync(join(d, '.explain/index.json')));
  assert.equal(readFileSync(join(d, '.explain/dev-token'), 'utf8').trim(), r.token);
  assert.ok(r.token.length >= 20);
  assert.match(readFileSync(join(d, '.gitignore'), 'utf8'), /^\.explain\/$/m);
  const text = logs.join('\n');
  assert.match(text, /public\/index\.html, before <\/body>/);
  assert.match(text, /<explain-widget server="http:\/\/localhost:4500\/explain">/);
  // Running it again keeps the token and does not duplicate .gitignore lines.
  const again = cmdInit({ dir: d, graphify: false, log: quiet });
  assert.equal(again.token, r.token);
  assert.equal(readFileSync(join(d, '.gitignore'), 'utf8').match(/\.explain\//g).length, 1);
});

test('mikiwame doctor: finds a stale index and a missing AI key, with fixes', async () => {
  const d = shopRepo();
  cmdInit({ dir: d, graphify: false, log: quiet });
  writeFileSync(join(d, 'new.js'), 'export const x = 1;\n');
  sh(d, 'add', 'new.js');
  sh(d, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more');
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY, b: process.env.OPENAI_BASE_URL, p: process.env.EXPLAIN_PROVIDER, e: process.env.EXPLAIN_BASE_URL };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EXPLAIN_PROVIDER', 'EXPLAIN_BASE_URL']) delete process.env[k];
  const logs = [];
  const exit = process.exitCode;
  try {
    const problems = await cmdDoctor({ dir: d, log: (m) => logs.push(m) });
    const text = logs.join('\n');
    assert.equal(problems, 1);
    assert.match(text, /✓ Code index: \d+ files/);
    assert.match(text, /! Index is 1 commit behind HEAD\n    Tip: run: mikiwame index/);
    assert.match(text, /✗ No AI provider configured\n    Fix: set ANTHROPIC_API_KEY/);
    assert.match(text, /✓ Developer token configured/);
  } finally {
    process.exitCode = exit;
    if (saved.a) process.env.ANTHROPIC_API_KEY = saved.a;
    if (saved.o) process.env.OPENAI_API_KEY = saved.o;
    if (saved.b) process.env.OPENAI_BASE_URL = saved.b;
    if (saved.p) process.env.EXPLAIN_PROVIDER = saved.p;
    if (saved.e) process.env.EXPLAIN_BASE_URL = saved.e;
  }
});

test('detectFrontend knows where the widget goes for common stacks', () => {
  const make = (files) => {
    const d = mkdtempSync(join(tmpdir(), 'eib-fe-'));
    for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
    return d;
  };
  assert.deepEqual(detectFrontend(make({ 'package.json': '{"dependencies":{"next":"15"}}', 'app/layout.tsx': '' })).file, 'app/layout.tsx');
  assert.equal(detectFrontend(make({ 'package.json': '{"devDependencies":{"vite":"6"}}', 'index.html': '' })).file, 'index.html');
  assert.equal(detectFrontend(make({ 'manage.py': '', 'templates/base.html': '' })).framework, 'Django');
  assert.equal(detectFrontend(make({ 'Gemfile': '', 'app/views/layouts/application.html.erb': '' })).file, 'app/views/layouts/application.html.erb');
  assert.equal(detectFrontend(make({ 'main.go': '' })), null);
});

test('CLI: init and bugs are wired up', () => {
  const d = shopRepo();
  const cli = join(import.meta.dirname, '../../cli/explain.js');
  const out = execFileSync('node', [cli, 'init', d, '--no-graphify'], { encoding: 'utf8' });
  assert.match(out, /Ready\. Next: npx mikiwame start/);
  assert.doesNotMatch(out, /Developer token|embeddings|generation|call links/, 'a first-time user sees no internals');
  const short = execFileSync('node', [cli, '--help'], { encoding: 'utf8' });
  assert.match(short, /npx mikiwame start/);
  assert.ok(short.split('\n').length < 40, 'the default help is one screen');
  const help = execFileSync('node', [cli, 'help', '--all'], { encoding: 'utf8' });
  assert.match(help, /mikiwame init/);
  assert.match(help, /mikiwame bugs --base main/);
  const r = spawnSync('node', [cli, 'bugs', '--fail-on', 'nope'], { cwd: d, encoding: 'utf8' });
  assert.match(r.stderr, /--fail-on must be/);
  rmSync(d, { recursive: true, force: true });
});

test('mikiwame bugs never scans dependencies or secrets, even if .gitignore forgot them', async () => {
  const d = shopRepo();
  mkdirSync(join(d, 'node_modules/some-lib'), { recursive: true });
  writeFileSync(join(d, 'node_modules/some-lib/index.js'), 'try { x() } catch (e) {}\n');
  writeFileSync(join(d, '.env'), 'API_KEY=sk-live-abcdefghijklmnop\n');
  writeFileSync(join(d, 'new-feature.js'), 'export function f(x) { try { return JSON.parse(x) } catch (e) {} }\n');
  const out = await cmdBugs({ root: d, dryRun: true });
  assert.match(out, /<code file="new-feature\.js"/);
  assert.doesNotMatch(out, /node_modules|\.env|sk-live/);
});
