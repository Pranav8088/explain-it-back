// The case file at the top of the Traces view, in real Chromium on the demo shop as a REAL traced process.
// One scenario uses the real investigate/case route; the others stub it to pin the wording and the interactions.
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = join(import.meta.dirname, '..', '..');
const SHOP = join(ROOT, 'demo', 'shop');
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const child = spawn(process.execPath, ['--import', pathToFileURL(join(ROOT, 'src', 'trace', 'register.js')).href, join(SHOP, 'traced.mjs')], {
  cwd: SHOP, windowsHide: true,
  env: { ...process.env, PORT: String(port), EXPLAIN_NO_DOTENV: '1', EXPLAIN_DEMO_FAKE_AI: '1', EXPLAIN_TRACE_LEVEL: 'detailed', EXPLAIN_TRACE_ROOT: SHOP, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${port}/explain/trace/ingest` },
});
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });
await new Promise((ok, fail) => { const t = setInterval(() => { if (/LISTENING/.test(log)) { clearInterval(t); ok(); } }, 50); child.on('exit', (c) => fail(new Error(`demo exited (${c}): ${log}`))); setTimeout(() => fail(new Error(`demo did not start: ${log}`)), 20000); });
const browser = await chromium.launch();

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#tab-traces').click();
  const record = async (n) => {
    await page.locator('#email').fill(`dev${n}@example.com`);
    await page.locator('#trace-record').click();
    await page.locator('#sub').click();
    await page.waitForFunction(() => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-tree .sp-name')].some((e) => e.textContent === 'insertSubscription') && document.querySelector('explain-widget').shadowRoot.getElementById('trace-record').getAttribute('aria-pressed') === 'false', null, { timeout: 20000 });
  };

  // 1. The real route: the verdict is the first thing in the Traces view, above the call tree.
  await record(1);
  await page.locator('.cf-verdict').waitFor();
  const verdict = (await page.locator('.cf-verdict').innerText()).trim();
  assert.ok(verdict.length > 10, 'a verdict headline is shown');
  assert.match(await page.locator('.cf-head').innerText(), /CASE FILE|Case file/i);
  assert.match(await page.locator('.cf-head').innerText(), /OBSERVED|INFERRED/);
  assert.match(await page.locator('.cf-head').innerText(), /confidence/);
  assert.match(await page.locator('.cf').innerText(), /Not observed/);
  const [cfBox, treeBox] = [await page.locator('.cf').boundingBox(), await page.locator('#trace-tree').boundingBox()];
  assert.ok(cfBox.y < treeBox.y, 'the case file is above the call tree');
  assert.equal(await page.locator('.cf button:has-text("Explain for me")').count(), 1);
  assert.equal(await page.locator('.cf button:has-text("Copy as report")').count(), 1);

  // The stub aims at the real function spans of whichever trace is asked for.
  const ids = new Map();
  const spansOf = async (id) => {
    if (!ids.has(id)) { const t = (await (await fetch(`${url}explain/trace/get?id=${id}`)).json()).trace; ids.set(id, t.spansFlat.filter((s) => s.kind === 'function' && s.file).map((s) => s.spanId)); }
    return ids.get(id);
  };
  const stub = (id, [a, b]) => ({ case: { traceId: id, title: 'POST /x', verdict: { headline: '`validate` had `email` in argument 1, but `save` got it without it.', confidence: 'high', basis: ['b'], label: 'inferred' }, where: { key: 'k', file: 'server/x.js', line: 3, fn: 'save', spanId: a }, whatHappened: ['One.', 'Two.', 'Three.'], evidence: [{ kind: 'divergence', text: 'email was dropped', label: 'observed', spanId: a }, { kind: 'error', text: 'save failed with TypeError', label: 'observed', spanId: b }], nextSteps: ['Open it.'], gaps: ['Argument shapes were not recorded.'] }, markdown: '# Case file: POST /x\n\nverdict here' });
  await page.route('**/explain/investigate/case*', async (route) => {
    const id = new URL(route.request().url()).searchParams.get('id');
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stub(id, await spansOf(id))) });
  });

  // 2. Stubbed: wording, "Where" and an evidence row select their span; keyboard operable.
  await record(2);
  await page.locator('.cf-verdict').filter({ hasText: 'got it without it' }).waitFor();
  const [a, b] = await spansOf(await page.evaluate(async (u) => (await (await fetch(`${u}explain/trace/list`)).json()).traces[0].traceId, url));
  assert.ok(a && b, 'the demo recorded function spans');
  await page.locator('.cf-where .cf-link').click();
  assert.equal(await page.locator(`#trace-tree li[data-id="${a}"]`).getAttribute('aria-selected'), 'true', 'Where selects the span');
  await page.locator('#span-source').waitFor();
  assert.ok((await page.locator('#span-source').innerText()).length > 0, 'the source viewer opens');
  await page.locator('.cf-evidence li').nth(1).locator('.cf-link').click();
  assert.equal(await page.locator(`#trace-tree li[data-id="${b}"]`).getAttribute('aria-selected'), 'true', 'an evidence row selects its span');
  await page.locator('.cf-where .cf-link').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator(`#trace-tree li[data-id="${a}"]`).getAttribute('aria-selected'), 'true', 'Enter on Where selects the span');
  await page.locator('.cf-evidence li').nth(1).locator('.cf-link').focus();
  await page.keyboard.press('Space');
  assert.equal(await page.locator(`#trace-tree li[data-id="${b}"]`).getAttribute('aria-selected'), 'true', 'Space on an evidence row selects its span');
  assert.deepEqual(await page.locator('.cf-gaps li').allInnerTexts(), ['Argument shapes were not recorded.']);

  // 3. Copy as report puts the (server-redacted) markdown on the clipboard.
  await page.locator('.cf-actions button:has-text("Copy as report")').click();
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), '# Case file: POST /x\n\nverdict here');
  assert.match(await page.locator('#trace-note').innerText(), /copied/i);

  // 4. Explain for me goes through the normal send path (the Explain view), with the whole case as text.
  await page.locator('.cf-actions button:has-text("Explain for me")').click();
  await page.locator('#log .user, #log [data-role="user"], #log .msg.user').first().waitFor({ timeout: 5000 }).catch(() => {});
  assert.match(await page.locator('#log').innerText(), /Explain this case file/);
  assert.match(await page.locator('#log').innerText(), /verdict here/);
  await page.locator('#tab-traces').click();

  // 5. An older server (404): no case file, no banner.
  await page.unroute('**/explain/investigate/case*');
  await page.route('**/explain/investigate/case*', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"nope"}' }));
  await record(3);
  await page.locator('.dbg-row').first().waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.cf').isVisible(), false, '404: case file hidden');
  assert.equal(await page.locator('#trace-note').isVisible() && /case/i.test(await page.locator('#trace-note').innerText()), false, 'no banner');

  assert.deepEqual(errors, []);
  console.log('e2e case: all scenarios passed');
} finally {
  await browser.close();
  child.kill();
}
