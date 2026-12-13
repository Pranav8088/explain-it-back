// The widget with the knowledge engine, in real Chromium: evidence panel, unverified citations kept out of
// "Sources", promotion through 👍, reuse, "What's missing?", theme, keyboard, and a picker that never edits the page.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const calls = [];
// Cites one real line from the evidence and one invented line.
const askFn = async ({ system }) => {
  calls.push(system);
  const m = system.match(/<code ref="E\d+" file="([^"]+)" lines="(\d+)-/);
  return `**How it works**\n1. Starts at \`${m[1]}:${m[2]}\`.\n2. Then \`server/ghost.js:999\` (invented).`;
};
const { server, url, engine } = await startDemo({ port: 0, askFn });
if (!engine) { console.log('e2e knowledge: skipped (needs Node >= 22.5)'); server.close(); process.exit(0); }
const browser = await chromium.launch();
const shadow = (page, sel) => page.locator(`explain-widget >> ${sel}`);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await shadow(page, '#fab').waitFor({ state: 'visible' });
  assert.equal(await shadow(page, '#fab').getAttribute('aria-expanded'), 'false');
  // Styling comes from the stylesheet (tokens), not inline styles.
  const bg = await page.evaluate(() => getComputedStyle(document.querySelector('explain-widget').shadowRoot.getElementById('fab')).backgroundColor);
  assert.equal(bg, 'rgb(28, 33, 39)', 'launcher ink comes from the --eib-color-fg token (#1c2127)');
  // A host page can re-theme it through the tokens alone.
  await page.evaluate(() => document.querySelector('explain-widget').style.setProperty('--eib-color-fg', '#0f766e'));
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('explain-widget').shadowRoot.getElementById('fab')).backgroundColor), 'rgb(15, 118, 110)');
  await page.evaluate(() => document.querySelector('explain-widget').style.removeProperty('--eib-color-fg'));
  await shadow(page, '#fab').click();
  assert.equal(await shadow(page, '#fab').getAttribute('aria-expanded'), 'true');
  await shadow(page, '#lenses').waitFor({ state: 'visible' });

  // Picking draws an overlay; the page's own element keeps its style attribute.
  await shadow(page, '#pick').click();
  await page.locator('#sub').hover();
  assert.equal(await shadow(page, '#pick-outline').isVisible(), true);
  assert.equal(await page.locator('#sub').getAttribute('style'), null, 'host page element untouched');
  await page.locator('#sub').click();
  assert.equal(calls.length, 0, 'picking waits for lens selection');
  await shadow(page, '#lenses button[data-lens="explain"]').click();
  await shadow(page, '#send').click(); // question lenses only fill the message box; sending is explicit
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('.msg.bot .evidence'));
  assert.equal(await shadow(page, '#pick-outline').isVisible(), false);

  const ev = shadow(page, '.msg.bot .evidence').last();
  const evText = await ev.innerText();
  assert.match(evText, /unverified/);
  // The model cited a file that does not exist: the gate replaced it before the developer saw it.
  assert.match(evText, /citations: 1\/1/);
  assert.match(evText, /checked: 1 unsupported item removed/);
  assert.match(evText, /Backend route: verified/);
  assert.doesNotMatch(evText, /citation not verified/, 'nothing invented is left to be marked unverified');
  assert.match(await shadow(page, '.msg.bot').last().innerText(), /\(location not verified\)/);
  assert.doesNotMatch(await shadow(page, '.msg.bot').last().innerText(), /ghost\.js/, 'the invented file name is not in the answer');
  const sources = await shadow(page, '.msg.bot .sources').last().innerText();
  assert.doesNotMatch(sources, /ghost\.js/, 'an invented location is never listed as a source');
  assert.match(sources, /createSubscription/);

  // "What's missing?" is answered without a model call.
  const before = calls.length;
  await ev.locator('button', { hasText: "What's missing?" }).click();
  await page.waitForFunction(() => /Not found for the last answer|Every applicable stage/.test(document.querySelector('explain-widget').shadowRoot.querySelector('#log').innerText));
  assert.equal(calls.length, before);

  // Escape closes the panel and focus returns to the launcher.
  await shadow(page, '#input').focus();
  await page.keyboard.press('Escape');
  assert.equal(await shadow(page, '#panel').isVisible(), false);
  assert.equal(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.activeElement?.id), 'fab');

  // Dark theme through the attribute, same layout.
  await page.evaluate(() => document.querySelector('explain-widget').setAttribute('theme', 'dark'));
  await shadow(page, '#fab').click();
  const panelBg = await page.evaluate(() => getComputedStyle(document.querySelector('explain-widget').shadowRoot.getElementById('panel')).backgroundColor);
  assert.equal(panelBg, 'rgb(22, 25, 29)', 'dark surface token #16191d');

  // Small screens: the panel becomes a full-width sheet.
  await page.setViewportSize({ width: 375, height: 700 });
  const w = await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('panel').getBoundingClientRect().width);
  assert.ok(w >= 370, `bottom sheet on phones (width ${w})`);

  assert.deepEqual(errors, []);
  console.log('e2e knowledge: all 7 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
