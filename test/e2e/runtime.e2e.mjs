// Runtime Screen Intelligence in real Chromium on the demo shop: "Record a click" and "Map this screen".
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const systems = [];
const { server, url, engine } = await startDemo({ port: 0, askFn: async ({ system }) => { systems.push(system); return '**How it works**\n1. Adds the item.'; } });
if (!engine) { console.log('e2e runtime: skipped (needs Node >= 22.5)'); server.close(); process.exit(0); }
const browser = await chromium.launch();
const W = (page, sel) => page.locator(`explain-widget >> ${sel}`);
const logText = (page) => page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText);
const waitLog = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText), re.source);
const fetchIsNative = (page) => page.evaluate(() => /\[native code\]/.test(Function.prototype.toString.call(window.fetch)) && /\[native code\]/.test(Function.prototype.toString.call(XMLHttpRequest.prototype.send)));

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const sent = [];
  page.on('request', (r) => { if (r.url().includes('/explain/')) sent.push({ url: r.url(), body: r.postData() || '' }); });
  await page.goto(url);
  await W(page, '#fab').click();
  await W(page, '#lenses').waitFor({ state: 'visible' });
  assert.equal(await fetchIsNative(page), true, 'nothing is patched before recording');

  // 1. Record a click: the click really happens, its request is matched to the route, fetch is restored after.
  await W(page, '#lenses button[data-lens="record"]').click();
  await page.locator('#add-to-cart').click();
  await waitLog(page, /Recorded a click on "Add to cart"/);
  const log = await logText(page);
  assert.match(log, /POST \/api\/cart\/kb-1 → 200/);
  assert.match(log, /matches route POST \/api\/cart\/:sku/);
  assert.equal(await page.locator('#cart-count').innerText(), '1', 'the app behaved exactly as without the recorder');
  assert.equal(await fetchIsNative(page), true, 'fetch and XHR restored after recording');
  assert.ok(!sent.some((r) => r.url.includes('/explain/observe') && /\?/.test(JSON.parse(r.body).requests?.[0]?.path || '')), 'no query strings are sent');

  // 2. Escape cancels a recording and restores fetch.
  await W(page, '#lenses button[data-lens="record"]').click();
  await page.keyboard.press('Escape');
  await waitLog(page, /Recording cancelled/);
  assert.equal(await fetchIsNative(page), true);

  // 3. The recording is used as corroborating evidence in the next answer.
  await W(page, '#lenses button[data-lens="flow"]').click();
  await W(page, '#send').click(); // question lenses only fill the message box; sending is explicit
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('.evidence-runtime'));
  assert.match(await W(page, '.evidence-runtime').last().innerText(), /Recorded clicks \(1\) called POST \/api\/cart\/:sku/);
  assert.match(systems.at(-1), /runtime-observed/, 'the model is told the link was corroborated at runtime');

  // 4. Map this screen: every element checked against the code; typed values never leave the page.
  await page.locator('#email').fill('jane.secret@example.com');
  await W(page, '#lenses button[data-lens="screen"]').click();
  await waitLog(page, /Screen map/);
  const map = await logText(page);
  assert.match(map, /Connected to code/);
  assert.match(map, /Subscribe → handleSubscribe/);
  assert.match(map, /Add to cart → handleAddToCart/);
  assert.doesNotMatch(map, /\b(dead|unused)\b/i);
  const screenReq = sent.find((r) => r.url.includes('/explain/screen'));
  assert.ok(screenReq, 'screen request sent');
  assert.doesNotMatch(screenReq.body, /jane\.secret/, 'what the user typed is never sent');

  assert.deepEqual(errors, []);
  console.log('e2e runtime: all 4 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
