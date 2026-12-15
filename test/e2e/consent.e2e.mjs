// AI consent in real Chromium: the developer sees what would be sent, decides, and the provider is only contacted after yes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const calls = [];
const askFn = async ({ system, messages }) => { calls.push({ system, messages }); return '**What it does**\n1. A recorded answer.'; };
const llm = { provider: 'openai', apiKey: 'sk-server-only-0000000000000000', model: 'gpt-test', providerName: 'OpenAI' };
const { server, url } = await startDemo({ port: 0, askFn, llm, knowledge: false });
const browser = await chromium.launch();
const log = (page) => page.locator('#log').innerText();
const send = async (page, q) => { await page.locator('#input').fill(q); await page.locator('#input').press('Enter'); };

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const askRequests = [];
  page.on('request', (r) => { if (/\/explain\/(ask|overview)$/.test(r.url())) askRequests.push(r.url()); });
  await page.goto(url);
  await page.locator('#fab').click();
  await page.locator('#lenses').waitFor({ state: 'visible' });

  // 1. Opening the project is not consent: the Status view says so.
  await page.locator('#tab-status').click();
  await page.waitForFunction(() => /AI data sharing/.test(document.querySelector('explain-widget').shadowRoot.getElementById('status-body').textContent));
  assert.match(await page.locator('#status-body').innerText(), /not allowed: nothing is sent to OpenAI \(api\.openai\.com\) until you approve a question/);
  await page.locator('#tab-explain').click();
  assert.equal(calls.length, 0);

  // 2. Asking shows what would be sent, with secrets already replaced, and nothing is sent yet.
  await send(page, 'why does login fail with password=hunter2hunter2 and Authorization: Bearer abcDEF12345?');
  await page.locator('.consent .consent-actions').waitFor();
  const card = await page.locator('.consent').innerText();
  assert.match(card, /Send to OpenAI\?/);
  assert.match(card, /api\.openai\.com · gpt-test/);
  assert.match(card, /will be sent to OpenAI at api\.openai\.com/);
  assert.match(card, /never includes: your API keys/i);
  assert.match(card, /\d+ source code blocks?/);
  assert.match(card, /[2-9] secret-like strings replaced with \[REDACTED\]/);
  await page.locator('.consent-inspect summary').click();
  const wire = await page.locator('.consent pre').innerText();
  assert.match(wire, /\[REDACTED\]/);
  assert.doesNotMatch(wire, /hunter2|abcDEF12345/, 'the inspected text is the redacted text that would be sent');
  assert.equal(calls.length, 0, 'the provider has not been contacted');
  assert.equal(askRequests.length, 0, 'the browser has not even asked the server to answer');

  // 3. Escape cancels: nothing sent, the panel stays open.
  await page.keyboard.press('Escape');
  await page.locator('.consent').waitFor({ state: 'detached' });
  assert.match(await log(page), /Not sent\. Nothing left your machine\./);
  assert.equal(await page.locator('#panel').isVisible(), true);
  assert.equal(calls.length, 0);
  assert.equal(askRequests.length, 0);

  // 4. Cancel button, same result.
  await send(page, 'how does subscribe work?');
  await page.locator('.consent .consent-actions').waitFor();
  await page.getByRole('button', { name: 'Cancel, send nothing' }).click();
  await page.locator('.consent').waitFor({ state: 'detached' });
  assert.equal(calls.length, 0);

  // 5. "This question only": answered once, and the next question asks again.
  await send(page, 'how does subscribe work?');
  await page.locator('.consent .consent-actions').waitFor();
  assert.equal(await page.locator('input[name="consent-scope"]:checked').getAttribute('value'), 'once', 'the narrowest scope is the default');
  await page.getByRole('button', { name: 'Send to OpenAI' }).click();
  await page.waitForFunction(() => /A recorded answer/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent));
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0]), /hunter2|abcDEF12345/);
  await send(page, 'and the cart?');
  await page.locator('.consent .consent-actions').waitFor();
  assert.equal(calls.length, 1, 'approval for one question did not carry over');

  // 6. "Until the server stops": no more cards; Status shows it and offers Revoke.
  await page.locator('input[name="consent-scope"][value="session"]').check();
  await page.getByRole('button', { name: 'Send to OpenAI' }).click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg.bot').length >= 4);
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('send') && !document.querySelector('explain-widget').shadowRoot.getElementById('stop').offsetParent);
  assert.equal(calls.length, 2);
  await send(page, 'one more question');
  await page.waitForFunction(() => true);
  await page.waitForTimeout(800);
  assert.equal(await page.locator('.consent').count(), 0, 'no card while consent holds');
  assert.equal(calls.length, 3);
  await page.locator('#tab-status').click();
  await page.waitForFunction(() => /allowed \(session/.test(document.querySelector('explain-widget').shadowRoot.getElementById('status-body').textContent));
  assert.match(await page.locator('#status-body').innerText(), /go to OpenAI \(api\.openai\.com\)/);

  // 7. Revoke: effective immediately.
  await page.locator('#status-body .linkish', { hasText: 'Revoke' }).click();
  await page.waitForFunction(() => /not allowed/.test(document.querySelector('explain-widget').shadowRoot.getElementById('status-body').textContent));
  await page.locator('#tab-explain').click();
  await send(page, 'after revoking');
  await page.locator('.consent .consent-actions').waitFor();
  assert.equal(calls.length, 3, 'nothing was sent after revocation');
  await page.getByRole('button', { name: 'Cancel, send nothing' }).click();
  assert.equal(calls.length, 3);

  assert.deepEqual(errors, []);
  console.log('e2e consent: all 7 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
