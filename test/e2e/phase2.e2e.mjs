// Phase 2 E2E regressions in real Chromium against the demo shop:
//   1. No AI configured: readiness banner, offline features (Map screen, Record click, navigation) keep working,
//      quiz and ask explain the missing provider cleanly without failing mid-quiz.
//   2. Element picker: repeated #pick clicks never attach duplicate listeners, Escape cancels picking without
//      closing the panel, settings Escape closes settings only, panel Escape returns focus to launcher.
//   3. Intentional lens selection: picking an element does NOT auto-fire an AI request; repeated
//      selection updates cleanly; detached/re-rendered elements preserve context; Clear button resets target.
//   4. Request cancellation & stale-response protection: closing the panel or switching modes mid-request
//      aborts the in-flight request and prevents stale responses from mutating the log or history.
//   5. Security: browser bundles and /config never contain server secrets.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startDemo } from '../../demo/shop/run.mjs';
import { serve as serveStaticDemo } from './serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const shadow = (page, sel) => page.locator(`explain-widget >> ${sel}`);
const logText = (page) => page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText);

// ---------- Scenario 1: Offline demo without AI provider ----------
{
  const { server, url, engine } = await startDemo({ port: 0, llm: null });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const askRequests = [];
    page.on('request', (r) => { if (r.url().includes('/explain/ask')) askRequests.push(r.url()); });

    await page.goto(url);
    await shadow(page, '#fab').click();
    await shadow(page, '#readiness').waitFor({ state: 'visible' });
    assert.match(await shadow(page, '#readiness').innerText(), /No AI configured/);

    // Asking a question or starting a quiz when AI is unconfigured explains clearly without firing doomed /ask calls.
    await shadow(page, '#input').fill('how does checkout work?');
    await shadow(page, '#send').click();
    await page.waitForFunction(() => /No AI provider is configured/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText));
    assert.equal(askRequests.length, 0, 'client does not send doomed /ask request when config says ai: false');

    await shadow(page, '#quiz').click();
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg.bot').length >= 3);
    assert.match(await logText(page), /No AI provider is configured/);
    assert.equal(await shadow(page, '#panel').evaluate((el) => el.classList.contains('quiz-on')), false, 'quiz does not stay active when AI is unavailable');

    // Offline features: navigation & Screen map & Record a click work with no AI.
    if (engine) {
      await shadow(page, '#lenses').waitFor({ state: 'visible' });
      await shadow(page, '#lenses button[data-lens="screen"]').click();
      await page.waitForFunction(() => /Screen map/.test(document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText));
      assert.match(await logText(page), /Subscribe → handleSubscribe/);
    }
    await shadow(page, '#input').fill('go to about us');
    await shadow(page, '#send').click();
    await page.waitForURL('**/about.html');
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    server.close();
  }
}

// ---------- Scenarios 2-5: State machine, picker, detached DOM, cancellation, security ----------
{
  const calls = [];
  let delayMs = 0;
  let abortedCount = 0;
  const { server, url } = await startDemo({
    port: 0,
    askFn: async ({ system, messages, signal }) => {
      calls.push({ system, messages });
      if (delayMs > 0) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, delayMs);
          signal?.addEventListener('abort', () => { clearTimeout(t); abortedCount++; reject(Object.assign(new Error('aborted'), { code: 'cancelled' })); }, { once: true });
        });
      }
      return `Answer #${calls.length} for: ${messages.at(-1).content}`;
    },
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);

    // Security check: no secret keys in widget JS or /config.
    const widgetJs = await page.evaluate(async () => await (await fetch('/explain/widget/explain-widget.js')).text());
    assert.doesNotMatch(widgetJs, /sk-ant-|sk-proj-|ANTHROPIC_API_KEY\s*=/);
    const cfg = await page.evaluate(async () => await (await fetch('/explain/config')).json());
    assert.equal(cfg.readiness.ai.configured, true);
    assert.equal(cfg.readiness.ai.connected, null, 'not marked connected before an actual call');
    assert.equal('apiKey' in cfg.readiness.ai, false);

    await shadow(page, '#fab').click();
    await shadow(page, '#lenses').waitFor({ state: 'visible' });

    // 2. Escape handling: settings -> keeps panel open; picker -> keeps panel open; panel -> closes & focuses #fab.
    await shadow(page, '#gear').click();
    assert.equal(await shadow(page, '#settings').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await shadow(page, '#settings').isVisible(), false);
    assert.equal(await shadow(page, '#panel').isVisible(), true, 'Escape from settings keeps panel open');

    // Repeated #pick clicks do not leak/duplicate listeners; Escape cancels cleanly.
    await shadow(page, '#pick').click();
    await shadow(page, '#pick').click(); // toggles picking off cleanly
    assert.equal(await shadow(page, '#panel').getAttribute('data-state'), 'DEVELOPER_READY');
    await shadow(page, '#pick').click();
    assert.equal(await shadow(page, '#panel').getAttribute('data-state'), 'ELEMENT_PICKING');
    await page.keyboard.press('Escape');
    assert.equal(await shadow(page, '#panel').getAttribute('data-state'), 'DEVELOPER_READY');
    assert.equal(await shadow(page, '#panel').isVisible(), true, 'Escape from picking keeps panel open');

    // 3. Repeated selection without auto-AI, explicit lens selection, and detached DOM element handling.
    await shadow(page, '#pick').click();
    await page.locator('#sub').click();
    assert.equal(calls.length, 0, 'selection waits for explicit lens choice');
    assert.equal(await shadow(page, '#panel').getAttribute('data-state'), 'LENS_SELECTION');
    assert.equal(await page.locator('#status').innerText(), '', 'real Subscribe button was not clicked');
    await shadow(page, '#lenses button[data-lens="what"]').click();
    await shadow(page, '#send').click(); // question lenses only fill the message box; sending is explicit
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText.includes('Answer #1'));
    assert.match(calls[0].messages.at(-1).content, /Subscribe/);

    // Select a different element, then Subscribe again.
    await shadow(page, '#pick').click();
    await page.locator('#add-to-cart').click();
    await shadow(page, '#lenses button[data-lens="how"]').click();
    await shadow(page, '#send').click(); // question lenses only fill the message box; sending is explicit
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText.includes('Answer #2'));
    assert.match(calls[1].messages.at(-1).content, /Add to cart/);

    await shadow(page, '#pick').click();
    await page.locator('#sub').click();
    await shadow(page, '#lenses button[data-lens="what"]').click();
    await shadow(page, '#send').click(); // question lenses only fill the message box; sending is explicit
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText.includes('Answer #3'));
    assert.match(calls[2].messages.at(-1).content, /Subscribe/);

    // Detach #sub (simulating SPA re-render): widget preserves snapshot & marks (re-rendered) without crashing.
    await page.evaluate(() => document.getElementById('sub').remove());
    await shadow(page, '#lenses button[data-lens="design"]').click();
    await shadow(page, '#send').click(); // question lenses only fill the message box; sending is explicit
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').innerText.includes('Answer #4'));
    assert.match(await shadow(page, '#target').innerText(), /\(re-rendered\)/);
    assert.match(calls[3].system, /detached\/re-rendered/);

    // Clear selection resets back to DEVELOPER_READY.
    await shadow(page, '#target-clear').click();
    assert.equal(await shadow(page, '#target').isVisible(), false);
    assert.equal(await shadow(page, '#panel').getAttribute('data-state'), 'DEVELOPER_READY');

    // 4. Closing panel mid-request cancels the in-flight request and prevents stale output.
    delayMs = 800;
    const beforeAbort = calls.length;
    await shadow(page, '#input').fill('slow question to cancel');
    await shadow(page, '#send').click();
    await page.waitForTimeout(80);
    await shadow(page, '#close').click();
    await page.waitForTimeout(900);
    assert.equal(abortedCount >= 1, true, 'server observed aborted in-flight request');
    assert.equal((await logText(page)).includes(`Answer #${beforeAbort + 1}`), false, 'stale response never appended after cancel');

    // Escape closes panel and returns focus to #fab.
    await shadow(page, '#fab').click();
    await shadow(page, '#input').focus();
    await page.keyboard.press('Escape');
    assert.equal(await shadow(page, '#panel').isVisible(), false);
    assert.equal(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.activeElement?.id), 'fab');

    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    server.close();
  }
}

// ---------- Scenario 6: Direct browser mode with Google Gemini native adapter ----------
{
  const staticSrv = await serveStaticDemo(0);
  const base = `http://127.0.0.1:${staticSrv.address().port}/demo/`;
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const seen = [];
    await page.route('https://generativelanguage.googleapis.com/**', async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      seen.push({ url: req.url(), headers: req.headers(), body: JSON.parse(req.postData()) });
      return route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini explains the page.' }] }, finishReason: 'STOP' }] }),
      });
    });
    await page.goto(base + 'index.html');
    await shadow(page, '#fab').click();
    await shadow(page, '#gear').click();
    await shadow(page, '#provider').selectOption('gemini');
    await shadow(page, '#key').fill('AIzaBrowserGeminiSecret1234567890');
    await shadow(page, '#model').fill('gemini-2.5-flash');
    await shadow(page, '#save').click();
    await shadow(page, '#input').fill('What does this page do?');
    await shadow(page, '#send').click();
    await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.getElementById('log').textContent.includes('Gemini explains the page.'));
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/v1beta\/models\/gemini-2\.5-flash:generateContent$/);
    assert.equal(seen[0].headers['x-goog-api-key'], 'AIzaBrowserGeminiSecret1234567890');
    assert.ok(seen[0].body.systemInstruction?.parts?.[0]?.text);
    assert.equal(await page.evaluate(() => (localStorage.getItem('explain-it-back:settings') || '').includes('AIzaBrowserGeminiSecret')), false);
    await ctx.close();
  } finally {
    staticSrv.close();
  }
}

await browser.close();
console.log('e2e phase2: all scenarios passed');
