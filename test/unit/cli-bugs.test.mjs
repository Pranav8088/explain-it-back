// CLI and bug-hunting regressions: flags that parse, numbers that are numbers, file names git quotes,
// a CI gate that reads only real findings, indexes that say what they left out and when they went stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cmdBugs, cmdDoctor, cmdIndex, readFindings, unquoteGitPath } from '../../cli/commands.js';
import { normalizeGraphFlag } from '../../cli/explain.js';

const CLI = join(import.meta.dirname, '../../cli/explain.js');
const quiet = () => {};
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });
function repo(files, { git = false } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'eib-cli-'));
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
  if (git) {
    const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'pipe' });
    g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  }
  return d;
}

// ---------- P1: --graph has two documented meanings ----------

test('P1: `explain <file> --graph` prints the import graph; `explain index --graph <path>` still takes a path', () => {
  const d = repo({ 'a.js': "import './b.js';\n", 'b.js': 'export const b = 1;\n' });
  for (const args of [[join(d, 'a.js'), '--graph'], ['--graph', join(d, 'a.js')], [join(d, 'a.js'), '--graph', '--depth', '1']]) {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, /b\.js/, args.join(' '));
  }
  const bad = run(['index', d, '--out', join(d, 'ix.json'), '--graph', join(d, 'nope.json'), '--no-knowledge']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /graphify graph .*nope\.json/, 'the path was taken as the graph to merge');
  assert.deepEqual(normalizeGraphFlag(['x.js', '--graph']), ['x.js', '--graph=']);
  assert.deepEqual(normalizeGraphFlag(['index', '--graph', 'g.json']), ['index', '--graph', 'g.json']);
});

// ---------- P12: numbers ----------

test('P12: numeric options reject non-numbers instead of silently doing nothing', () => {
  const d = repo({ 'a.js': 'function f() {}\n' });
  for (const [args, re] of [
    [['index', d, '--out', join(d, 'ix.json'), '--max-files', 'lots'], /--max-files must be a whole number of at least 1 \(got "lots"\)/],
    [['serve', '--port', '99999', '--dev', 'off'], /--port must be a whole number from 0 to 65535/],
    [['bugs', '--passes', '0'], /--passes must be a whole number from 1 to 20/],
    [[join(d, 'a.js'), '--depth', 'deep', '--dry-run'], /--depth must be a whole number/],
  ]) {
    const r = run(args, { cwd: d });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, re);
  }
  assert.ok(!existsSync(join(d, 'ix.json')), 'nothing was written');
});

// ---------- P13: file names git quotes ----------

test('P13: explain bugs checks changed files with non-ASCII names, spaces and quotes', async () => {
  // Windows forbids `"` in file names; elsewhere it is legal, and git C-quotes it even with core.quotepath=off.
  const quoted = process.platform === 'win32' ? [] : ['q"uote.js'];
  const d = repo({ 'café.js': 'export function f() {\n  return 1;\n}\n', 'my file.js': 'export function g() {\n  return 2;\n}\n', ...Object.fromEntries(quoted.map((q) => [q, 'export function h() {\n  return 3;\n}\n'])) }, { git: true });
  writeFileSync(join(d, 'café.js'), 'export function f() {\n  return eval(location.hash);\n}\n');
  writeFileSync(join(d, 'my file.js'), 'export function g() {\n  return eval(x);\n}\n');
  for (const q of quoted) writeFileSync(join(d, q), 'export function h() {\n  return eval(y);\n}\n');
  writeFileSync(join(d, 'naïve-new.js'), 'export function n() {\n  return 4;\n}\n');
  execFileSync('git', ['-C', d, 'config', 'diff.noprefix', 'true']); // a user setting that changes diff headers
  const out = await cmdBugs({ root: d, dryRun: true });
  for (const f of ['café.js', 'my file.js', 'naïve-new.js', ...quoted.map((q) => q.replace('"', '&quot;'))]) assert.match(out, new RegExp(`<code file="${f.replace('.', '\\.')}"`), f);
  assert.match(out, /<diff>[\s\S]*eval\(location\.hash\)/);
  assert.equal(unquoteGitPath('"caf\\303\\251.js"'), 'café.js');
  const { index } = cmdIndex({ dir: d, graphify: false, log: quiet });
  assert.equal(index.files.find((f) => f.path === 'café.js').commits[0]?.subject, 'init', 'git history is attached to non-ASCII file names');
  assert.equal(unquoteGitPath('"b/q\\"uote.js"'), 'b/q"uote.js');
});

test('explain bugs <folder> works outside git, and refuses paths outside the project', async () => {
  const d = repo({ 'src/a.js': 'export function a() {\n  return 1;\n}\n', 'src/b.js': 'export function b() {\n  return 2;\n}\n', 'other.js': 'export function o() {\n  return 3;\n}\n' });
  const out = await cmdBugs({ root: d, target: 'src', dryRun: true });
  assert.match(out, /<code file="src\/a\.js"/);
  assert.match(out, /<code file="src\/b\.js"/);
  await assert.rejects(cmdBugs({ root: join(d, 'src'), target: '../other.js', dryRun: true }), /is outside/);
});

// ---------- P15: the CI gate ----------

test('P15: readFindings counts finding headings only, not dismissed leads', () => {
  const dismissed = 'No bugs found in the code shown.\n\n**Checked and OK**\n- svc.js:2 [high] sql-concat: not SQL, dismissed.';
  assert.deepEqual(readFindings(dismissed), { severities: [], noBugs: true });
  const real = '**[high] SQL injection** — `svc.js:13`\n- **What goes wrong:** ...\n\n1. **[low] Unused variable** — `svc.js:2`\n\n### Checked and OK\n- **[critical] looked bad** but is fine';
  assert.deepEqual(readFindings(real).severities, ['high', 'low']);
  assert.deepEqual(readFindings('The [high] severity label appears in prose only.').severities, []);
});

test('P15: --fail-on fails on real findings, passes on dismissed ones, and fails closed on unreadable answers', async () => {
  const d = repo({ 'svc.js': 'export function pay(x) {\n  return x;\n}\n' }, { git: true });
  writeFileSync(join(d, 'svc.js'), 'export function pay(x) {\n  return x + 1;\n}\n');
  const gate = async (answer) => {
    const before = process.exitCode;
    process.exitCode = undefined;
    const out = await cmdBugs({ root: d, failOn: 'high', askFn: async () => answer });
    const failed = process.exitCode === 1;
    process.exitCode = before;
    return { failed, out };
  };
  assert.equal((await gate('No bugs found in the code shown.\n\n**Checked and OK**\n- svc.js:2 [high] sql-concat: dismissed')).failed, false);
  assert.equal((await gate('**[high] Off by one** — `svc.js:2`')).failed, true);
  assert.equal((await gate('**[medium] Rounding** — `svc.js:2`')).failed, false, 'below the threshold');
  const garbled = await gate('I looked at it and it seems mostly fine, maybe check the math.');
  assert.equal(garbled.failed, true, 'an answer the gate cannot read never passes CI');
  assert.match(garbled.out, /cannot be trusted: failing/);
});

test('bug findings that cite lines which do not exist are flagged', async () => {
  const d = repo({ 'svc.js': 'export function pay(x) {\n  return x;\n}\n' }, { git: true });
  writeFileSync(join(d, 'svc.js'), 'export function pay(x) {\n  return x + 1;\n}\n');
  const out = await cmdBugs({ root: d, askFn: async () => '**[high] Overflow** — `svc.js:2`\n\n**[low] Ghost** — `svc.js:88`\n\n**[low] Elsewhere** — `lib/none.js:3`' });
  assert.match(out, /Locations that do not check out[\s\S]*! svc\.js:88 {2}no such file or line[\s\S]*! lib\/none\.js:3/);
  assert.doesNotMatch(out, /! svc\.js:2 /, 'the real location is not flagged');
});

// ---------- P10, atomic writes, P18, P19 ----------

test('P10: a broken graph.json found in the repo is skipped with a warning; one you asked for is an error', () => {
  const d = repo({ 'x.js': 'function f() {}\n', '.graphify/graph.json': '{ not json' });
  const logs = [];
  const { index, outPath } = cmdIndex({ dir: d, log: (m) => logs.push(m) });
  assert.ok(index.symbols.length >= 1 && !index.graph);
  assert.match(logs.join('\n'), /ignored the graphify graph at .*could not be read/);
  assert.ok(JSON.parse(readFileSync(outPath, 'utf8')).symbols.length >= 1);
  assert.throws(() => cmdIndex({ dir: d, graph: join(d, '.graphify/graph.json'), log: quiet }), /Cannot use the graphify graph/);
});

test('the index is written atomically (no temporary files left behind)', () => {
  const d = repo({ 'x.js': 'function f() {}\n' });
  cmdIndex({ dir: d, graphify: false, log: quiet });
  cmdIndex({ dir: d, graphify: false, log: quiet });
  assert.deepEqual(readdirSync(join(d, '.explain')).filter((f) => f.endsWith('.tmp')), []);
  assert.ok(JSON.parse(readFileSync(join(d, '.explain/index.json'), 'utf8')).hashes['x.js']);
});

test('P18 + P19: files left out are listed with a reason; edited files are reported as stale', async () => {
  const d = repo({ 'big.js': 'function huge() {}\n' + '// x\n'.repeat(120000), 'min.js': 'var a=' + '1+'.repeat(5000) + '1;\nvar b=2;\nvar c=3;\nvar d=4;\n', 'app.js': 'export function pay() {\n  return 1;\n}\n' }, { git: true });
  const logs = [];
  const { index } = cmdIndex({ dir: d, graphify: false, log: (m) => logs.push(m) });
  assert.deepEqual(index.skipped.map((s) => s.path).sort(), ['big.js', 'min.js']);
  assert.match(index.skipped.find((s) => s.path === 'big.js').reason, /larger than/);
  assert.match(logs.join('\n'), /not indexed: 2 files \(1 larger than 400 kB, 1 minified/);

  writeFileSync(join(d, 'app.js'), '// a new header\n// moves every line\nexport function pay() {\n  return 1;\n}\n'); // uncommitted
  const out = [];
  const exit = process.exitCode;
  await cmdDoctor({ dir: d, log: (m) => out.push(m) });
  process.exitCode = exit;
  const text = out.join('\n');
  assert.match(text, /1 indexed file has changed since indexing, so line numbers in answers may be off: app\.js/);
  assert.match(text, /2 files were found but not indexed/);
});
