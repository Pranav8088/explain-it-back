// "How does login work?" as a real investigation, in real Chromium, on a real sample app (test/fixtures/login-app).
//   backend  : a real Node process started WITH execution recording (middleware, controller, service, repository spans)
//   frontend : the page's JavaScript is served instrumented; the widget records the click and its requests
//   model    : a local OpenAI-compatible server that streams its answer and RECORDS exactly what it was sent
// Everything else is real: the click, the fetch, the headers and bodies, the redaction, the trace store, the flow, the card.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const repo = join(import.meta.dirname, '../..');
const app = join(repo, 'test', 'fixtures', 'login-app');
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

// ---- the fake model: streams a layered answer built ONLY from the evidence it was sent, and records every prompt ----
const prompts = [];
const SECRETS = ['correct-horse', 'pk_demo_51Hq3Zr0aB7cD9eF2gH4iJ6k', 'wrong-password-123', 'demo@example.com'];
function answerFrom(system) {
  const flow = [...system.matchAll(/^(\d+)\. (.+?) — (OBSERVED|STATIC[^\[·]*|NOT OBSERVED)(?: \[(R\d+)\])?(?: · (\S+))?/gm)];
  const req = /<request n="1"(?: ref="(R\d+)")?>\n(\w+) (\S+) -> (\S+) in ([\d.]+) ms/.exec(system);
  const lines = flow.map((m) => `${m[1]}. ${m[2]} ${m[4] ? `[runtime] [${m[4]}]` : /OBSERVED$/.test(m[3]) ? '[inferred]' : `[code] ${m[5] || ''}`}.`);
  return [
    '**Simple explanation**',
    `When you press the button, the page sends the details you typed to the server and the server answers ${req ? `with status ${req[4]} [runtime] [${req[1]}]` : 'later'}.`,
    '',
    '**How it works**', ...lines, '',
    '**Technical details**',
    req ? `${req[2]} ${req[3]} returned ${req[4]} in ${req[5]} ms [runtime] [${req[1]}].` : 'No request was recorded.',
    '',
    '**Why it is built this way**',
    'The checks run in layers so a bad request is stopped early. [inferred]',
    'Ask: why this step? what if it fails?',
  ].join('\n');
}
const model = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    const system = body.messages.find((m) => m.role === 'system')?.content || '';
    prompts.push({ body, system, all: JSON.stringify(body.messages) });
    const text = answerFrom(system);
    if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const parts = text.match(/[\s\S]{1,40}/g);
    let i = 0;
    const tick = () => {
      if (i < parts.length) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] })}\n\n`); return setTimeout(tick, 5); }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    };
    tick();
  });
});
await new Promise((ok) => model.listen(0, '127.0.0.1', ok));

// ---- the backend, started with execution recording on ----
const port = await freePort();
const child = spawn(process.execPath, ['--import', pathToFileURL(join(repo, 'src', 'trace', 'register.js')).href, join(app, 'traced.mjs')], {
  env: { ...process.env, PORT: String(port), EXPLAIN_NO_DOTENV: '1', EXPLAIN_TRACE_LEVEL: 'detailed', EXPLAIN_TRACE_ROOT: app, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${port}/explain/trace/ingest`, EXPLAIN_PROVIDER: 'openai-compatible', EXPLAIN_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`, EXPLAIN_API_KEY: 'local-test-key', EXPLAIN_MODEL: 'fake-model', EXPLAIN_HOME: join(repo, '.tmp-e2e-home') },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const url = await new Promise((ok, fail) => { let out = ''; child.stdout.on('data', (d) => { out += d; const m = /LISTENING (\S+)/.exec(out); if (m) ok(m[1]); }); child.on('exit', (c) => fail(new Error(`backend exited ${c}`))); setTimeout(() => fail(new Error('backend did not start')), 20000); });

const browser = await chromium.launch();
const stop = async () => { await browser.close().catch(() => {}); child.kill(); model.close(); };
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('#fab').click();
  const W = (sel) => page.locator(sel);
  const nativeFetch = () => page.evaluate(() => /\[native code\]/.test(window.fetch.toString()));
  assert.equal(await nativeFetch(), true, 'nothing is patched before recording');

  const armedCount = () => page.evaluate(() => (document.querySelector('explain-widget').shadowRoot.querySelector('#log').innerText.match(/Click the element as a user would/g) || []).length);
  const armed = (n) => page.waitForFunction((n) => (document.querySelector('explain-widget').shadowRoot.querySelector('#log').innerText.match(/Click the element as a user would/g) || []).length > n, n);
  /** Records one click on the real page: arms the recorder, runs `act` (fills the form and clicks Log in), waits for the card. */
  async function investigate(email, password) {
    const before = await W('.inv-card').count();
    const armedBefore = await armedCount();
    await W('#lenses button[data-lens="record"]').click();
    await armed(armedBefore);
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.locator('#login-btn').click();
    await page.waitForFunction((n) => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.inv-card').length > n, before, { timeout: 30000 });
    assert.equal(await nativeFetch(), true, 'fetch is restored after recording');
    return W('.inv-card').last();
  }

  // ===== 1. successful login: the real flow, in order, each step labelled by how it is known =====
  const ok = await investigate('demo@example.com', 'correct-horse');
  const flowText = await ok.locator('.inv-flow').innerText();
  const labels = await ok.locator('.inv-step strong').allInnerTexts();
  const wanted = ['User clicks “Log in”', 'Frontend code runs: handleLogin', 'Request sent: POST /api/login', 'Backend receives it: POST /api/login', 'Middleware: rateLimit', 'Middleware: validateLogin', 'Controller / route handler: loginController', 'Service: authenticate', 'Database access: findUserByEmail', 'Response returns: 200', 'Frontend reacts:'];
  let at = -1;
  for (const w of wanted) { const i = labels.findIndex((l, k) => k > at && l.startsWith(w)); assert.ok(i > at, `step "${w}" is missing or out of order in: ${labels.join(' | ')}`); at = i; }
  assert.match(flowText, /Observed/);
  assert.equal(await page.locator('#message').innerText(), 'Welcome back, Demo User!', 'the app behaved exactly as without the recorder');
  // the AI has not been called: the card is evidence only
  assert.equal(prompts.length, 0, 'nothing was sent to the model before the developer asked');

  // ===== 2. the request, expandable, with real data and redaction =====
  const req = ok.locator('.inv-req').first();
  await req.locator('summary').click();
  const detail = await req.innerText();
  assert.match(detail, /POST/); assert.match(detail, /\/api\/login/); assert.match(detail, /200/);
  assert.match(await req.locator('.inv-ms').first().innerText(), /\d+(\.\d+)? ms/);
  const sections = await req.locator('.inv-sec').allInnerTexts();
  const sent = sections.find((t) => t.startsWith('What was sent'));
  const back = sections.find((t) => t.startsWith('What came back'));
  assert.match(sent, /content-type\s+application\/json/); assert.match(sent, /x-client-version\s+1\.0\.0/);
  assert.match(sent, /x-api-key\s+\[REDACTED\]/, 'an API key header is redacted by name');
  assert.match(sent, /"email": "\[REDACTED\]"/); assert.match(sent, /"password": "\[REDACTED\]"/);
  assert.match(back, /"token": "\[REDACTED\]"/); assert.match(back, /"name": "Demo User"/); assert.match(back, /"role": "member"/);
  assert.match(back, /x-session-id\s+\[REDACTED\]/, 'a session header is redacted by name');
  assert.match(back, /content-type\s+application\/json/);
  const where = await req.locator('.inv-sec').first().innerText();
  assert.match(where, /Frontend[\s\S]*Observed[\s\S]*submitLogin[\s\S]*public\/app\.js:\d+/);
  assert.match(where, /Backend[\s\S]*Observed[\s\S]*POST \/api\/login[\s\S]*handled by loginController[\s\S]*server\/routes\.js:\d+/);
  // the server work, in order, with its files
  const steps = await req.locator('.inv-steps li').allInnerTexts();
  const order = ['rateLimit', 'validateLogin', 'loginController', 'authenticate', 'findUserByEmail'];
  let pos = -1;
  for (const f of order) { const i = steps.findIndex((t, k) => k > pos && t.includes(f)); assert.ok(i > pos, `server step ${f} missing or out of order: ${steps.join(' | ')}`); pos = i; }
  assert.match(steps.join('\n'), /server\/db\/userRepository\.js:\d+/);
  // a location opens the code (from the index, no AI)
  await req.locator('.inv-loc', { hasText: 'server/controllers/authController.js' }).first().click();
  await req.locator('.inv-src').waitFor();
  assert.match(await req.locator('.inv-src').innerText(), /loginController/);

  // ===== 3. nothing secret anywhere: not in the page, not in the stored trace =====
  const dom = await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.innerHTML);
  const stored = await (await fetch(`${url}explain/trace/list`)).json();
  const traces = await Promise.all(stored.traces.map(async (t) => JSON.stringify(await (await fetch(`${url}explain/trace/get?id=${t.traceId}`)).json())));
  for (const secret of SECRETS) {
    assert.ok(!dom.includes(secret), `the widget shows ${secret}`);
    assert.ok(!traces.some((t) => t.includes(secret)), `the trace store holds ${secret}`);
  }
  const token = await page.evaluate(() => localStorage.getItem('harbor.token'));
  assert.ok(token && token.startsWith('eyJ'), 'the app really got a token');
  assert.ok(!traces.some((t) => t.includes(token)) && !dom.includes(token), 'the real token is nowhere in the evidence');

  // ===== 4. the AI explains the evidence: streamed, layered, and matching what was recorded =====
  await page.waitForFunction(() => !!document.querySelector('explain-widget').workspace?.openTraceId);
  await ok.locator('.inv-explain').click();
  await page.waitForFunction(() => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg.bot')].some((m) => /Simple explanation/.test(m.textContent) && /Why it is built this way/.test(m.textContent) && !m.classList.contains('live')), null, { timeout: 30000 });
  if (prompts.length !== 1) console.log('PROMPTS', prompts.length, JSON.stringify(await page.evaluate(() => [...document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg')].map((m) => m.className + ': ' + m.textContent.slice(0, 160)))));
  assert.equal(prompts.length, 1, `the answer needed a repair: ${JSON.stringify(prompts[1]?.body.messages.at(-1).content || '').slice(0, 900)}`);
  const p1 = prompts[0];
  assert.equal(p1.body.stream, true, 'the answer is streamed');
  for (const secret of SECRETS) assert.ok(!p1.all.includes(secret), `the model was sent ${secret}`);
  assert.ok(!p1.all.includes(token), 'the model was sent the real token');
  assert.match(p1.system, /<investigation_flow>/); assert.match(p1.system, /<request n="1" ref="R\d+">/);
  assert.match(p1.system, /POST \/api\/login -> 200 in/);
  assert.match(p1.system, /request body \(redacted\): .*"email": "\[REDACTED\]"/);
  assert.match(p1.system, /Simple explanation[\s\S]*How it works[\s\S]*Technical details[\s\S]*Why it is built this way/, 'the layered format is in the prompt');
  assert.match(p1.system, /\[runtime\][\s\S]*\[code\][\s\S]*\[inferred\]/, 'the evidence labels are in the prompt');
  for (const fn of order) assert.ok(p1.system.includes(fn), `the prompt does not mention the recorded ${fn}`);
  const answer = await W('.msg.bot').filter({ hasText: 'Simple explanation' }).last().innerText();
  assert.match(answer, /status 200/); assert.match(answer, /POST \/api\/login returned 200/);
  assert.match(answer, /Database access: findUserByEmail/);
  // the answer's evidence checks: every [R#] it cites is a real recorded step
  const refs = [...new Set([...answer.matchAll(/\[R(\d+)\]/g)].map((m) => m[1]))];
  assert.ok(refs.length >= 3, 'the answer cites recorded steps');
  for (const r of refs) assert.match(p1.system, new RegExp(`\\[R${r}\\]`), `the answer cites R${r} which was never given`);

  // ===== 5. a follow-up about one step keeps the investigation context (no need to explain again) =====
  await ok.locator('.inv-step', { hasText: 'Service: authenticate' }).locator('.inv-why').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.msg.bot:not(.live)').length >= 4);
  await page.waitForFunction(() => true);
  for (let i = 0; i < 100 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].all, /Service: authenticate/); assert.match(prompts[1].system, /<investigation_flow>/, 'the follow-up still has the recorded interaction');

  // ===== 6. a FAILED login: the 401, the error body, and where it stopped =====
  const bad = await investigate('demo@example.com', 'wrong-password-123');
  const badLabels = await bad.locator('.inv-step strong').allInnerTexts();
  assert.ok(badLabels.some((l) => l.startsWith('Response returns: 401')), badLabels.join(' | '));
  assert.ok(badLabels.some((l) => l.startsWith('Service: authenticate')) && badLabels.some((l) => l.startsWith('Database access: findUserByEmail')));
  const badReq = bad.locator('.inv-req').first();
  assert.equal(await badReq.locator('.inv-status--warn').count(), 1, 'a 4xx is shown as a warning');
  await badReq.locator('summary').click();
  const badText = await badReq.innerText();
  assert.match(badText, /"error": "Invalid email or password"/);
  const badSteps = (await badReq.locator('.inv-steps li').allInnerTexts()).join('\n');
  assert.ok(!/issueToken/.test(badSteps), 'no token was issued, and none is claimed');
  assert.equal(await page.locator('#message').innerText(), 'Invalid email or password');
  for (const secret of SECRETS) assert.ok(!(await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.innerHTML)).includes(secret), `the widget shows ${secret}`);

  // ===== 7. a click that makes NO request shows none: nothing is invented to fill the card =====
  const armedBefore = await armedCount();
  await W('#lenses button[data-lens="record"]').click();
  await armed(armedBefore);
  const n = await W('.inv-card').count();
  await page.locator('h1').click();
  await page.waitForFunction((n) => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.inv-card').length > n, n, { timeout: 30000 });
  const none = W('.inv-card').last();
  assert.equal(await none.locator('.inv-req').count(), 0);
  assert.match(await none.innerText(), /No request was captured for this click/);

  assert.deepEqual(errors, [], 'no page errors');
  console.log('e2e login investigation: all 7 scenarios passed');
} finally {
  await stop();
}
