// Investigate -> fix -> verify in real Chromium, on a real temp project with a real failing test.
// Only the model is scripted. The ranking, the consent card, the diff, the test runs and the rollback are all real.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const BUG = 'export function add(a, b) {\n  return a - b;\n}\n';
const root = mkdtempSync(join(tmpdir(), 'eib-e2e-fix-'));
const files = {
  'package.json': JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node --test' } }),
  'src/math.js': BUG,
  'math.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/math.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
};
for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); }

const calls = [];
const askFn = async (a) => { calls.push(a); return JSON.stringify({ rationale: 'add() subtracts instead of adding.', edits: [{ file: 'src/math.js', find: 'return a - b;', replace: 'return a + b;' }] }); };
const llm = { provider: 'openai', apiKey: 'sk-server-only-0000000000000000', model: 'gpt-test', providerName: 'OpenAI' };
const handler = createExplainHandler({ index: buildIndex(root, { git: false }), root, askFn, llm, dev: 'open', knowledge: false, perMinute: 0, traceDb: false });
const server = http.createServer(async (req, res) => {
  if (await handler(req, res)) return;
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>t</title><h1>app</h1><explain-widget server="/explain"></explain-widget><script type="module" src="/explain/widget/explain-widget.js"></script>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const tid = 'c'.repeat(32);
const sid = (n) => n.toString(16).padStart(16, '0');
const ingest = await fetch(`${url}explain/trace/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events: [
  { type: 'span', traceId: tid, spanId: sid(1), kind: 'http.server', source: 'node', name: 'GET /add', t0: Date.now() - 50, durMs: 5, outcome: 'error' },
  { type: 'span', traceId: tid, spanId: sid(2), parentId: sid(1), kind: 'function', source: 'node', name: 'add', file: 'src/math.js', line: 1, t0: Date.now() - 49, durMs: 2, outcome: 'error', error: { name: 'Error', message: 'wrong sum', file: 'src/math.js', line: 2 } },
] }) });
assert.equal(ingest.status, 200);

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); console.log('pageerror', e.message); });
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#tab-traces').click();
  await page.locator('#trace-list li').first().click();

  // 1. Likely cause: ranked, labelled inferred, links to the exact source line. No AI was used.
  await page.locator('#invest .inv-sum').waitFor();
  assert.match(await page.locator('#invest').innerText(), /Likely cause\s+INFERRED/);
  assert.match(await page.locator('#invest .inv-list').innerText(), /add\s+src\/math\.js:2/);
  assert.equal(calls.length, 0);

  // 2. Proposing a fix shows the consent card first; Cancel sends nothing.
  await page.getByRole('button', { name: 'Propose a fix (AI)' }).click();
  await page.locator('#invest-consent .consent-actions').waitFor();
  assert.match(await page.locator('#invest-consent').innerText(), /Send to OpenAI\?/);
  assert.equal(calls.length, 0, 'nothing sent before consent');
  await page.getByRole('button', { name: 'Cancel, send nothing' }).click();
  await page.locator('#invest .inv-fix').getByText('Not sent. Nothing left your machine.').waitFor();
  assert.equal(calls.length, 0);

  // 3. Approve: a proposal appears, labelled unverified, and the file is untouched.
  await page.getByRole('button', { name: 'Propose a fix (AI)' }).click();
  await page.locator('#invest-consent .consent-actions').waitFor();
  await page.getByRole('button', { name: 'Send to OpenAI' }).click();
  await page.locator('.inv-card').waitFor();
  assert.equal(calls.length, 1);
  assert.match(await page.locator('.inv-card').innerText(), /AI-PROPOSED · UNVERIFIED/);
  assert.match(await page.locator('.inv-diff').innerText(), /- return a - b;\s+\+ return a \+ b;/);
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);

  // 4. Apply and run tests: observed before/after, the file is fixed, rollback restores it.
  await page.getByRole('button', { name: 'Apply and run tests' }).click();
  await page.locator('.inv-ok').waitFor({ timeout: 90_000 });
  assert.match(await page.locator('.inv-ok').innerText(), /failed before the fix and pass after/);
  assert.match(readFileSync(join(root, 'src/math.js'), 'utf8'), /a \+ b/);
  await page.getByRole('button', { name: 'Roll back' }).click();
  await page.getByText('Rolled back. Your files are as they were.').waitFor();
  assert.equal(readFileSync(join(root, 'src/math.js'), 'utf8'), BUG);
  assert.deepEqual(errors, []);
  console.log('investigate e2e: ok');
} finally {
  await browser.close();
  server.close(); handler.close();
}
