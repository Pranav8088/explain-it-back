// Everyday use in real Chromium, against a slow model: messages show at once (and say when they wait), Stop
// cancels a slow answer, New chat starts over (and drops anything still queued), starter questions fill the box.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const asked = [];
let delay = 1500;
const askFn = async ({ messages, signal }) => {
  asked.push(messages.at(-1).content);
  await new Promise((ok, fail) => {
    const t = setTimeout(ok, delay);
    signal?.addEventListener('abort', () => { clearTimeout(t); fail(Object.assign(new Error('cancelled'), { name: 'AbortError' })); });
  });
  return `answer to: ${messages.at(-1).content}`;
};
const { server, url } = await startDemo({ port: 0, askFn });
const browser = await chromium.launch();
const msgs = (page) => page.evaluate(() => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('#log .msg')].map((m) => ({ who: m.dataset.who, queued: m.classList.contains('queued'), text: m.innerText })));
const waitText = (page, re, ms = 10000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText), re.source, { timeout: ms });

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('#fab').click();

  // 1. Starter questions fill the box (editable), they do not send.
  assert.ok(await page.locator('.starters .chip').count() >= 3);
  await page.locator('.starters .chip').first().click();
  assert.equal(await page.locator('#input').inputValue(), 'What is this page for?');
  assert.equal(asked.length, 0);

  // 2. A second message shows immediately, marked as waiting, while the first answer loads.
  await page.locator('#input').fill('first question');
  await page.locator('#input').press('Enter');
  await page.locator('#input').fill('second question');
  await page.locator('#input').press('Enter');
  await page.waitForTimeout(200);
  let m = await msgs(page);
  assert.deepEqual(m.filter((x) => x.who === 'user').map((x) => [x.text.replace(/ · waiting$/, ''), x.queued]), [['first question', false], ['second question', true]]);
  assert.equal(await page.locator('#stop').isVisible(), true, 'Stop shows while an answer is loading');
  await waitText(page, /answer to: second question/);
  assert.equal(await page.locator('#stop').isVisible(), false, 'and hides when done');
  m = await msgs(page);
  assert.ok(!m.some((x) => x.queued), 'nothing left marked waiting');

  // 3. Stop cancels a slow answer; the next question works normally.
  delay = 8000;
  await page.locator('#input').fill('a slow question');
  await page.locator('#input').press('Enter');
  await page.locator('#stop').waitFor({ state: 'visible' });
  await page.locator('#stop').click();
  await waitText(page, /Stopped\. Edit your question/);
  assert.doesNotMatch(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText), /answer to: a slow question/);
  delay = 300;
  await page.locator('#input').fill('after stopping');
  await page.locator('#input').press('Enter');
  await waitText(page, /answer to: after stopping/);

  // 4. New chat: clears the conversation, cancels what is loading and drops what is queued.
  delay = 3000;
  const before = asked.length;
  await page.locator('#input').fill('loading when reset');
  await page.locator('#input').press('Enter');
  await page.locator('#input').fill('queued when reset');
  await page.locator('#input').press('Enter');
  await page.locator('#new-chat').click();
  m = await msgs(page);
  assert.equal(m.filter((x) => x.who === 'user').length, 0, 'conversation cleared');
  assert.ok(await page.locator('.starters').isVisible(), 'welcome and starters shown again');
  await page.waitForTimeout(3500);
  assert.equal(asked.length, before + 1, 'the queued question was dropped, not sent after the reset');
  assert.doesNotMatch(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText), /answer to: loading when reset/, 'the cancelled answer never appears');
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('explain-it-back:chat')).msgs.filter((x) => x.who === 'user').length), 0, 'reset is persisted');
  assert.equal(await page.locator('#new-chat').getAttribute('aria-label'), 'New chat');

  assert.deepEqual(errors, []);
  console.log('e2e usability: all 4 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
