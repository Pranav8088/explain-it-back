// The full-page dashboard (/explain/app) in real Chromium. The server is the real handler on a real temp project; the trace
// is real data sent through the real ingest route (so flow, analysis and redaction are the server's own). Only the model is
// scripted: it streams a layered answer slowly, so live streaming into the four cards can be observed.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = mkdtempSync(join(tmpdir(), 'eib-e2e-dash-'));
const shots = mkdtempSync(join(tmpdir(), 'eib-dash-shots-'));
const files = {
  'package.json': JSON.stringify({ name: 'p', type: 'module' }),
  'src/auth.js': "export function login(email, password) {\n  return { ok: true, userId: 123 };\n}\n",
};
for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); }

const ANSWER = [
  'Great question. I will explain it step by step.',
  '**Simple explanation**: When you click Login, your credentials go to the server.',
  '**How it works**: The page sends a POST request to `/api/login`.',
  '**Technical details**: Handler `login` in `src/auth.js:1` answered 200.',
  '**Why it is built this way**: It keeps the checks on the server.',
].join('\n');
let askBodies = [];
const askFn = async ({ onDelta }) => {
  for (let i = 0; i < ANSWER.length; i += 24) { onDelta?.(ANSWER.slice(i, i + 24)); await new Promise((r) => setTimeout(r, 40)); }
  return ANSWER;
};
const llm = { provider: 'openai', apiKey: 'sk-server-only-0000000000000000', model: 'gpt-test', providerName: 'OpenAI' };
const handler = createExplainHandler({ index: buildIndex(root, { git: false }), root, askFn, llm, dev: 'open', knowledge: false, perMinute: 0, traceDb: false, consent: false });
const server = http.createServer(async (req, res) => { if (await handler(req, res)) return; res.writeHead(404).end(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const app = `${origin}/explain/app`;

const tid = 'd'.repeat(32);
const sid = (n) => n.toString(16).padStart(16, '0');
const t0 = Date.now() - 400;
const ingest = await fetch(`${origin}/explain/trace/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events: [
  { type: 'span', traceId: tid, spanId: sid(1), kind: 'dom.event', source: 'browser', name: 'click', attrs: { label: 'Login', tag: 'button' }, t0, durMs: 1, outcome: 'ok' },
  { type: 'span', traceId: tid, spanId: sid(2), parentId: sid(1), kind: 'http.client', source: 'browser', name: 'POST /api/login', attrs: { 'http.method': 'POST', 'http.path': '/api/login', 'http.status': 200 }, t0: t0 + 5, durMs: 384, outcome: 'ok',
    net: { url: `${origin}/api/login`, method: 'POST', status: 200, statusText: 'OK', reqHeaders: { 'content-type': 'application/json' }, reqBody: '{"email":"a@b.test","password":"hunter2"}', resHeaders: { 'content-type': 'application/json' }, resBody: '{"success":true,"userId":123}' } },
  { type: 'span', traceId: tid, spanId: sid(3), parentId: sid(2), kind: 'http.server', source: 'node', name: 'POST /api/login', attrs: { 'http.method': 'POST', 'http.path': '/api/login', 'http.status': 200 }, t0: t0 + 20, durMs: 300, outcome: 'ok' },
  { type: 'span', traceId: tid, spanId: sid(4), parentId: sid(3), kind: 'function', source: 'node', name: 'login', fn: 'login', file: 'src/auth.js', line: 1, t0: t0 + 30, durMs: 120, outcome: 'ok' },
] }) });
assert.equal(ingest.status, 200);
const list = await (await fetch(`${origin}/explain/trace/list`)).json();
const flow = (await (await fetch(`${origin}/explain/investigate/flow?id=${tid}`)).json()).flow;
assert.equal(flow.requests.length, 1, 'the real flow has one request');

const browser = await chromium.launch();
const errors = [];
async function open(viewport, opts = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme: 'dark', ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => { if (r.method() === 'POST' && /\/ask$/.test(r.url())) askBodies.push(JSON.parse(r.postData() || '{}')); });
  return { ctx, page };
}

try {
  // 1. The shell at the mockup size, with real data.
  const { ctx, page } = await open({ width: 1536, height: 1024 });
  const bad = [];
  page.on('response', (r) => { if (r.status() >= 400 && !/(investigate\/(case|autopilot)|\/knowledge$)/.test(r.url())) bad.push(`${r.status()} ${r.url()}`); });
  const res = await page.goto(app);
  assert.match(res.headers()['content-security-policy'], /script-src 'self'/);
  await page.getByText('Login Investigation').waitFor();
  assert.match(await page.title(), /mikiwame/);
  assert.equal(await page.locator('.brand-name').innerText(), 'mikiwame');
  assert.match(await page.locator('.inv-sub').innerText(), /You clicked the Login button/);
  assert.equal(await page.locator('.pill-label').innerText(), 'Idle', 'no autopilot: the clock is idle');
  assert.equal(await page.locator('.picker-select option').count(), list.traces.length);
  assert.equal(await page.locator('.stop').isDisabled(), true);
  assert.ok(await page.locator('.stop').getAttribute('title'), 'disabled Stop explains why');
  // footer numbers come from the real flow
  const foot = await page.locator('.foot-text').innerText();
  assert.match(foot, /Investigation complete . 1 request captured . 1 flow reconstructed/);
  const shield = await page.locator('.foot-shield').innerText();
  assert.match(shield, /No sensitive data exposed|Sensitive values are redacted/);
  assert.match(await page.locator('.foot-shield').getAttribute('title'), /hid \d+ values?|still look sensitive|nothing to scan/);
  assert.doesNotMatch(await page.locator('body').innerText(), /hunter2/, 'the password never reaches the page');
  await page.waitForFunction(() => document.querySelector('.tab-body .pn-host, .tab-body .pn, .tab-body .loading-panels'));
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(shots, 'dashboard-1536x1024-dark.png') });

  // 2. Tabs switch and keep the right one selected; the hash follows.
  for (const [id, label] of [['flow', 'Request Flow'], ['api', 'API Details'], ['source', 'Source Code'], ['timeline', 'Timeline'], ['evidence', 'Evidence'], ['overview', 'Overview']]) {
    await page.getByRole('tab', { name: label }).click();
    assert.equal(await page.locator(`#tab-${id}`).getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('.tab[aria-selected="true"]').count(), 1);
    assert.ok(page.url().endsWith(`#investigation/${id}`));
    await page.waitForFunction(() => document.querySelector('.tab-body')?.children.length > 0);
  }
  await page.getByRole('tab', { name: 'Overview' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#tab-flow').getAttribute('aria-selected'), 'true', 'arrow keys move between tabs');
  await page.getByRole('tab', { name: 'Overview' }).click();

  // 3. Ask: the answer streams into the AI panel, then splits into four numbered cards.
  await page.locator('#ai-input').fill('How does login work?');
  await page.locator('.ai-send').click();
  await page.waitForFunction(() => /Great question/.test(document.querySelector('.ai-log')?.textContent || ''));
  assert.ok(await page.locator('.acard').count() < 4, 'cards appear while the answer is still being written');
  await page.locator('.acard').nth(3).waitFor();
  await page.waitForFunction(() => document.querySelector('.ai').dataset.busy === 'false');
  assert.equal(await page.locator('.acard').count(), 4);
  assert.deepEqual(await page.locator('.acard-title').allInnerTexts(), ['Simple Explanation', 'How It Works', 'Technical Details', 'Why This Design?']);
  assert.deepEqual(await page.locator('.acard-num').allInnerTexts(), ['1', '2', '3', '4']);
  assert.match(await page.locator('.acard').first().innerText(), /your credentials go to the server/);
  assert.ok(await page.locator('.acard-body code').count() >= 1, 'inline code is rendered');
  assert.ok(await page.locator('.ai-evidence').isVisible(), 'the evidence chip shows after an answer');
  assert.match(await page.locator('.ai-evidence').innerText(), /Evidence-Backed|Partly verified|Check citations|No citations/);
  const last = askBodies.at(-1);
  assert.equal(last.traceId, tid, 'the question names the open investigation');
  assert.equal(last.stream, true);
  assert.equal(last.messages.at(-1).content, 'How does login work?');
  await page.screenshot({ path: join(shots, 'dashboard-1536x1024-answer-dark.png') });

  // 4. Accordion by keyboard.
  const head = page.locator('.acard-head').first();
  await head.focus();
  assert.equal(await head.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Space');
  assert.equal(await head.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.acard-body').first().isVisible(), false);
  await page.keyboard.press('Enter');
  assert.equal(await head.getAttribute('aria-expanded'), 'true');

  // 5. Quick actions and chips ask with the current investigation.
  const before = askBodies.length;
  await page.getByRole('button', { name: 'Find root cause' }).click();
  await page.waitForFunction(() => document.querySelector('.ai').dataset.busy === 'false');
  assert.equal(askBodies.length, before + 1);
  assert.match(askBodies.at(-1).messages.at(-1).content, /root cause/i);
  assert.equal(askBodies.at(-1).traceId, tid);
  await page.getByRole('button', { name: 'Show me the code' }).click();
  await page.waitForFunction(() => document.querySelector('.ai').dataset.busy === 'false');
  assert.match(askBodies.at(-1).messages.at(-1).content, /Show me the code/);
  // Stop while streaming
  await page.locator('#ai-input').fill('another one');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.ai').dataset.busy === 'true');
  await page.locator('.ai-send').click();
  await page.waitForFunction(() => document.querySelector('.ai').dataset.busy === 'false');
  assert.ok(await page.getByText('Stopped.').count() >= 1);
  // New Question focuses the input
  await page.getByRole('button', { name: 'Ask a new question' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'ai-input');
  // Copy
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

  // 6. The side views.
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  const settings = await page.locator('.view--settings').innerText();
  assert.match(settings, /gpt-test/);
  assert.match(settings, /OpenAI/);
  assert.doesNotMatch(settings, /sk-server-only/, 'no key is ever shown');
  await page.locator('.nav-item[data-nav="graph"]').click();
  const graph = await page.locator('.view--graph').innerText();
  assert.match(graph, /files/);
  assert.match(graph, /POST \/api\/login|No route was matched|not available on this server/);
  await page.locator('.nav-item[data-nav="about"]').click();
  assert.match(await page.locator('.view--about').innerText(), /works by itself/);
  await page.locator('.nav-item[data-nav="investigation"]').click();
  assert.deepEqual(bad, [], 'no failing requests (the optional routes may be absent)');

  // 7. Themes: follows the OS, and the toggle overrides it.
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const dark = await bg();
  await page.emulateMedia({ colorScheme: 'light' });
  const lightOs = await bg();
  assert.notEqual(dark, lightOs, 'light OS setting gives the light theme');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('button', { name: 'Switch between dark and light' }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  assert.equal(await bg(), lightOs);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, 'dashboard-1536x1024-light.png') });
  await ctx.close();

  // 8. Responsive: slide-over under 1100px, icon-only sidebar under 800px.
  {
    const { ctx: c2, page: p2 } = await open({ width: 1000, height: 800 });
    await p2.goto(app);
    await p2.getByText('Login Investigation').waitFor();
    assert.equal(await p2.locator('.ai').isVisible(), false, 'the AI panel is off-screen');
    await p2.getByRole('button', { name: 'Open the AI explanation' }).click();
    assert.equal(await p2.locator('.ai').isVisible(), true);
    await p2.keyboard.press('Escape');
    assert.equal(await p2.locator('.ai').isVisible(), false);
    await p2.getByRole('button', { name: 'Explain this error' }).click(); // a quick action opens it too
    await p2.locator('.ai').waitFor({ state: 'visible' });
    await p2.waitForTimeout(400);
    await p2.screenshot({ path: join(shots, 'dashboard-1000-slideover.png') });
    await p2.setViewportSize({ width: 700, height: 800 });
    assert.equal(await p2.locator('.nav-label').first().isVisible(), false, 'sidebar is icons only');
    assert.ok((await p2.locator('.sidebar').boundingBox()).width < 80);
    await p2.screenshot({ path: join(shots, 'dashboard-700.png') });
    await c2.close();
  }

  // 9. Empty and missing-route states: no investigations, case/autopilot routes answer 404.
  {
    const { ctx: c3, page: p3 } = await open({ width: 1280, height: 800 });
    await p3.route('**/explain/trace/list*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"traces":[],"stats":{}}' }));
    await p3.route('**/explain/investigate/autopilot', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
    await p3.goto(app);
    await p3.locator('.empty h2', { hasText: 'No investigations yet' }).waitFor();
    assert.match(await p3.locator('.empty').innerText(), /mikiwame start -- npm run dev/);
    assert.match(await p3.locator('.foot-text').innerText(), /No investigation open/);
    assert.equal(await p3.locator('.foot-shield').isVisible(), false, 'no claim about sensitive data without a recording');
    await c3.close();

    const { ctx: c4, page: p4 } = await open({ width: 1280, height: 800 });
    await p4.route('**/explain/investigate/case*', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
    await p4.route('**/explain/investigate/autopilot', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'armed', enabled: true, watching: false, windowEndsAt: Date.now() + 80_000 }) }));
    await p4.goto(app);
    await p4.getByText('Login Investigation').waitFor();
    await p4.getByText('Investigation Active').waitFor();
    await p4.waitForFunction(() => /^00:00:\d\d$/.test(document.querySelector('.pill-time').textContent));
    assert.equal(await p4.locator('.inv-status').innerText(), 'Watching');
    await c4.close();

    const { ctx: c5, page: p5 } = await open({ width: 1280, height: 800 });
    await p5.route('**/explain/trace/list*', (r) => r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no"}' }));
    await p5.goto(app);
    await p5.locator('.empty h2', { hasText: 'Developer access is needed' }).waitFor();
    await c5.close();
  }

  assert.deepEqual(errors, []);
  console.log(`e2e dashboard-shell: all scenarios passed (screenshots in ${shots})`);
} finally {
  await browser.close();
  server.close();
  handler.close?.();
}
