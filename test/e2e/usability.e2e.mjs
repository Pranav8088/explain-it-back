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
  assert.equal(await page.locator('#input').inputValue(), 'How does this page work, end to end?');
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
  await waitText(page, /Stopped\. Your question is back/);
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

  // 5. Stop puts the question back in the message box, ready to edit.
  delay = 8000;
  await page.locator('#input').fill('stop and edit me');
  await page.locator('#input').press('Enter');
  await page.locator('#stop').waitFor({ state: 'visible' });
  await page.locator('#stop').click();
  assert.equal(await page.locator('#input').inputValue(), 'stop and edit me');
  await page.locator('#input').fill('');
  delay = 300;

  // 6. Prompt library: see, edit, delete, add; persisted, and the empty chat shows the user's prompts.
  await page.locator('#prompt-toggle').click();
  assert.equal(await page.locator('#prompts').isVisible(), true);
  assert.equal(await page.locator('#prompt-list .prompt-use').count(), 3, 'defaults listed');
  await page.locator('#prompt-list .prompt').first().hover();
  await page.locator('#prompt-list .prompt').first().getByRole('button', { name: 'Edit prompt' }).click();
  await page.locator('#prompt-list textarea').fill('What does this page let me do');
  await page.locator('#prompt-list textarea').press('Enter');
  assert.equal(await page.locator('#prompt-list .prompt-use').first().innerText(), 'What does this page let me do');
  await page.locator('#prompt-list .prompt').nth(1).hover();
  await page.locator('#prompt-list .prompt').nth(1).getByRole('button', { name: 'Delete prompt' }).click();
  assert.equal(await page.locator('#prompt-list .prompt-use').count(), 2, 'deleted');
  await page.locator('#prompt-add').click();
  await page.locator('#prompt-list textarea').fill('Which fields are required');
  await page.getByRole('button', { name: 'Save prompt' }).click();
  assert.deepEqual(await page.locator('#prompt-list .prompt-use').allInnerTexts(), ['What does this page let me do', 'Where is the data for this page stored?', 'Which fields are required']);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('explain-it-back:prompts')).dev.length), 3, 'persisted');
  await page.locator('#prompt-list .prompt-use').last().click();
  assert.equal(await page.locator('#input').inputValue(), 'Which fields are required', 'using a prompt fills the box');
  assert.equal(await page.locator('#prompts').isVisible(), false, 'and closes the library');
  const sentBefore = asked.length;
  await page.waitForTimeout(200);
  assert.equal(asked.length, sentBefore, 'nothing sent');
  await page.locator('#input').fill('');
  await page.locator('#new-chat').click();
  assert.deepEqual(await page.locator('.starters .chip').allInnerTexts(), ['What does this page let me do', 'Where is the data for this page stored?', 'Which fields are required'], 'starters follow the library');
  await page.locator('#prompt-toggle').click();
  await page.locator('#prompt-reset').click();
  assert.equal(await page.locator('#prompt-list .prompt-use').count(), 3);
  assert.match(await page.locator('.starters .chip').first().innerText(), /How does this page work/, 'reset restores defaults');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#prompts').isVisible(), false, 'Esc closes the library');

  // 7. Edit a sent question: it goes back to the box. Copy is offered on long answers.
  await page.locator('#input').fill('a question to edit later');
  await page.locator('#input').press('Enter');
  await waitText(page, /answer to: a question to edit later/);
  const userMsg = page.locator('#log .msg.user').last();
  await userMsg.hover();
  await userMsg.getByRole('button', { name: 'Edit and ask again' }).click();
  assert.equal(await page.locator('#input').inputValue(), 'a question to edit later');

  assert.deepEqual(errors, []);
  console.log('e2e usability: all 7 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
