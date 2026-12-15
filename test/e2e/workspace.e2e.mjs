// The investigation workspace in real Chromium, against the demo shop running as a REAL traced process:
// the backend is instrumented by the preload, the frontend JS is served instrumented, the widget records the click.
// Nothing is mocked: every row in the Traces view was produced by code that actually ran.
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
const url = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch();

const names = (page) => page.locator('#trace-tree .sp-name').allInnerTexts();
const waitTree = (page, re, ms = 15000) => page.waitForFunction((src) => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-tree .sp-name')].some((e) => new RegExp(src).test(e.textContent)), re.source, { timeout: ms });
const row = (page, name) => page.locator('#trace-tree .sp', { has: page.locator('.sp-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`) }) }).first();

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('#fab').click();

  // 1. Docked, full height, on the right edge; views are tabs; there is no User/Dev switch.
  {
    const box = await page.locator('#panel').boundingBox();
    assert.equal(Math.round(box.y), 0);
    assert.equal(Math.round(box.height), 800, 'full height');
    assert.equal(Math.round(box.x + box.width), 1280, 'docked to the right edge');
    assert.ok(box.width >= 500 && box.width <= 560, `default width ${box.width}`);
    assert.deepEqual(await page.locator('#views [role=tab]').allInnerTexts(), ['Explain', 'Traces', 'Status']);
    assert.equal(await page.locator('#modes').count(), 0);
    assert.equal(await page.locator('#fab').isVisible(), false, 'the launcher steps aside while the panel is open');
  }

  // 2. Resize by dragging, by keyboard, persistence, and push-the-page.
  {
    const before = (await page.locator('#panel').boundingBox()).width;
    const handle = await page.locator('#resize').boundingBox();
    await page.mouse.move(handle.x + 3, 300);
    await page.mouse.down();
    await page.mouse.move(handle.x - 97, 300, { steps: 6 });
    await page.mouse.up();
    const after = (await page.locator('#panel').boundingBox()).width;
    assert.ok(Math.abs(after - (before + 100)) <= 2, `dragged 100px wider: ${before} -> ${after}`);
    await page.locator('#resize').focus();
    await page.keyboard.press('ArrowLeft');
    assert.ok(Math.abs((await page.locator('#panel').boundingBox()).width - (after + 24)) <= 2, 'keyboard grows it by 24');
    await page.keyboard.press('Home');
    assert.equal(Math.round((await page.locator('#panel').boundingBox()).width), 360, 'Home = minimum');
    await page.keyboard.press('End');
    assert.ok((await page.locator('#panel').boundingBox()).width <= 1100, 'End is capped');
    await page.keyboard.press('Home');
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowLeft');
    const w = Math.round((await page.locator('#panel').boundingBox()).width);
    assert.equal(w, 360 + 7 * 24);
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('explain-it-back:layout'))).width, w, 'width persisted');
    // push
    assert.equal(await page.evaluate(() => document.documentElement.style.marginRight), '');
    await page.locator('#push').click();
    assert.equal(await page.evaluate(() => document.documentElement.style.marginRight), `${w}px`);
    assert.equal(await page.locator('#push').getAttribute('aria-pressed'), 'true');
    await page.locator('#close').click();
    assert.equal(await page.evaluate(() => document.documentElement.style.marginRight), '', 'closing gives the page back');
    await page.locator('#fab').click();
    assert.equal(await page.evaluate(() => document.documentElement.style.marginRight), `${w}px`);
    await page.locator('#push').click();
    assert.equal(await page.evaluate(() => document.documentElement.style.marginRight), '', 'toggled off: the page is exactly as it was');
  }

  // 3. Empty states are honest. (The page's own file requests were recorded already: clear them first.)
  await page.locator('#tab-traces').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-list .tr').length > 0);
  await page.locator('#trace-clear').click();
  assert.match(await page.locator('#trace-clear').innerText(), /Delete \d+ saved traces?\? Click again/);
  assert.ok(await page.locator('#trace-list .tr').count() > 0, 'the first press deletes nothing');
  await page.locator('#trace-clear').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-list .tr').length === 0);
  assert.equal(await page.locator('#trace-empty').isVisible(), true);
  assert.match(await page.locator('#trace-empty').innerText(), /(mikiwame|explain) trace -- node server\.js/);
  assert.equal(await page.locator('#trace-tree .sp').count(), 0, 'no invented rows');
  assert.match(await page.locator('#span-detail').innerText(), /Select a trace/);

  // 4. Record a real click: the browser half and the server half arrive as ONE trace.
  await page.locator('#email').fill('dev@example.com');
  await page.locator('#trace-record').click();
  assert.equal(await page.locator('#trace-record').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#trace-note').innerText(), /Click something on the page/);
  assert.equal(await page.evaluate(() => typeof window.__eib), 'object', 'the page recorder exists only while armed');
  await page.locator('#sub').click();
  await waitTree(page, /^insertSubscription$/);
  assert.equal(await page.evaluate(() => typeof window.__eib), 'undefined', 'and is gone again afterwards');
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('trace-record').getAttribute('aria-pressed') === 'false');
  assert.equal(await page.evaluate(() => document.getElementById('status').textContent.startsWith('Subscribed')), true, 'the click behaved normally while recorded');
  const all = await names(page);
  for (const n of ['click button#sub', 'handleSubscribe', 'isValidEmail', 'POST /api/subscribe', 'subscribeRoute', 'createSubscription', 'findActiveSubscription', 'chargeCard', 'insertSubscription', 'showStatus']) assert.ok(all.includes(n), `${n} is in the trace: ${all.join(' | ')}`);
  assert.equal(all.filter((n) => n === 'POST /api/subscribe').length, 2, 'the browser request and the server request are both there');
  // Every request to the instrumented server is a trace; exactly one holds the click.
  const list = await page.locator('#trace-list .tr').allInnerTexts();
  assert.ok(list.length >= 1, `traces listed: ${list.length}`);
  assert.equal(list.filter((t) => /browser \+ node/.test(t)).length, 1);
  await page.locator('#trace-filter').fill('POST /api/subscribe');
  assert.equal(await page.locator('#trace-list .tr').count(), 1, 'the filter narrows the list');
  await page.locator('#trace-filter').fill('zzz-nothing');
  assert.equal(await page.locator('#trace-nomatch').isVisible(), true);
  assert.equal(await page.locator('#trace-list .tr').count(), 0);
  await page.locator('#trace-filter').press('Escape');
  assert.equal(await page.locator('#trace-filter').inputValue(), '', 'Esc clears the filter');
  assert.equal(await page.locator('#panel').isVisible(), true, 'and does not close the panel');
  assert.equal(await page.locator('#trace-list .tr').count(), list.length);
  // nesting: the server request hangs under the browser request, the service under the route
  const depth = async (name, nth = 0) => Number(await page.locator('#trace-tree .sp', { has: page.locator('.sp-name', { hasText: new RegExp(`^${name}$`) }) }).nth(nth).getAttribute('aria-level'));
  assert.equal(await depth('POST /api/subscribe', 1), (await depth('POST /api/subscribe', 0)) + 1, 'server request is a child of the browser request');
  assert.equal(await depth('createSubscription'), (await depth('subscribeRoute')) + 1);
  assert.equal(await depth('insertSubscription'), (await depth('createSubscription')) + 1);

  // 5. Selecting a step shows where it ran, with the real source and the static cross-check.
  await row(page, 'createSubscription').click();
  const detail = await page.locator('#span-detail').innerText();
  assert.match(detail, /OBSERVED/);
  assert.match(detail, /in the server process/);
  assert.match(detail, /Duration/);
  await page.waitForFunction(() => /createSubscription/.test(document.querySelector('explain-widget').shadowRoot.getElementById('span-source').textContent));
  assert.match(await page.locator('.src-head strong').innerText(), /^server\/services\/billing\.js:9$/);
  assert.match(await page.locator('.src-line--hit').innerText(), /export async function createSubscription/);
  assert.match(await page.locator('.src-head .badge').innerText(), /STATICALLY VERIFIED/);
  assert.ok((await page.locator('.src-line').count()) >= 10);
  assert.match(await page.locator('#span-detail').innerText(), /arg 1: string\(\d+\)/, 'argument SHAPES are shown at the detailed level');
  assert.doesNotMatch(await page.locator('#span-detail').innerText(), /dev@example\.com/, 'never the values');
  // a browser function resolves to the frontend file
  await row(page, 'handleSubscribe').click();
  await page.waitForFunction(() => /public\/app\.js:4/.test(document.querySelector('explain-widget').shadowRoot.getElementById('span-source').textContent));
  assert.match(await page.locator('#span-detail').innerText(), /in the browser/);
  // a request is not a function: no pretend source line
  await page.locator('#trace-tree .sp', { has: page.locator('.sp-name', { hasText: /^POST \/api\/subscribe$/ }) }).first().click();
  assert.match(await page.locator('#span-source').innerText(), /A request has no single source line/);

  // 6. Keyboard: arrows move through the tree, Left goes to the parent.
  await row(page, 'createSubscription').focus();
  await row(page, 'createSubscription').click();
  await page.keyboard.press('ArrowDown');
  const afterDown = await page.locator('#trace-tree .sp[aria-selected=true] .sp-name').innerText();
  assert.notEqual(afterDown, 'createSubscription');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#trace-tree .sp[aria-selected=true] .sp-name').innerText(), 'createSubscription', 'Left selects the parent');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#trace-tree .sp[aria-selected=true] .sp-name').innerText(), 'subscribeRoute');
  await page.keyboard.press('Home');
  assert.equal((await page.locator('#trace-tree .sp[aria-selected=true]').getAttribute('aria-level')), '1');
  // detail links navigate too
  await row(page, 'subscribeRoute').click();
  await page.locator('#span-detail .linkish', { hasText: '↓ createSubscription' }).click();
  assert.equal(await page.locator('#trace-tree .sp[aria-selected=true] .sp-name').innerText(), 'createSubscription');

  // 7. Nothing the user typed leaked into the stored trace (checked through the server's own API).
  const stored = await page.evaluate(async () => { const l = await (await fetch('/explain/trace/list')).json(); const t = await (await fetch(`/explain/trace/get?id=${l.traces[0].traceId}`)).json(); return JSON.stringify(t); });
  assert.doesNotMatch(stored, /dev@example\.com/);
  assert.match(stored, /"provenance":"observed"/);

  // 8. A click that makes no request: the trace SAYS the server was not reached.
  await page.locator('#email').fill('not-an-email');
  await page.locator('#trace-record').click();
  const tracesBefore = await page.locator('#trace-list .tr').count();
  await page.locator('#sub').click();
  await page.waitForFunction((n) => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-list .tr').length > n, tracesBefore, { timeout: 20000 });
  assert.match(await page.locator('#trace-note').innerText(), /Only the browser side was recorded/);
  const second = await names(page);
  assert.ok(second.includes('handleSubscribe') && second.includes('isValidEmail') && second.includes('showStatus'));
  assert.equal(second.some((n) => /createSubscription|subscribeRoute/.test(n)), false, 'the backend steps are absent because they did not run');
  assert.equal(second.some((n) => n === 'POST /api/subscribe'), false, 'and so is the request');

  // 9. Cancel: Escape stops recording, nothing is stored, the page is restored.
  const countBefore = await page.locator('#trace-list .tr').count();
  await page.locator('#trace-record').click();
  assert.equal(await page.evaluate(() => typeof window.__eib), 'object');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => /cancelled/.test(document.querySelector('explain-widget').shadowRoot.getElementById('trace-note').textContent));
  assert.equal(await page.evaluate(() => typeof window.__eib), 'undefined');
  assert.equal(await page.locator('#trace-record').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#panel').isVisible(), true, 'Esc cancelled the recording, it did not close the panel');
  await page.locator('#trace-refresh').click();
  assert.equal(await page.locator('#trace-list .tr').count(), countBefore);

  // 10. Coverage is disclosed.
  await page.locator('#trace-list .tr', { hasText: 'browser + node' }).click();
  await page.locator('#trace-coverage summary').waitFor();
  assert.match(await page.locator('#trace-coverage summary').innerText(), /Coverage: \d+ functions instrumented/);

  // 10b. A question about what happened is answered from the recording, with the gate's verdict, and the trace opens from the answer.
  await page.locator('#tab-explain').click();
  await page.locator('#input').fill('What happened when I clicked subscribe?');
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('.evidence-recording .badge--observed'), null, { timeout: 15000 });
  assert.match(await page.locator('.evidence-recording').last().innerText(), /based on a recording/);
  assert.match(await page.locator('.evidence-gate').last().innerText(), /checked: no problems found/);
  assert.match(await page.locator('.evidence-gate').last().innerText(), /plain-language style check: \d+%/);
  await page.locator('.evidence-recording .linkish').last().click();
  assert.equal(await page.locator('#view-traces').isVisible(), true, 'Open the trace switches to the Traces view');
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-tree .sp').length > 3);
  assert.equal(await page.locator('#trace-list .tr[aria-selected=true]').count(), 1, 'and selects the trace the answer used');

  // 11. Status shows what is really running.
  await page.locator('#tab-status').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.st-row').length >= 6);
  const status = await page.locator('#status-body').innerText();
  assert.match(status, /Server\s+reachable/);
  assert.match(status, /Access\s+unlocked \(open\)/);
  assert.match(status, /Fast indexer/);
  assert.match(status, /Recorded traces\s+\d+ traces, \d+ spans/);
  assert.match(status, /Instrumentation\s+\d+ server functions in \d+ files/);

  // 12. Clear really clears.
  await page.locator('#tab-traces').click();
  await page.locator('#trace-clear').click();
  await page.locator('#trace-clear').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#trace-list .tr').length === 0);
  assert.equal(await page.locator('#trace-empty').isVisible(), true);

  // 13. The Explain view still works next to it (and still has the saved prompts).
  await page.locator('#tab-explain').click();
  assert.equal(await page.locator('#prompt-toggle').isVisible(), true);
  await page.locator('#input').fill('how does subscribe work?');
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => /What it does/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent));

  assert.deepEqual(errors, []);
  console.log('e2e workspace: all 13 scenarios passed');
} finally {
  await browser.close();
  child.kill();
}
