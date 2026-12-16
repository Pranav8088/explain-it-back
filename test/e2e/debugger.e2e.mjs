// The debugger call view in the Traces view, in real Chromium, on the demo shop running as a REAL traced process.
// The recorded traces are real. The server's analysis (investigate/analyze) is computed here from those real spans and
// served through a route stub, so the view is tested independently of the server route; where the real route exists
// it is exercised too.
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

// The analysis the server is specified to return, computed from the real spans of a trace.
function analyze(trace, base) {
  const spans = trace.spansFlat.filter((s) => s.kind === 'function');
  const by = new Map();
  for (const s of spans) {
    const key = `${s.file || ''}:${s.fn || s.name}`;
    const m = by.get(key) || { key, name: s.fn || s.name, file: s.file || null, line: s.line || null, kind: 'function', calls: 0, totalMs: 0, selfMs: 0, maxMs: 0, errors: 0 };
    m.calls++; m.totalMs += s.durMs; m.selfMs += s.durMs; m.maxMs = Math.max(m.maxMs, s.durMs); if (s.outcome === 'error') m.errors++;
    by.set(key, m);
  }
  const methods = [...by.values()].map((m) => ({ ...m, avgMs: m.totalMs / m.calls }));
  const slowest = [...spans].sort((a, b) => b.durMs - a.durMs)[0];
  const out = { analysis: { methods, hot: methods.sort((a, b) => b.selfMs - a.selfMs).slice(0, 2).map((m) => m.key), criticalPath: slowest ? [slowest.spanId] : [], anomalies: slowest ? [{ spanId: slowest.spanId, key: `${slowest.file || ''}:${slowest.fn || slowest.name}`, kind: 'slow', reason: `${slowest.name} took the longest in this run`, score: 3 }] : [], stats: {} }, via: 'js' };
  if (base) out.diff = { added: [], missing: ['server/x.js:oldHelper'], slower: [{ key: methods[0].key, baseMs: 1, otherMs: 4.5, ratio: 4.5 }], newErrors: [], statusChanges: [] };
  return out;
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#tab-traces').click();

  // Record the same click twice: the second has a previous run to compare with.
  const record = async (n) => {
    await page.locator('#email').fill(`dev${n}@example.com`);
    await page.locator('#trace-record').click();
    await page.locator('#sub').click();
    await page.waitForFunction((c) => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-tree .sp-name')].some((e) => e.textContent === 'insertSubscription') && document.querySelector('explain-widget').shadowRoot.getElementById('trace-record').getAttribute('aria-pressed') === 'false', n, { timeout: 20000 });
  };

  // 1. An older server without the route: the panel is simply absent, no error banner.
  await page.route('**/explain/investigate/analyze*', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  await record(1);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.dbg').isVisible(), false, 'no analysis route: no panel');
  assert.equal(await page.locator('#trace-note').isVisible() && /analy/i.test(await page.locator('#trace-note').innerText()), false, 'and no error banner');
  await page.unroute('**/explain/investigate/analyze*');

  // 2. With the analysis (stubbed from the real spans).
  let askedFor = [];
  await page.route('**/explain/investigate/analyze*', async (route) => {
    const u = new URL(route.request().url());
    askedFor.push(u.searchParams.get('base') ? 'compare' : 'plain');
    const get = async (id) => (await (await fetch(`${url}explain/trace/get?id=${id}`)).json()).trace;
    const t = await get(u.searchParams.get('id'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(analyze(t, u.searchParams.get('base'))) });
  });
  await record(2);
  await page.locator('.dbg-row').first().waitFor();
  assert.match(await page.locator('.dbg-head').innerText(), /Methods/);
  const rows = await page.locator('.dbg-row').count();
  assert.ok(rows >= 1 && rows <= 6, `default view is short: ${rows}`);
  const text = await page.locator('.dbg').innerText();
  assert.match(text, /Worth a look/);
  assert.match(text, /Critical path/);
  assert.doesNotMatch(text, /dev2@example\.com/, 'never values');
  assert.equal(await page.locator('#trace-tree .sp[data-crit]').count(), 1, 'critical path span marked in the tree');
  assert.ok(await page.locator('#trace-tree .sp .dbg-badge').count() >= 1, 'anomaly badge on the row');

  // 3. Sorting.
  await page.locator('.dbg-sort').selectOption('calls');
  const callsCol = (await page.locator('.dbg-row .dbg-num:nth-child(2)').allInnerTexts()).map(Number);
  assert.deepEqual(callsCol, [...callsCol].sort((a, b) => b - a), 'sorted by calls, most first');

  // 4. Selecting a method highlights its spans, shows shapes and the existing source viewer.
  await page.locator('.dbg-sort').selectOption('selfMs');
  if (!(await page.locator('.dbg-row', { hasText: 'createSubscription' }).count())) await page.locator('.dbg > button.linkish', { hasText: /Show all/ }).click(); // details behind an expander
  const pick = page.locator('.dbg-row', { hasText: 'createSubscription' }).locator('.dbg-main');
  await pick.click();
  assert.equal(await pick.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#trace-tree .sp[data-hl]').count() >= 1, true, 'its spans are highlighted');
  assert.match(await page.locator('#trace-tree .sp[data-hl] .sp-name').first().innerText(), /createSubscription/);
  assert.match(await page.locator('.dbg-sel').innerText(), /arg 1: string\(\d+\)|No arguments/);
  await page.waitForFunction(() => /createSubscription/.test(document.querySelector('explain-widget').shadowRoot.getElementById('span-source').textContent));
  assert.match(await page.locator('.src-head strong').innerText(), /billing\.js:9$/);
  await pick.click();
  assert.equal(await page.locator('#trace-tree .sp[data-hl]').count(), 0, 'selecting again clears it');

  // 5. Keyboard: Enter on a focused row selects it, focus stays there.
  await pick.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pick.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => { const r = document.querySelector('explain-widget').shadowRoot; return r.activeElement?.classList.contains('dbg-main'); }), true, 'focus stays on the row');
  assert.match(await pick.getAttribute('aria-label'), /createSubscription: \d+ call/);

  // 6. Compare with the previous run, in plain words.
  await page.locator('.dbg-cmp').click();
  await page.locator('.dbg-diff li').first().waitFor();
  const diff = await page.locator('.dbg-diff').innerText();
  assert.match(diff, /oldHelper ran last time but not this time/);
  assert.match(diff, /is slower: 1\.0 ms before, 4\.5 ms now \(4\.5x\)/);
  assert.ok(askedFor.includes('compare'));

  // 7. "?" asks the AI through the Explain view, with the method key and what the table shows.
  await page.locator('.dbg-row', { hasText: 'createSubscription' }).locator('.dbg-why').click();
  assert.equal(await page.locator('#view-explain').isVisible(), true, 'the question is shown where the answer will appear');
  await page.waitForFunction(() => /\[key: [^\]]*createSubscription\]/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent));
  const asked = await page.locator('#log').innerText();
  assert.match(asked, /\d+ calls?, [\d.]+ (ms|s) spent in the method itself/);

  assert.deepEqual(errors, []);
  console.log('e2e debugger: all scenarios passed');
} finally {
  await browser.close();
  child.kill();
}
