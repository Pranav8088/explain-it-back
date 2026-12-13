// The source route shows code to the workspace, so it is held to the same standard as the static file handler:
// only indexed files, never secrets, never outside the repository, text redacted, staleness reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';

const files = {
  'src/app.js': 'export function main() {\n  const key = "sk-ant-api03-' + 'a'.repeat(40) + '";\n  return helper(key);\n}\nfunction helper(k) {\n  return k.length;\n}\n',
  'src/other.js': 'export const x = 1;\n',
  '.env': 'SECRET=hunter2\n',
  'config/credentials.json': '{"password":"x"}\n',
};
const repo = mkdtempSync(join(tmpdir(), 'eib-src-'));
for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), t); }
const outside = mkdtempSync(join(tmpdir(), 'eib-outside-'));
writeFileSync(join(outside, 'secret.js'), 'export const stolen = true;\n');
let linked = false;
try { symlinkSync(outside, join(repo, 'src', 'link'), 'dir'); linked = true; } catch { /* symlinks may need privileges on Windows */ }
const index = buildIndex(repo, { git: false });

async function withServer(opts, fn) {
  const handler = createExplainHandler({ index, root: repo, askFn: async () => 'x', dev: 'open', knowledge: false, perMinute: 0, ...opts });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (path, headers = {}) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: `/explain/${path}`, headers, agent: false }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, json: t ? JSON.parse(t) : null })); }).on('error', reject));
  try { await fn(get); } finally { server.close(); }
}

test('returns a numbered window, the containing indexed function, and redacts secrets in the text', () => withServer({}, async (get) => {
  const r = await get('source?file=src/app.js&line=3&context=2');
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.file, r.json.line, r.json.startLine, r.json.endLine, r.json.total], ['src/app.js', 3, 1, 5, 8]);
  assert.deepEqual(r.json.lines.map((l) => l.n), [1, 2, 3, 4, 5]);
  assert.deepEqual([r.json.symbol.name, r.json.symbol.line], ['main', 1], 'the static side: line 3 is inside main()');
  assert.equal(r.json.stale, false);
  assert.doesNotMatch(JSON.stringify(r.json), /a{20}/, 'the secret on line 2 never leaves');
  assert.match(r.json.lines[1].text, /REDACTED/);
  assert.equal((await get('source?file=src/app.js&line=6')).json.symbol.name, 'helper');
  assert.equal((await get('source?file=src/other.js&line=1')).json.symbol, null, 'a line outside any indexed function is reported as such');
}));

test('limits: the window is capped, lines are clamped, nonsense falls back safely', () => withServer({}, async (get) => {
  const big = await get('source?file=src/app.js&line=4&context=9999');
  assert.equal(big.json.endLine - big.json.startLine + 1 <= 8, true);
  assert.equal((await get('source?file=src/app.js&line=-5')).json.line, 1);
  assert.equal((await get('source?file=src/app.js&line=99999')).json.line, 8);
  assert.equal((await get('source?file=src/app.js&line=abc')).json.line, 1);
}));

test('only indexed, non-secret files inside the repository can be read', () => withServer({}, async (get) => {
  for (const [file, status] of [
    ['../outside.js', 400], ['..%2F..%2Fetc%2Fpasswd', 400], ['/etc/passwd', 400], ['C:/Windows/win.ini', 400], ['src/../../x', 400], ['', 400], ['%00', 400],
    ['.env', 403], ['config/credentials.json', 403], ['node_modules/x/index.js', 403], ['src/does-not-exist.js', 404], ['src/unindexed.js', 404], ['src', 404],
  ]) assert.equal((await get(`source?file=${file}&line=1`)).status, status, file);
  if (linked) {
    assert.equal((await get('source?file=src/link/secret.js&line=1')).status, 404, 'a symlink out of the repository is not in the index, so it is refused');
  }
}));

test('a file edited after indexing is reported stale, so line numbers are not trusted blindly', () => withServer({}, async (get) => {
  writeFileSync(join(repo, 'src/other.js'), '// a new first line\nexport const x = 1;\n');
  const r = await get('source?file=src/other.js&line=2');
  assert.equal(r.json.stale, true);
  writeFileSync(join(repo, 'src/other.js'), 'export const x = 1;\n');
  assert.equal((await get('source?file=src/other.js&line=1')).json.stale, false, 'and fresh again when the content matches the index');
}));

test('a deleted file is a clear 404, not a crash', () => withServer({}, async (get) => {
  const gone = mkdtempSync(join(tmpdir(), 'eib-gone-'));
  writeFileSync(join(gone, 'a.js'), 'export function a() {}\n');
  const ix = buildIndex(gone, { git: false });
  const { rmSync } = await import('node:fs');
  rmSync(join(gone, 'a.js'));
  const handler = createExplainHandler({ index: ix, root: gone, askFn: async () => 'x', dev: 'open', knowledge: false, perMinute: 0 });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/explain/source?file=a.js&line=1', agent: false }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) })); }).on('error', reject));
    assert.equal(r.status, 404);
    assert.match(r.json.error, /no longer exists/);
  } finally { server.close(); }
}));

test('needs access like everything that reads the repository; a foreign Host (DNS rebinding) and a missing root are refused', async () => {
  await withServer({}, async (get) => {
    assert.equal((await get('source?file=src/app.js&line=1', { host: 'attacker.example' })).status, 403);
  });
  await withServer({ dev: 'off' }, async (get) => { assert.equal((await get('source?file=src/app.js&line=1')).status, 403); });
  await withServer({ dev: 'token', devToken: 't0k' }, async (get) => {
    assert.equal((await get('source?file=src/app.js&line=1')).status, 403);
    assert.equal((await get('source?file=src/app.js&line=1', { 'x-explain-dev-token': 't0k' })).status, 200);
  });
  await withServer({ root: undefined }, async (get) => {
    const r = await get('source?file=src/app.js&line=1');
    assert.equal(r.status, 503, 'without a known repository root it says so instead of guessing');
  });
});
