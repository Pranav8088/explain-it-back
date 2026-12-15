// The whole product in real Chromium: demo shop + server + index + widget. The AI is a fake that records prompts.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const calls = [];
const REPLY = '**What it does**\n1. Calls `handleSubscribe`\n2. Saves it\n<img src=x onerror="window.__xss=1">';
const askFn = async ({ system, messages }) => { calls.push({ system, messages }); return REPLY; };
const { server, url } = await startDemo({ port: 0, askFn, devToken: 'team-secret' });
const browser = await chromium.launch();

const W = (page) => ({ log: () => page.locator('#log .msg').allInnerTexts() });
/** Waits until `n` AI answers (the fake REPLY) are shown in the chat. */
const answers = (page, n) => page.waitForFunction((n) => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg.bot')].filter((m) => m.textContent.includes('What it does')).length >= n, n);
/** Waits until the fake AI has been called `n` times in total. */
async function untilCalls(n, ms = 5000) {
  for (const end = Date.now() + ms; calls.length < n; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`expected ${n} AI calls, got ${calls.length}`);
}

try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('#fab').click();

  // 1. Locked until the developer enters the team token: no code tools, no model call, and the panel says why.
  assert.equal(await page.locator('#lenses').isVisible(), false, 'no code tools without developer access');
  assert.match(await page.locator('#readiness').innerText(), /Locked/);
  assert.equal(await page.locator('#modes').count(), 0, 'there is no User/Dev switch');
  await page.locator('#input').fill('how do I subscribe?');
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => /developer token/.test(document.querySelector('explain-widget').shadowRoot.querySelector('#log .msg:last-child')?.textContent || ''));
  assert.equal(calls.length, 0, 'a locked widget never calls the model');

  // 2. Entering the team token unlocks the code tools; answers render as safe markdown.
  await page.locator('#gear').click();
  assert.equal(await page.locator('#key').isVisible(), false, 'no API key field when a server holds the key');
  await page.locator('#devtoken').fill('team-secret');
  await page.locator('#save').click();
  await page.locator('#lenses').waitFor({ state: 'visible' });
  await page.locator('#input').fill('how do I subscribe?');
  await page.locator('#input').press('Enter');
  await answers(page, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /senior engineer/, 'every question gets the developer prompt');
  assert.doesNotMatch(calls[0].system, /Never reveal source code/, 'the end-user prompt no longer exists');
  assert.equal(await page.locator('#log .msg.bot strong').last().innerText(), 'What it does');
  assert.equal(await page.locator('#log .msg.bot ol li').count() >= 2, true, 'numbered list rendered');
  assert.equal(await page.locator('#log img').count(), 0, 'HTML in answers is shown as text');
  assert.equal(await page.evaluate(() => window.__xss), undefined);

  // 3. Pick the Subscribe button: enters lens selection without auto-explaining; Explain lens sends the chain.
  const before = calls.length;
  await page.locator('#pick').click();
  await page.locator('#sub').click();
  assert.equal(calls.length, before, 'picking waits for explicit lens selection');
  assert.match(await page.locator('#target').innerText(), /Subscribe/);
  await page.locator('#lenses button[data-lens="explain"]').click();
  await page.locator('#send').click(); // question lenses only fill the message box; sending is explicit
  await answers(page, 2);
  assert.equal(calls.length, before + 1);
  const dev = calls.at(-1).system;
  for (const s of ['handleSubscribe', 'subscribeRoute', 'createSubscription', 'insertSubscription', 'charging some people twice']) assert.ok(dev.includes(s), `dev prompt is missing ${s}`);
  assert.match(dev, /Simple explanation[\s\S]*How it works[\s\S]*Technical details[\s\S]*Why it is built this way/, 'the default answer is one layered explanation');
  assert.equal(await page.locator('#status').innerText(), '', 'picking did not click the real button');
  assert.match(await page.locator('#target').innerText(), /Subscribe/);
  const sources = await page.locator('#log .msg.bot .sources').last().innerText();
  assert.match(sources, /server\/services\/billing\.js:9\s+createSubscription/);

  // 4. Lenses reuse the picked element.
  await page.locator('#lenses button[data-lens="why"]').click();
  await page.locator('#send').click(); // question lenses only fill the message box; sending is explicit
  await answers(page, 3);
  assert.match(calls.at(-1).system, /Recorded reasons/);
  assert.match(calls.at(-1).system, /createSubscription/);
  assert.match(calls.at(-1).messages.at(-1).content, /Why is this <button> "Subscribe" built this way\?/);

  const beforeOverview = calls.length;
  await page.locator('#lenses button[data-lens="overview"]').click();
  await untilCalls(beforeOverview + 1);
  assert.match(calls.at(-1).system, /architecture overview/);
  assert.match(calls.at(-1).system, /POST \/api\/subscribe/);

  // 4b. Find bugs on the picked element.
  const beforeBugs = calls.length;
  await page.locator('#lenses button[data-lens="bugs"]').click();
  await page.locator('#send').click(); // question lenses only fill the message box; sending is explicit
  await untilCalls(beforeBugs + 1);
  assert.match(calls.at(-1).system, /Hunt for REAL bugs/);
  assert.match(calls.at(-1).messages.at(-1).content, /Find bugs in this <button> "Subscribe"/);

  // 5. Access and history survive navigation.
  await page.goto(url + 'about.html');
  await page.waitForSelector('#log .msg');
  await page.locator('#lenses').waitFor({ state: 'visible' });
  assert.ok((await W(page).log()).some((m) => m.includes('Sources:')), 'sources restored');

  // 6. A wrong token is refused by the server, and the error is shown.
  // The token is kept for this tab only (sessionStorage), never in localStorage.
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('team-secret')), false, 'dev token not in localStorage');
  await page.evaluate(() => { const s = JSON.parse(sessionStorage.getItem('explain-it-back:secrets')); s.devToken = 'nope'; sessionStorage.setItem('explain-it-back:secrets', JSON.stringify(s)); });
  await page.reload();
  await page.waitForSelector('#log .msg');
  assert.ok((await W(page).log()).some((m) => m.includes('Sources:')), 'history survives a second page load too');
  await page.locator('#lenses').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#readiness').innerText(), /Locked/, 'the server refused the token, so the widget is locked');
  const beforeWrong = calls.length;
  await page.locator('#input').fill('how does the cart work?');
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => /developer token/.test(document.querySelector('explain-widget').shadowRoot.querySelector('#log .msg:last-child')?.textContent || ''));
  assert.equal(calls.length, beforeWrong, 'no model call with a refused token');

  // 7. A token stored in plain localStorage by an older version is moved out on load.
  {
    const p2 = await ctx.newPage();
    await p2.goto(url);
    await p2.evaluate(() => { localStorage.setItem('explain-it-back:settings', JSON.stringify({ provider: 'anthropic', devToken: 'team-secret' })); sessionStorage.clear(); });
    await p2.reload();
    await p2.waitForSelector('#log .msg', { state: 'attached' });
    assert.equal(await p2.evaluate(() => localStorage.getItem('explain-it-back:settings').includes('team-secret')), false, 'legacy token removed from localStorage');
    assert.equal(await p2.evaluate(() => JSON.parse(sessionStorage.getItem('explain-it-back:secrets')).devToken), 'team-secret', 'and kept for this tab');
    // 8. Overlapping sends run one at a time, in order: history cannot interleave.
    await p2.locator('#fab').click();
    const before = calls.length;
    for (const q of ['first question', 'second question', 'third question']) { await p2.locator('#input').fill(q); await p2.locator('#input').press('Enter'); }
    await untilCalls(before + 3, 15000);
    const lasts = calls.slice(before).map((c) => c.messages.at(-1).content);
    assert.deepEqual(lasts, ['first question', 'second question', 'third question']);
    const users = calls.slice(before).map((c) => c.messages.filter((m) => m.role === 'user').map((m) => m.content));
    assert.ok(users[1].indexOf('first question') < users[1].indexOf('second question'), 'each request sees the earlier turns in order');
    assert.equal(calls[before + 1].messages.filter((m) => m.role === 'assistant').length >= 1, true, 'the second request already includes the first answer');
    await p2.close();
  }

  assert.deepEqual(errors, []);
  console.log('e2e developer access: all 8 scenarios passed');
} finally {
  await browser.close();
  server.close();
}
