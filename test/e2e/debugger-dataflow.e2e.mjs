// The Data journey section of the Traces view (first divergence card, hop chains) with the dataflow route stubbed.
// Runs in real Chromium on the demo shop as a REAL traced process; analyze and dataflow responses are route stubs.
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


const analysisBody = (t) => {
  const spans = t.spansFlat.filter((s) => s.kind === 'function');
  const methods = [...new Set(spans.map((s) => s.fn || s.name))].map((n) => ({ key: `x:${n}`, name: n, file: null, line: null, kind: 'function', calls: 1, totalMs: 1, selfMs: 1, maxMs: 1, avgMs: 1, errors: 0 }));
  return { analysis: { methods, hot: [], criticalPath: [], anomalies: [], stats: {} }, via: 'js' };
};
const obj = (n, keys) => ({ t: 'object', n, keys });
const LONG = 'a'.repeat(300);

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#tab-traces').click();
  await page.route('**/explain/investigate/analyze*', async (route) => {
    const t = (await (await fetch(`${url}explain/trace/get?id=${new URL(route.request().url()).searchParams.get('id')}`)).json()).trace;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(analysisBody(t)) });
  });
  const record = async (n) => {
    await page.locator('#email').fill(`dev${n}@example.com`);
    await page.locator('#trace-record').click();
    await page.locator('#sub').click();
    await page.waitForFunction(() => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-tree .sp-name')].some((e) => e.textContent === 'insertSubscription') && document.querySelector('explain-widget').shadowRoot.getElementById('trace-record').getAttribute('aria-pressed') === 'false', null, { timeout: 20000 });
  };

  // 1. Older server (404): nothing shown, no banner.
  await page.route('**/explain/investigate/dataflow*', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"nope"}' }));
  await record(1);
  await page.locator('.dbg-row').first().waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.dbg-flow').count(), 0, '404: no data journey section');
  assert.equal(await page.locator('#trace-note').isVisible() && /flow|journey/i.test(await page.locator('#trace-note').innerText()), false, 'no banner');
  await page.unroute('**/explain/investigate/dataflow*');

  // 2. A divergence, with long and redacted shapes. The stub records the requested URLs.
  let urls = [];
  let spanId = null;
  const flowBody = (withDv, id) => ({
    dataflow: {
      journeys: [
        { path: 'email', hops: [
          { spanId: id, key: 'a:createSubscription', where: 'arg', index: 0, shape: obj(3, ['id', 'name', 'role']), change: null },
          { spanId: id, key: 'a:createSubscription', where: 'ret', shape: { t: 'undefined' }, change: 'disappeared' },
        ] },
        { path: 'token', hops: [{ spanId: id, key: 'a:createSubscription', where: 'capture', shape: { t: 'string', n: 12, redacted: true }, change: null }] },
        { path: LONG, hops: [{ spanId: id, key: 'a:createSubscription', where: 'arg', index: 1, shape: { t: 'string', n: 300, v: LONG }, change: null }] },
        ...[1, 2, 3, 4, 5, 6].map((i) => ({ path: `p${i}`, hops: [{ spanId: id, key: 'k', where: 'arg', shape: { t: 'array', n: 0 }, change: null }] })),
      ],
      divergences: [],
      first: withDv ? { path: 'email', spanId: id, key: 'a:createSubscription', kind: 'disappeared', before: obj(3, ['id', 'name', 'role']), after: { t: 'undefined' }, reason: 'the field is gone', score: 9 } : null,
      stats: {},
    },
    via: 'rust',
  });
  let withDv = true;
  await page.route('**/explain/investigate/dataflow*', async (route) => {
    const u = new URL(route.request().url());
    urls.push(u.search);
    const t = (await (await fetch(`${url}explain/trace/get?id=${u.searchParams.get('id')}`)).json()).trace;
    spanId = t.spansFlat.find((s) => (s.fn || s.name) === 'createSubscription')?.spanId || t.spansFlat[1].spanId;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(flowBody(withDv, spanId)) });
  });
  await record(2);
  await page.locator('.dbg-first').waitFor();
  const card = await page.locator('.dbg-first').innerText();
  assert.match(card, /Where the data first went wrong/);
  assert.match(card, /In createSubscription the field email was object\{3 keys: id, name, role\} before and is missing after/);
  assert.match(card, /the field is gone/);

  // click the card: that span is selected in the tree
  await page.locator('.dbg-first-main').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('#trace-tree .sp[aria-selected="true"] .sp-name')?.textContent === 'createSubscription');

  // 3. Journeys: collapsed by default, first 6, show all.
  assert.equal(await page.locator('.dbg-j').count(), 6, 'first six paths');
  assert.equal(await page.locator('.dbg-hops').count(), 0, 'collapsed by default');
  await page.locator('.dbg-flow-more').click();
  assert.equal(await page.locator('.dbg-j').count(), 9);
  await page.locator('.dbg-flow-more').click();
  assert.equal(await page.locator('.dbg-j').count(), 6);

  // expand by keyboard
  const emailBtn = page.locator('.dbg-j-main', { hasText: /^.?email/ }).first();
  await emailBtn.focus();
  await page.keyboard.press('Enter');
  assert.equal(await emailBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.activeElement?.classList.contains('dbg-j-main')), true, 'focus kept');
  const chain = await page.locator('.dbg-hops').first().innerText();
  assert.match(chain, /createSubscription going in 1: object\{3 keys: id, name, role\}/);
  assert.match(chain, /coming out: missing\s*disappeared/);
  assert.equal(await page.locator('.dbg-hop--first').count(), 1, 'divergence hop highlighted');
  assert.match(await page.locator('.dbg-hop--first').innerText(), /first change/);

  // redacted and long shapes
  await page.locator('.dbg-j-main', { hasText: 'token' }).click();
  assert.match(await page.locator('.dbg-hops').nth(1).innerText(), /string\(12\) redacted/);
  await page.locator('.dbg-j-main', { hasText: 'token' }).click();
  const longBtn = page.locator('.dbg-j-main', { hasText: 'aaaaaaaa' });
  await longBtn.click();
  const hopTxt = await page.locator('.dbg-hops').last().innerText();
  assert.match(hopTxt, /string\(300\) "a+…"/, 'long value is clipped');
  assert.ok(hopTxt.length < 200);
  const over = await page.evaluate(() => { const f = document.querySelector('explain-widget').shadowRoot.querySelector('.dbg-flow'); return f.scrollWidth - f.clientWidth; });
  assert.ok(over <= 1, `no horizontal overflow (${over})`);
  await longBtn.click();

  // 4. "?" questions carry path, method, before and after.
  await page.locator('.dbg-first .dbg-why').click();
  assert.equal(await page.locator('#view-explain').isVisible(), true);
  await page.waitForFunction(() => /field email changed from object\{3 keys: id, name, role\} to missing/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent));
  assert.match(await page.locator('#log').innerText(), /method createSubscription/);
  await page.locator('#tab-traces').click();
  await page.locator('.dbg-j', { hasText: /^.?email/ }).locator('.dbg-why').click();
  await page.waitForFunction(() => /Follow the field email .*createSubscription going in: object\{3 keys.*coming out: missing \[disappeared\]/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent));
  await page.locator('#tab-traces').click();

  // 5. Compare with passing run passes base= (needs a previous run: the second recording has one).
  urls = [];
  await page.locator('.dbg-flow-cmp').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('.dbg-flow-cmp')?.getAttribute('aria-pressed') === 'true');
  await page.waitForTimeout(300);
  assert.ok(urls.some((u) => /[?&]base=/.test(u)), `base= passed: ${urls}`);

  // 6. Clean run: no divergence.
  withDv = false;
  await record(3);
  await page.locator('.dbg-first-ok').waitFor();
  assert.match(await page.locator('.dbg-first').innerText(), /The data kept its shape through every recorded method/);
  assert.match(await page.locator('.dbg-first').innerText(), /Only methods that were recorded/);
  assert.equal(await page.locator('.dbg-first .dbg-why').count(), 0);

  assert.deepEqual(errors, []);
  console.log('e2e debugger-dataflow: all scenarios passed');
} finally {
  await browser.close();
  child.kill();
}
