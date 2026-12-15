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
    assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('sk-test-123')), false, 'the key is never written to localStorage or sessionStorage');
    assert.equal(await page.evaluate(() => { const w = document.createElement('explain-widget'); document.body.append(w); return w.shadowRoot.querySelector('#key').closest('label').hidden; }), true, 'without unsafe-direct-browser there is no API key field');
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
  // 6. "Explain it back" quiz: questions about the page, graded answers, survives navigation, ends itself.
  {
    const { page, errors, ctx } = await fresh();
    const bodies = [];
    await page.route('https://api.anthropic.com/**', async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      bodies.push(JSON.parse(req.postData()));
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ content: [{ type: 'text', text: `model reply ${bodies.length}` }] }) });
    });
    const lastBot = (n) => page.waitForFunction((n) => document.querySelector('explain-widget').shadowRoot.querySelector('#log').textContent.includes(`model reply ${n}`), n);
    const answer = async (text) => { await page.locator('#input').fill(text); await page.locator('#input').press('Enter'); };
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#gear').click();
    await page.locator('#key').fill('sk-test-123');
    await page.locator('#save').click();
    await page.locator('#quiz').click();
    await lastBot(1);
    assert.match(bodies[0].system, /Pro plan costs 10 dollars/);
    assert.match(bodies[0].system, /ONE question per turn/);
    assert.match(bodies[0].messages[0].content, /Ask question 1 of 3/);
    assert.match(await page.locator('#input').getAttribute('placeholder'), /hint/);
    await answer('go to about us'); // during a quiz this is an answer, not navigation
    await lastBot(2);
    assert.ok(page.url().endsWith('index.html'), 'quiz answer did not navigate');
    assert.match(bodies[1].messages.at(-1).content, /question 1:\n<answer>\ngo to about us/);
    await page.goto(base + 'about.html'); // quiz state survives a page change
    await page.waitForSelector('#log .msg');
    // The key lives in memory only, so a new page needs it again (nothing was stored for it to come back from).
    await page.locator('#fab').click().catch(() => {});
    await page.locator('#gear').click();
    await page.locator('#key').fill('sk-test-123');
    await page.locator('#save').click();
    await answer('hint');
    await lastBot(3);
    assert.match(bodies[2].messages.at(-1).content, /hint for question 2/);
    assert.equal(bodies[2].messages.length, 5, 'quiz history restored after navigation');
    await answer('it subscribes you');
    await lastBot(4);
    await answer('skip');
    await lastBot(5);
    assert.match(bodies[4].messages.at(-1).content, /last question[\s\S]*score out of 3/);
    assert.match((await log(page)).at(-1), /Quiz finished/);
    assert.match(await page.locator('#input').getAttribute('placeholder'), /go to pricing/);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // 7. Quiz without a key explains what is needed instead of failing.
  {
    const { page, ctx } = await fresh();
    await page.goto(base + 'index.html');
    await page.locator('#fab').click();
    await page.locator('#input').fill('quiz me');
    await page.locator('#send').click();
    assert.match((await log(page)).at(-1), /API key.*quiz/);
    await ctx.close();
  }
  console.log('e2e: all 7 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
