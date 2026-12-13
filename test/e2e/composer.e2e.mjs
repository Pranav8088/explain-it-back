// The message composer in real Chromium: question lenses write an editable question instead of sending,
// the user's edits are what gets sent (with the lens), and tools still act immediately.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const calls = [];
const { server, url } = await startDemo({ port: 0, askFn: async ({ system, messages }) => { calls.push({ system, messages }); return `**Answer ${calls.length}**`; } });
const browser = await chromium.launch();
const root = (page, fn) => page.evaluate(fn);
const input = (page) => root(page, () => document.querySelector('explain-widget').shadowRoot.getElementById('input').value);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#lenses').waitFor({ state: 'visible' });
  await page.locator('#pick').click();
  await page.locator('#sub').click();

  // 1. A question lens fills the box, selected and editable, and sends nothing.
  await page.locator('#lenses button[data-lens="how"]').click();
  assert.equal(await input(page), 'How does this <button> "Subscribe" work, step by step?');
  assert.equal(calls.length, 0, 'choosing a lens does not send');
  assert.equal(await page.locator('#lenses button[data-lens="how"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#composer-lens').isVisible(), true);
  assert.match(await page.locator('#composer-lens').innerText(), /Lens: How/);
  assert.equal(await root(page, () => { const i = document.querySelector('explain-widget').shadowRoot.getElementById('input'); return [i.selectionStart, i.selectionEnd, i.value.length].join(','); }), `0,${(await input(page)).length},${(await input(page)).length}`, 'text is selected so typing replaces it');

  // 2. Shift+Enter adds a line; the user's own words are sent, with the lens.
  await page.locator('#input').press('End');
  await page.locator('#input').press('Shift+Enter');
  await page.keyboard.type('Focus on what happens when the email is invalid.');
  assert.equal(calls.length, 0, 'Shift+Enter does not send');
  assert.match(await input(page), /step by step\?\nFocus on what happens when the email is invalid\./);
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => /Answer 1/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText));
  assert.match(calls[0].messages.at(-1).content, /work, step by step\?\nFocus on what happens when the email is invalid\./);
  assert.match(calls[0].system, /Walk through the execution/, 'the How lens rules were applied');
  assert.equal(await input(page), '', 'box cleared after sending');
  assert.equal(await page.locator('#composer-lens').isVisible(), false, 'lens cleared after sending');
  assert.equal(await page.locator('#lenses button[data-lens="how"]').getAttribute('aria-pressed'), 'false');

  // 3. An untouched question follows a newly picked element; an edited one is never overwritten.
  await page.locator('#lenses button[data-lens="why"]').click();
  await page.locator('#pick').click();
  await page.locator('#add-to-cart').click();
  await page.waitForFunction(() => /Add to cart/.test(document.querySelector('explain-widget').shadowRoot.getElementById('input').value));
  assert.equal(await input(page), 'Why is this <button> "Add to cart" built this way?');
  await page.locator('#input').fill('Why does the cart use a POST here?');
  await page.locator('#pick').click();
  await page.locator('#sub').click();
  await page.waitForTimeout(100);
  assert.equal(await input(page), 'Why does the cart use a POST here?', 'user edits survive a new pick');

  // 4. Esc removes the lens but keeps the text; the same lens toggles off; plain questions still work.
  await page.locator('#input').press('Escape');
  assert.equal(await page.locator('#composer-lens').isVisible(), false);
  assert.equal(await input(page), 'Why does the cart use a POST here?');
  assert.equal(await page.locator('#panel').isVisible(), true, 'Esc in the box removed the lens, not the panel');
  await page.locator('#lenses button[data-lens="bugs"]').click();
  await page.locator('#lenses button[data-lens="bugs"]').click();
  assert.equal(await page.locator('#composer-lens').isVisible(), false, 'clicking the active lens again removes it');

  // 5. Tools still act right away.
  const before = calls.length;
  await page.locator('#lenses button[data-lens="overview"]').click();
  for (let t = Date.now(); calls.length === before && Date.now() - t < 5000;) await page.waitForTimeout(25);
  assert.equal(calls.length, before + 1, 'Architecture runs immediately');
  assert.match(calls.at(-1).system, /architecture overview/);

  // 6. Grouped toolbar is labelled for assistive technology.
  assert.deepEqual(await root(page, () => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#lenses [role="group"]')].map((g) => g.getAttribute('aria-label'))), ['Ask with a lens (editable before sending)', 'Tools']);

  // 7. Professional icons: every control is an SVG icon with an accessible name; no emoji anywhere in the UI.
  const controls = await root(page, () => {
    const r = document.querySelector('explain-widget').shadowRoot;
    return ['pick', 'quiz', 'mic', 'send', 'gear', 'close', 'composer-lens-clear', 'target-clear'].map((id) => { const b = r.getElementById(id); return { id, svg: !!b.querySelector('svg.icon'), label: b.getAttribute('aria-label') || '' }; });
  });
  for (const c of controls) { assert.ok(c.svg, `${c.id} has an SVG icon`); assert.ok(c.label, `${c.id} has an accessible name`); }
  const ui = await root(page, () => document.querySelector('explain-widget').shadowRoot.getElementById('panel').innerText);
  assert.doesNotMatch(ui, /[🌀-🫿☀-➿⏩-⏺]/u, 'no emoji in the widget');
  assert.equal(await root(page, () => document.querySelector('explain-widget').shadowRoot.querySelectorAll('#lenses button[data-lens="record"] svg.icon').length), 1, 'tools carry their icon');

  // 8. A question about another element than the selected one answers about what it names.
  await page.locator('#pick').click();
  await page.locator('#add-to-cart').click();
  const n = calls.length;
  await page.locator('#input').fill('Hey how subscribe button works?');
  await page.locator('#input').press('Enter');
  for (let t = Date.now(); calls.length === n && Date.now() - t < 5000;) await page.waitForTimeout(25);
  assert.match(calls.at(-1).system, /handleSubscribe/);
  assert.match(calls.at(-1).system, /names "Subscribe", not the selected element "Add to cart"/);

  assert.deepEqual(errors, []);
  console.log('e2e composer: all 8 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
