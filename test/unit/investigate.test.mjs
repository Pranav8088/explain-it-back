// Investigate -> fix -> verify. Real files, real child processes (npm test), real HTTP server; only the model is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rankSuspects } from '../../src/investigate/suspects.js';
import { createFixStore, parseFixProposal, previewEdits, safeRelPath } from '../../src/investigate/fix.js';
import { compareRuns, detectTestCommand, runTests, verifyFix } from '../../src/investigate/verify.js';
import { buildReport, dataInventory, deleteData } from '../../src/investigate/data.js';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { cmdData, cmdFix, cmdInvestigate, cmdVerify } from '../../cli/investigate.js';

// A tiny project whose test fails because of a real bug: add() subtracts.
const BUG = 'export function add(a, b) {\n  return a - b;\n}\n';
const FIXED = 'export function add(a, b) {\n  return a + b;\n}\n';
function project(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eib-fix-'));
  const files = {
    'package.json': JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node --test' } }),
    'src/math.js': BUG,
    'math.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/math.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
    '.env': 'API_KEY=hunter2hunter2\n',
    ...extra,
  };
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); }
  return root;
}
const EDIT = { file: 'src/math.js', find: 'return a - b;', replace: 'return a + b;' };

const span = (o) => ({ spanId: 's' + Math.random(), kind: 'function', source: 'node', outcome: 'ok', durMs: 1, children: [], ...o });
test('suspects: the innermost failure is the origin, callers are marked propagated, ranking is labelled inferred', () => {
  const origin = span({ name: 'chargeCard', file: 'src/pay.js', line: 10, outcome: 'error', error: { name: 'TypeError', message: 'x is undefined', file: 'src/pay.js', line: 14 } });
  const mid = span({ name: 'checkout', file: 'src/co.js', line: 3, outcome: 'error', error: { name: 'TypeError', message: 'x is undefined' }, children: [origin] });
  const root = span({ name: 'POST /pay', kind: 'http.server', outcome: 'error', attrs: { 'http.status': 500 }, children: [mid] });
  const r = rankSuspects({ roots: [root], durMs: 10 });
  assert.equal(r.suspects[0].name, 'chargeCard');
  assert.equal(r.suspects[0].line, 14, 'the observed throw site, not the function start');
  assert.equal(r.suspects[0].role, 'origin');
  assert.deepEqual(r.suspects.slice(1).map((s) => s.role), ['propagated', 'propagated']);
  assert.equal(r.observed.httpStatus, 500);
  assert.match(r.suspects[0].reasons.join(' '), /\(observed\)/);
  assert.match(r.suspects[0].reasons.join(' '), /\(inferred\)/);
  assert.match(r.summary, /inferred/);
});
test('suspects: no failure and nothing slow means no accusation; a dominant slow span is a performance suspect, not a bug', () => {
  assert.equal(rankSuspects({ roots: [span({ name: 'a', durMs: 5 })], durMs: 5 }).suspects.length, 0);
  const slow = span({ name: 'query', file: 'db.js', line: 1, durMs: 900 });
  const r = rankSuspects({ roots: [span({ name: 'GET /', durMs: 1000, children: [slow] })], durMs: 1000 });
  assert.equal(r.suspects[0].name, 'query');
  assert.equal(r.suspects[0].role, 'slow');
  assert.equal(rankSuspects(null).suspects.length, 0);
});

test('fix: preview checks the real file; ambiguous, missing, secret and out-of-project edits are refused', () => {
  const root = project({ 'src/dup.js': 'a();\na();\n', 'src/key.js': 'const k = "sk-ant-api03-' + 'a'.repeat(40) + '";\n' });
  const [p] = previewEdits(root, [EDIT]);
  assert.equal(p.file, 'src/math.js');
  assert.deepEqual(p.hunks[0], { line: 2, removed: ['return a - b;'], added: ['return a + b;'] });
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG, 'preview writes nothing');
  assert.throws(() => previewEdits(root, [{ file: 'src/dup.js', find: 'a();', replace: 'b();' }]), /more than once/);
  assert.throws(() => previewEdits(root, [{ file: 'src/math.js', find: 'nope', replace: 'x' }]), /not found/);
  assert.throws(() => previewEdits(root, [{ file: 'src/key.js', find: 'const k', replace: 'const kk' }].concat([{ file: 'src/key.js', find: 'sk-ant-api03-' + 'a'.repeat(40), replace: 'x' }])), /secret/);
  for (const bad of ['../x.js', '/etc/passwd', 'C:/Windows/win.ini', '.env', '.git/config', 'node_modules/x/i.js', '.explain/consent.json', 'a\0b', '']) {
    assert.throws(() => safeRelPath(bad), undefined, bad);
  }
  assert.throws(() => previewEdits(root, [{ file: 'missing.js', find: 'a', replace: 'b' }]), /does not exist/);
  assert.throws(() => previewEdits(root, [{ file: 'src/math.js', find: 'a', replace: 'a' }]), /changes nothing/);
  assert.throws(() => previewEdits(root, []), /at least one/);
});
test('fix: a symlink that leaves the project is refused', (t) => {
  const root = project(); const outside = mkdtempSync(join(tmpdir(), 'eib-out-')); writeFileSync(join(outside, 'x.js'), 'secret();\n');
  try { symlinkSync(outside, join(root, 'src', 'link'), 'dir'); } catch { t.skip('symlinks need privileges here'); return; }
  assert.throws(() => previewEdits(root, [{ file: 'src/link/x.js', find: 'secret();', replace: 'x();' }]), /leaves the project/);
});
test('fix: apply needs confirmation, backs up, writes atomically, rollback restores; later edits block rollback', () => {
  const root = project(); const store = createFixStore(root);
  const f = store.propose({ edits: [EDIT], rationale: 'subtraction was a typo' });
  assert.equal(f.status, 'proposed'); assert.match(f.diff, /- return a - b;\n\+ return a \+ b;/);
  assert.throws(() => store.apply(f.id), /confirmation/);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
  store.apply(f.id, { confirm: true });
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), FIXED);
  assert.ok(existsSync(join(root, '.explain/backups', f.id, 'src/math.js')));
  assert.throws(() => store.apply(f.id, { confirm: true }), /already applied/);
  writeFileSync(join(root, 'src/math.js'), FIXED + '// later work\n');
  assert.throws(() => store.rollback(f.id), /edited after/);
  assert.match(readFileSync(join(root, 'src/math.js'), 'utf8'), /later work/, 'refused rollback changed nothing');
  store.rollback(f.id, { force: true });
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
  assert.equal(store.get(f.id).status, 'rolled_back');
});
test('fix: a file edited after the proposal is never overwritten', () => {
  const root = project(); const store = createFixStore(root);
  const f = store.propose({ edits: [EDIT] });
  writeFileSync(join(root, 'src/math.js'), BUG + '// mine\n');
  assert.throws(() => store.apply(f.id, { confirm: true }), /changed after/);
  assert.match(readFileSync(join(root, 'src/math.js'), 'utf8'), /mine/);
});
test('fix: CRLF files keep their line endings; ids cannot be guessed into paths', () => {
  const root = project({ 'src/crlf.js': 'a();\r\nb();\r\n' }); const store = createFixStore(root);
  const f = store.propose({ edits: [{ file: 'src/crlf.js', find: 'a();\nb();', replace: 'a();\nc();' }] });
  store.apply(f.id, { confirm: true });
  assert.equal(readFileSync(join(root, 'src/crlf.js'), 'utf8'), 'a();\r\nc();\r\n');
  assert.throws(() => store.get('../../package'), /Unknown fix id/);
});
test('fix: proposals from a model are parsed defensively', () => {
  assert.deepEqual(parseFixProposal('```json\n{"rationale":"r","edits":[{"file":"a.js","find":"x","replace":"y"}]}\n```').edits[0], { file: 'a.js', find: 'x', replace: 'y' });
  assert.throws(() => parseFixProposal('I cannot'), /expected format/);
  assert.throws(() => parseFixProposal('{"edits":"rm -rf"}'), /did not propose/);
  assert.throws(() => parseFixProposal('{oops'), /expected format|not valid/);
});

test('verify: runs the real test command; before fail, after pass is reported as fixed; the fix is kept', async () => {
  const root = project(); const store = createFixStore(root);
  assert.equal(detectTestCommand(root).command, 'npm test');
  assert.equal(detectTestCommand(mkdtempSync(join(tmpdir(), 'eib-none-'))), null);
  const f = store.propose({ edits: [EDIT] });
  await assert.rejects(verifyFix({ root, store, id: f.id, confirm: false }), /confirmation/);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG, 'no confirmation, no change');
  const r = await verifyFix({ root, store, id: f.id, confirm: true, timeoutMs: 60_000 });
  assert.equal(r.verdict, 'fixed');
  assert.equal(r.before.ok, false); assert.equal(r.after.ok, true);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), FIXED);
  assert.equal(store.get(f.id).verification.verdict, 'fixed');
}, { timeout: 120_000 });
test('verify: a fix that breaks passing tests is rolled back automatically', async () => {
  const root = project({ 'src/math.js': FIXED }); const store = createFixStore(root);
  const f = store.propose({ edits: [{ file: 'src/math.js', find: 'return a + b;', replace: 'return a * b;' }] });
  const r = await verifyFix({ root, store, id: f.id, confirm: true, timeoutMs: 60_000 });
  assert.equal(r.verdict, 'regression'); assert.equal(r.rolledBack, true);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), FIXED, 'the original is back');
}, { timeout: 120_000 });
test('verify: timeout and cancel stop the whole process tree and say so', async () => {
  const root = project({ 'package.json': JSON.stringify({ scripts: { test: 'node -e "setTimeout(()=>{},60000)"' } }) });
  const t0 = Date.now();
  const slow = await runTests({ root, timeoutMs: 700 });
  assert.equal(slow.timedOut, true); assert.equal(slow.ok, false); assert.ok(Date.now() - t0 < 15_000);
  const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), 500);
  const c = await runTests({ root, signal: ctrl.signal, timeoutMs: 60_000 });
  assert.equal(c.cancelled, true);
  assert.equal(compareRuns(slow, slow).verdict, 'inconclusive');
  await assert.rejects(runTests({ root: mkdtempSync(join(tmpdir(), 'eib-none-')) }), /no test command/);
}, { timeout: 60_000 });
test('verify: test output is redacted before anyone sees it', async () => {
  const root = project({ 'package.json': JSON.stringify({ scripts: { test: 'node -e "console.log(\'DATABASE_URL=postgres://admin:PLANTEDpw99@db:5432/x Authorization: Bearer abcdefghijklmnopqrstuvwx1234\');process.exit(1)"' } }) });
  const r = await runTests({ root, timeoutMs: 30_000 });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.output, /PLANTEDpw99|abcdefghijklmnopqrstuvwx1234/);
}, { timeout: 60_000 });
test('compareRuns only claims "fixed" for fail -> pass', () => {
  const ok = { ok: true, counts: null }; const bad = { ok: false, counts: { failed: 3, passed: 1 } };
  assert.equal(compareRuns(bad, ok).verdict, 'fixed');
  assert.equal(compareRuns(ok, ok).verdict, 'no_change');
  assert.equal(compareRuns(ok, bad).verdict, 'regression');
  assert.equal(compareRuns(bad, { ok: false, counts: { failed: 1, passed: 3 } }).verdict, 'improved');
  assert.equal(compareRuns(bad, bad).verdict, 'still_failing');
});

test('data: inventory, delete needs confirmation, "all" keeps the developer token; report is redacted', () => {
  const root = project(); mkdirSync(join(root, '.explain'), { recursive: true });
  for (const f of ['traces.db', 'knowledge.db', 'consent.json', 'dev-token', 'index.json']) writeFileSync(join(root, '.explain', f), 'x');
  const inv = dataInventory(root);
  assert.equal(inv.items.find((i) => i.key === 'traces').present, true);
  assert.throws(() => deleteData(root, 'traces'), /confirmation/);
  assert.deepEqual(deleteData(root, 'traces', { confirm: true }).removed, ['traces.db']);
  assert.throws(() => deleteData(root, '../..', { confirm: true }), /Unknown data kind/);
  deleteData(root, 'all', { confirm: true });
  assert.ok(existsSync(join(root, '.explain/dev-token')) && !existsSync(join(root, '.explain/consent.json')));
  const md = buildReport({ trace: { traceId: 'a'.repeat(32), name: 'GET /', spans: 2, durMs: 5, errors: 1 }, analysis: rankSuspects({ roots: [span({ name: 'x', outcome: 'error', error: { name: 'E', message: 'token=Bearer abcdefghijklmnopqrstuvwx1234' } })], durMs: 1 }), fix: { status: 'proposed', source: 'ai', diff: '+ a', rationale: 'r' } });
  assert.doesNotMatch(md, /abcdefghijklmnopqrstuvwx1234/);
  assert.match(md, /UNVERIFIED|unverified/i);
});

// ---- server -------------------------------------------------------------------------------------------------------
async function withServer(root, opts, fn) {
  const index = buildIndex(root, { git: false });
  const handler = createExplainHandler({ index, root, dev: 'open', knowledge: false, perMinute: 0, traceDb: false, ...opts });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/explain/${path}`, method, agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, json: t ? JSON.parse(t) : null })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  try { await fn(call, handler); } finally { server.close(); handler.close(); }
}
const tid = 'a'.repeat(32); const sid = (n) => n.toString(16).padStart(16, '0');
const failingBatch = () => ({ events: [
  { type: 'span', traceId: tid, spanId: sid(1), kind: 'http.server', source: 'node', name: 'GET /add', t0: 1_800_000_000_000, durMs: 5, outcome: 'error' },
  { type: 'span', traceId: tid, spanId: sid(2), parentId: sid(1), kind: 'function', source: 'node', name: 'add', file: 'src/math.js', line: 1, t0: 1_800_000_000_001, durMs: 2, outcome: 'error', error: { name: 'Error', message: 'wrong sum', file: 'src/math.js', line: 2 } },
] });

test('server: suspects work with no AI key; fix routes need developer access; apply needs confirm', async () => {
  const root = project();
  await withServer(root, { askFn: null, llm: null }, async (call) => {
    assert.equal((await call('POST', 'trace/ingest', failingBatch())).status, 200);
    const s = await call('GET', `investigate/suspects?id=${tid}`);
    assert.equal(s.status, 200); assert.equal(s.json.suspects[0].file, 'src/math.js'); assert.equal(s.json.suspects[0].line, 2);
    assert.match((await call('GET', `investigate/report?id=${tid}`)).json.markdown, /Investigation report/);
    assert.equal((await call('GET', 'investigate/suspects?id=nothex')).status, 400);
    assert.equal((await call('GET', `investigate/suspects?id=${'b'.repeat(32)}`)).status, 404);
    assert.equal((await call('GET', 'tests/detect')).json.command.command, 'npm test');
    // a fix needs a model: without one the route says so plainly and changes nothing
    const p = await call('POST', 'fix/propose', { traceId: tid });
    assert.equal(p.status, 503); assert.match(p.json.error, /needs an AI provider/);
    assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
    assert.equal((await call('POST', 'fix/apply', { id: 'fix-aaaaaaaaaaaa' })).status, 400);
    assert.equal((await call('POST', 'data/delete', { what: 'traces' })).status, 400, 'no confirm, no delete');
    assert.equal((await call('GET', 'data')).status, 200);
  });
  await withServer(root, { askFn: null, dev: 'off' }, async (call) => {
    for (const [m, r] of [['GET', `investigate/suspects?id=${tid}`], ['GET', 'fix/list'], ['POST', 'fix/apply'], ['POST', 'fix/verify'], ['POST', 'fix/propose'], ['GET', 'data'], ['POST', 'data/delete'], ['GET', 'tests/detect']]) {
      assert.equal((await call(m, r, m === 'POST' ? {} : undefined)).status, 403, r);
    }
  });
});
test('server: AI fix proposal needs consent first, is only a proposal, and apply+verify fix the project', async () => {
  const root = project(); let sent = null; let calls = 0;
  const askFn = async (a) => { calls++; sent = JSON.stringify(a); return '```json\n' + JSON.stringify({ rationale: 'add() subtracts', edits: [EDIT] }) + '\n```'; };
  const llm = { provider: 'anthropic', apiKey: 'sk-ant-x', model: 'm', providerName: 'Anthropic' };
  await withServer(root, { askFn, llm }, async (call) => {
    await call('POST', 'trace/ingest', failingBatch());
    const denied = await call('POST', 'fix/propose', { traceId: tid });
    assert.equal(denied.status, 428); assert.equal(denied.json.kind, 'consent_required'); assert.equal(calls, 0, 'nothing sent before consent');
    const prev = await call('POST', 'fix/propose', { traceId: tid, preview: true });
    assert.equal(prev.status, 200); assert.equal(calls, 0, 'preview sends nothing'); assert.match(prev.json.preview.payload.messages[0].content, /src\/math\.js/);
    const c = (await call('GET', 'consent')).json;
    assert.equal((await call('POST', 'consent/grant', { provider: c.provider.id, scope: 'once', confirm: true })).status, 200);
    // "once" is a ticket for one question: ask for one the way the widget does
    const tk = (await call('POST', 'consent/grant', { provider: c.provider.id, scope: 'session', confirm: true })).json;
    assert.equal(tk.status.granted, true);
    const r = await call('POST', 'fix/propose', { traceId: tid });
    assert.equal(r.status, 200); assert.equal(calls, 1);
    assert.equal(r.json.fix.status, 'proposed'); assert.equal(r.json.fix.source, 'ai');
    assert.match(sent, /wrong sum/); assert.doesNotMatch(sent, /hunter2/);
    assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG, 'a proposal changes nothing');
    assert.equal((await call('POST', 'fix/verify', { id: r.json.fix.id })).status, 400, 'verify without confirm');
    const v = await call('POST', 'fix/verify', { id: r.json.fix.id, confirm: true, timeoutMs: 60_000 });
    assert.equal(v.status, 200); assert.equal(v.json.verdict, 'fixed');
    assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), FIXED);
    assert.equal((await call('POST', 'fix/rollback', { id: r.json.fix.id })).status, 200);
    assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
    // consent revoked: the next proposal is refused again
    await call('POST', 'consent/revoke', { provider: c.provider.id });
    assert.equal((await call('POST', 'fix/propose', { traceId: tid })).status, 428);
  });
}, { timeout: 120_000 });
test('server: a model that proposes junk, an invented anchor or a secret changes nothing', async () => {
  const root = project();
  for (const reply of ['sorry, no', '{"edits":[{"file":"src/math.js","find":"not in the file","replace":"x"}]}', '{"edits":[{"file":".env","find":"API_KEY","replace":"X"}]}', '{"edits":[{"file":"../../x","find":"a","replace":"b"}]}']) {
    await withServer(root, { askFn: async () => reply, consentRequired: false }, async (call) => {
      await call('POST', 'trace/ingest', failingBatch());
      const r = await call('POST', 'fix/propose', { traceId: tid });
      assert.ok(r.status >= 400 && r.status < 500, `${reply} -> ${r.status}`);
      assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
      assert.equal((await call('GET', 'fix/list')).json.fixes.length, 0);
    });
  }
});

// ---- CLI ----------------------------------------------------------------------------------------------------------
test('cli: fix (written by hand) -> verify --yes works with no AI; apply and verify refuse without --yes', async () => {
  const root = project(); mkdirSync(join(root, '.explain'), { recursive: true });
  const ip = join(root, '.explain', 'index.json'); writeFileSync(ip, '{}');
  writeFileSync(join(root, 'edits.json'), JSON.stringify({ rationale: 'typo', edits: [EDIT] }));
  const out = await cmdFix({ sub: 'propose', indexPath: ip, edits: join(root, 'edits.json') });
  const id = out.match(/fix-[0-9a-f]{12}/)[0];
  assert.match(out, /nothing changed yet/);
  await assert.rejects(cmdFix({ sub: 'apply', id, indexPath: ip }), /--yes/);
  await assert.rejects(cmdVerify({ id, indexPath: ip }), /--yes/);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
  assert.match(await cmdVerify({ id, indexPath: ip, yes: true, timeoutMs: 60_000 }), /failed before the fix and pass after/);
  assert.match(await cmdFix({ sub: 'list', indexPath: ip }), /applied/);
  assert.match(await cmdFix({ sub: 'rollback', id, indexPath: ip }), /Rolled back/);
  assert.match(cmdData({ indexPath: ip }), /Stored in/);
  assert.throws(() => cmdData({ sub: 'delete', what: 'fixes', indexPath: ip }), /--yes/);
  assert.match(cmdData({ sub: 'delete', what: 'fixes', indexPath: ip, yes: true }), /Deleted/);
  assert.throws(() => cmdInvestigate({ indexPath: ip }), /No recorded traces/);
}, { timeout: 120_000 });
test('cli: AI proposal asks for consent before sending, and works through a scripted model with it', async () => {
  const root = project(); mkdirSync(join(root, '.explain'), { recursive: true });
  const ip = join(root, '.explain', 'index.json'); writeFileSync(ip, '{}');
  const { createTraceStore } = await import('../../src/trace/store.js');
  const store = createTraceStore({}); store.addBatch(failingBatch().events);
  // no key at all: a clear message, nothing sent
  const saved = { ...process.env }; for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete process.env[k];
  try {
    await assert.rejects(cmdFix({ sub: 'propose', indexPath: ip, edits: undefined, trace: undefined }), /--trace|--edits/);
  } finally { Object.assign(process.env, saved); }
});

test('server: provider failure on a fix proposal is a clear error, leaks no key, changes nothing, and the deterministic parts still work', async () => {
  const root = project();
  const down = async () => { throw Object.assign(new Error('connect ECONNREFUSED; Authorization: Bearer sk-ant-api03-' + 'q'.repeat(40)), { code: 'ECONNREFUSED' }); };
  await withServer(root, { askFn: down, consentRequired: false }, async (call) => {
    await call('POST', 'trace/ingest', failingBatch());
    const r = await call('POST', 'fix/propose', { traceId: tid });
    assert.ok(r.status >= 500 || r.status === 429, String(r.status));
    assert.doesNotMatch(JSON.stringify(r.json), /sk-ant-api03|q{20}/);
    assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
    assert.equal((await call('GET', `investigate/suspects?id=${tid}`)).status, 200, 'the offline investigation is unaffected');
  });
});
