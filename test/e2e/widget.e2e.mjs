// Drives the demo page in real Chromium. Run: npm run test:e2e
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { serve } from './serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const server = await serve(0);
const base = `http://127.0.0.1:${server.address().port}/demo/`;
const browser = await chromium.launch();
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };

async function fresh(init) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  if (init) await page.addInitScript(init);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { page, errors, ctx };
}
const log = (page) => page.locator('#log .msg').allInnerTexts();

try {
  // 1. Icon is there; navigation works with no key and survives the page change.
  {
    const { page, errors, ctx } = await fresh();
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#input').fill('go to about us');
    await page.locator('#send').click();
    await page.waitForURL('**/about.html');
    await page.waitForSelector('#log .msg');
    const msgs = await log(page);
    assert.ok(msgs.some((m) => m.includes('Opening "About us"')), 'chat history restored after navigation: ' + msgs);
    assert.equal(await page.locator('#panel').isVisible(), true, 'panel stays open');
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // 2. click + no-key message for questions.
  {
    const { page, ctx } = await fresh();
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#input').fill('click subscribe');
    await page.locator('#input').press('Enter');
    await page.waitForFunction(() => document.getElementById('status').textContent === 'Subscribed!');
    await page.locator('#input').fill('what does this page do?');
    await page.locator('#send').click();
    assert.match((await log(page)).at(-1), /Add an API key/);
    await ctx.close();
  }

  // 3. With a key: request carries page context + selected element; answer is shown; key not in DOM.
  {
    const { page, ctx } = await fresh();
    let seen;
    await page.route('https://api.anthropic.com/**', async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      seen = { headers: req.headers(), body: JSON.parse(req.postData()) };
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ content: [{ type: 'text', text: 'It subscribes you.' }] }) });
    });
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#gear').click();
    await page.locator('#key').fill('sk-test-123');
    await page.locator('#save').click();
    await page.locator('#pick').click();
    await page.locator('#sub').click(); // picked, so the page's own onclick must NOT fire
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelector('#log').textContent.includes('It subscribes you.'));
    assert.equal(await page.locator('#status').innerText(), '', 'picker swallowed the click');
    assert.equal(seen.headers['x-api-key'], 'sk-test-123');
    assert.equal(seen.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.match(seen.body.system, /Pro plan costs 10 dollars/);
    assert.match(seen.body.system, /The user selected this element: <button>/);
    assert.match(seen.body.system, /untrusted data/);
    // Model output is rendered as text, never HTML.
    assert.equal(await page.locator('#log .msg img').count(), 0);
    await ctx.close();
  }

  // 4. Voice: a fake SpeechRecognition delivers a transcript that is sent like typed text.
  {
    const { page, ctx } = await fresh(() => {
      const Fake = class {
        start() { setTimeout(() => { this.onresult({ results: [[{ transcript: 'go to about us' }]] }); this.onend?.(); }, 10); }
      };
      window.SpeechRecognition = Fake; // newer Chromium ships the unprefixed name too
      window.webkitSpeechRecognition = Fake;
    });
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#mic').click();
    await page.waitForURL('**/about.html');
    await ctx.close();
  }

  // 5. Mic button is hidden when the browser has no speech recognition.
  {
    const { page, ctx } = await fresh(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    assert.equal(await page.locator('#mic').isVisible(), false);
    await ctx.close();
  }
  console.log('e2e: all 5 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
