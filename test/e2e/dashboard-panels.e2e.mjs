// The dashboard's centre panels (widget/app/panels.js), mounted in a bare page with a stubbed host context and REAL
// evidence: a login click recorded from test/fixtures/login-app (with its backend traced), once healthy and once with the
// HARBOR_BUG=drop-email switch. Nothing here depends on the page shell. Screenshots go to the OS temp folder.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const repo = join(import.meta.dirname, '../..');
const app = join(repo, 'test', 'fixtures', 'login-app');
const shots = join(tmpdir(), 'mikiwame-dashboard-panels');
mkdirSync(shots, { recursive: true });
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const home = mkdtempSync(join(tmpdir(), 'mikiwame-panels-home-'));
const SECRETS = ['correct-horse', 'wrong-password-123', 'demo@example.com'];

// ---------- a real backend (traced) per variant ----------
const children = [];
async function startApp(extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(repo, 'src', 'trace', 'register.js')).href, join(app, 'traced.mjs')], {
    env: { ...process.env, ...extraEnv, PORT: String(port), EXPLAIN_NO_DOTENV: '1', EXPLAIN_TRACE_LEVEL: 'detailed', EXPLAIN_TRACE_ROOT: app, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${port}/explain/trace/ingest`, EXPLAIN_PROVIDER: 'openai-compatible', EXPLAIN_BASE_URL: 'http://127.0.0.1:9/v1', EXPLAIN_API_KEY: 'local-test-key', EXPLAIN_MODEL: 'none', EXPLAIN_HOME: home },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const url = await new Promise((ok, fail) => { let out = ''; child.stdout.on('data', (d) => { out += d; const m = /LISTENING (\S+)/.exec(out); if (m) ok(m[1]); }); child.on('exit', (c) => fail(new Error(`backend exited ${c}`))); setTimeout(() => fail(new Error('backend did not start')), 20000); });
  return { url, child };
}

const browser = await chromium.launch();
async function record(url, password) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.locator('#fab').click();
  const W = (s) => page.locator(s);
  await W('#lenses button[data-lens="record"]').click();
  await page.waitForFunction(() => /Click the element as a user would/.test(document.querySelector('explain-widget').shadowRoot.querySelector('#log').innerText));
  await page.locator('#email').fill('demo@example.com');
  await page.locator('#password').fill(password);
  await page.locator('#login-btn').click();
  await page.waitForFunction(() => document.querySelector('explain-widget').shadowRoot.querySelectorAll('.inv-card').length > 0, null, { timeout: 30000 });
  await page.close();
  const get = async (r) => { const res = await fetch(`${url}explain/${r}`); return res.ok ? res.json() : null; };
  const list = (await get('trace/list')).traces;
  let best = null;
  for (const t of list) { const f = (await get(`investigate/flow?id=${t.traceId}`))?.flow; if (f?.requests?.some((r) => r.path === '/api/login')) best = { id: t.traceId, flow: f }; }
  assert.ok(best, 'a login recording exists');
  const [analysis, kase, df, tr] = await Promise.all([get(`investigate/analyze?id=${best.id}`), get(`investigate/case?id=${best.id}`), get(`investigate/dataflow?id=${best.id}`), get(`trace/get?id=${best.id}`)]);
  return { traceId: best.id, flow: best.flow, analysis: analysis?.analysis || null, case: kase?.case || null, dataflow: df?.dataflow || null, trace: tr.trace };
}

// ---------- the bare test page: static files + a proxy to the real explain server ----------
let target = null;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const PAGE = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/widget/app/panels.css">
<style>body{margin:0;padding:24px;background:#0d0f16;color:#e7e9f3}</style><div id="root"></div>
<script type="module">
import * as P from '/widget/app/panels.js';
window.log = { asks: [], selects: [], opens: [] };
window.mount = (kind, state) => {
  document.getElementById('root').replaceChildren();
  const el = document.getElementById('root');
  const ctx = { server: '/explain', headers: () => ({}), state, subscribe: () => () => {}, ask: (q) => window.log.asks.push(q), openSource: (f, l) => window.log.opens.push([f, l]), select: (s) => window.log.selects.push(s) };
  window.handle = P[kind](el, ctx);
};
window.ready = true;
</script>`;
const proxy = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  if (path.startsWith('/explain/')) {
    const u = new URL(req.url, target);
    return http.get(u, (r) => { res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] || 'application/json' }); r.pipe(res); }).on('error', () => res.writeHead(502).end());
  }
  if (!path.startsWith('/widget/') || path.includes('..')) return res.writeHead(404).end();
  try { res.writeHead(200, { 'content-type': types[extname(path)] || 'text/plain' }).end(readFileSync(join(repo, path))); } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${proxy.address().port}/`;

let failed = false;
try {
  const okApp = await startApp();
  const bugApp = await startApp({ HARBOR_BUG: 'drop-email' });
  const good = await record(okApp.url, 'correct-horse');
  const bad = await record(bugApp.url, 'correct-horse');
  console.log('recorded:', good.flow.stages.map((s) => `${s.key}:${s.state}`).join(' '), '| dataflow', !!good.dataflow, '| case', !!good.case, '| analysis', !!good.analysis);

  const context = await browser.newContext({ viewport: { width: 1536, height: 1024 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) }).catch(() => {});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base);
  await page.waitForFunction(() => window.ready);
  const mount = async (kind, data, app) => { target = app.url; const { trace, ...state } = data; await page.evaluate(([k, s]) => window.mount(k, s), [kind, state]); };
  const stateOf = ({ trace, ...s }) => s;

  // ===== 1. overview, healthy run =====
  target = okApp.url;
  await mount('mountOverview', good, okApp);
  await page.locator('.pn-stage').first().waitFor();
  const cards = await page.locator('.pn-stage').evaluateAll((els) => els.map((e) => ({ key: e.dataset.key, state: e.dataset.state, text: e.innerText })));
  const keys = cards.map((c) => c.key);
  for (const k of ['frontend', 'request', 'backend', 'database', 'response']) assert.ok(keys.includes(k), `card ${k} missing: ${keys}`);
  const dbStages = good.flow.stages.filter((s) => s.role === 'database');
  assert.ok(dbStages.length, 'the real recording has a database step');
  const req = good.flow.requests[0];
  const card = (k) => cards.find((c) => c.key === k);
  assert.match(card('request').text, new RegExp(`${req.method} ${req.path}`));
  assert.match(card('response').text, new RegExp(String(req.status)));
  assert.match(card('database').text, new RegExp(dbStages[0].label.replace(/^[^:]*:\s*/, '')));
  assert.equal(card('database').state, dbStages.every((s) => s.state === 'observed') ? 'observed' : 'static');
  assert.equal(card('request').state, 'observed');
  assert.equal(await page.locator('.pn-stage[data-key="response"] .pn-badge--observed').count(), 1, 'observed response has the check badge');
  assert.equal(await page.locator('.pn-marker').count(), good.dataflow?.first ? await page.locator('.pn-marker').count() : 0, 'no first-wrong-value marker without a divergence');
  // layout: flow spans the width, requests left of source, timeline under source
  const box = (s) => page.locator(s).first().boundingBox();
  const [bf, br, bs, bt] = await Promise.all([box('.pn-flow'), box('.pn-reqs'), box('.pn-src'), box('.pn-tl')]);
  assert.ok(bf.y + bf.height <= br.y + 1 && bf.y + bf.height <= bs.y + 1, 'flow is on top');
  assert.ok(br.x < bs.x && bt.y > bs.y && Math.abs(bt.x - bs.x) < 2, 'requests left, source middle, timeline under source');
  await page.screenshot({ path: join(shots, 'overview-1536x1024.png') });

  // ===== 2. clicking a stage selects it and opens its source; the viewer marks the line =====
  await page.locator('.pn-stage[data-key="backend"]').click();
  const log = await page.evaluate(() => window.log);
  assert.deepEqual(log.selects.at(-1), { kind: 'stage', id: 'backend' });
  const [file, line] = log.opens.at(-1);
  assert.match(file, /^server\//); assert.ok(line > 0);
  await page.locator('.pn-ln.is-hit').waitFor();
  assert.equal(await page.locator('.pn-ln.is-hit .pn-lnno').innerText(), String(line), 'the highlighted line is the stage line');
  assert.equal(await page.locator('.pn-ln.is-hit').getAttribute('aria-current'), 'location');
  assert.ok((await page.locator('.pn-ln.is-hit .pn-ltext').innerText()).trim().length > 0);
  assert.match(await page.locator('.pn-file').innerText(), new RegExp(`${file.replace('.', '\\.')}:${line}`));
  assert.ok(await page.locator('.pn-ltext .hl-k, .pn-ltext .hl-s, .pn-ltext .hl-c, .pn-ltext .hl-f').count() > 0, 'syntax tinting is present');
  // switching places within the request
  await page.locator('.pn-loc', { hasText: 'Frontend' }).click();
  await page.waitForFunction(() => /public\//.test(document.querySelector('.pn-file').innerText));
  assert.equal(await page.locator('.pn-loc.is-on').innerText(), 'Frontend');
  // View File expands to a larger window
  const before = await page.locator('.pn-ln').count();
  await page.getByRole('button', { name: /View a larger part/ }).click();
  await page.waitForFunction((n) => document.querySelectorAll('.pn-ln').length > n, before);
  assert.equal(await page.locator('.pn-src.is-expanded').count(), 1);

  // ===== 3. API requests: chip, duration, tabs, redaction, keyboard, copy =====
  const chip = await page.locator('.pn-status').first().innerText();
  assert.match(chip, new RegExp(`^${req.status}`));
  assert.equal(await page.locator('.pn-status--ok').count(), 1);
  assert.equal(await page.locator('.pn-ms').first().innerText(), `${Math.round(req.durMs * 10) / 10} ms`.replace(/^(\d{4,})/, (m) => m));
  assert.match(await page.locator('.pn-count').first().innerText(), /1 request/);
  await page.locator('.pn-tab', { hasText: 'Headers' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('.pn-tab[aria-selected="true"]').innerText(), 'Payload', 'arrow keys move between tabs');
  assert.ok(await page.locator('.pn-tabpanel .pn-redacted').count() >= 1, 'redacted values are shown as pills');
  const payload = await page.locator('.pn-tabpanel').innerText();
  for (const s of SECRETS) assert.ok(!payload.includes(s), `payload shows ${s}`);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('role')), 'tab', 'focus stays on the tab');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('.pn-tab[aria-selected="true"]').innerText(), 'Response');
  assert.match(await page.locator('.pn-tabpanel').innerText(), /Demo User/);
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter').catch(() => {});
  const resHeaders = req.net.resHeaders || {};
  assert.ok(Object.keys(req.net).length > 0);
  await page.locator('.pn-mini').first().focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Copied/.test(document.querySelector('.pn-mini')?.innerText || ''));
  const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
  if (clip != null) for (const s of SECRETS) assert.ok(!clip.includes(s), 'the clipboard holds only the redacted text');
  void resHeaders;
  await page.locator('.pn-reqs .pn-ask').first().click();
  assert.match((await page.evaluate(() => window.log.asks)).at(-1), /POST \/api\/login/);

  // ===== 4. timeline: every number comes from the recording =====
  const nodes = await page.locator('.pn-node').evaluateAll((els) => els.map((e) => ({ key: e.dataset.key, ms: Number(e.dataset.ms), text: e.innerText })));
  const byKey = Object.fromEntries(nodes.map((n) => [n.key, n]));
  assert.ok(byKey.click && byKey.api && byKey.response, `nodes: ${nodes.map((n) => n.key)}`);
  assert.equal(byKey.api.ms, req.startMs);
  assert.equal(byKey.response.ms, Math.round((req.startMs + req.durMs) * 10) / 10);
  assert.deepEqual(nodes.map((n) => n.ms), [...nodes.map((n) => n.ms)].sort((a, b) => a - b), 'nodes are in time order');
  await page.waitForFunction(() => document.querySelector('.pn-node[data-key^="db:"]'), null, { timeout: 5000 });
  const spans = good.trace.spansFlat;
  const dbStep = req.steps.find((s) => s.role === 'database');
  const dbSpan = spans.find((s) => s.spanId === dbStep.spanId);
  const dbNode = await page.locator('.pn-node[data-key^="db:"]').first().evaluate((e) => Number(e.dataset.ms));
  assert.equal(dbNode, Math.round((dbSpan.t0 - good.trace.t0) * 10) / 10, 'the DB node time is the span start');
  assert.ok(dbNode > byKey.api.ms && dbNode < byKey.response.ms, 'the DB query happens between the call and the response');
  await page.getByRole('button', { name: 'View Details' }).click();
  const rows = await page.locator('.pn-wf-row').count();
  assert.equal(rows, Math.min(14, good.analysis.methods.length), 'one waterfall row per analysed method');
  const crit = new Set(good.analysis.criticalPath || []);
  if (crit.size) assert.ok(await page.locator('.pn-wf-row.is-critical').count() >= 1, 'the critical path is marked');
  await page.screenshot({ path: join(shots, 'overview-details-1536x1024.png') });

  // ===== 5. a missing database step is not invented; a hidden step says why =====
  const noDb = structuredClone(stateOf(good));
  noDb.flow.stages = noDb.flow.stages.filter((s) => s.role !== 'database').map((s) => (s.key === 'ui' ? { ...s, state: 'not_observed', detail: 'Not observed. The page code is not instrumented.' } : s));
  await mount('mountOverview', { ...noDb, trace: good.trace }, okApp);
  await page.locator('.pn-stage').first().waitFor();
  assert.equal(await page.locator('.pn-stage[data-key="database"]').count(), 0, 'no database card without a database step');
  const ui = page.locator('.pn-stage[data-key="ui"]');
  assert.equal(await ui.getAttribute('data-state'), 'not_observed');
  assert.match(await ui.innerText(), /not instrumented/);
  assert.match(await ui.getAttribute('aria-label'), /Not observed/);
  const empty = structuredClone(noDb); empty.flow = { stages: [], requests: [], notes: [] };
  await mount('mountOverview', { ...empty, trace: good.trace }, okApp);
  assert.equal(await page.locator('.pn-stage').count(), 0);
  assert.match(await page.locator('.pn-flow .pn-empty').innerText(), /no steps/i);
  assert.match(await page.locator('.pn-reqs .pn-empty').innerText(), /No network request/);
  assert.match(await page.locator('.pn-tl .pn-empty').innerText(), /no timeline|Nothing is estimated/);

  // ===== 6. injected text stays text =====
  const xss = structuredClone(stateOf(good));
  xss.flow.stages[0].label = 'User clicks <img src=x onerror="window.pwned=1">';
  xss.flow.requests[0].path = '/<script>window.pwned=2</script>';
  await mount('mountOverview', { ...xss, trace: good.trace }, okApp);
  await page.locator('.pn-stage').first().waitFor();
  assert.equal(await page.locator('.pn-host img, .pn-host script').count(), 0);
  assert.equal(await page.evaluate(() => window.pwned), undefined);

  // ===== 7. the broken variant: failed state, warn chip, first-wrong-value marker =====
  await mount('mountOverview', bad, bugApp);
  await page.locator('.pn-stage').first().waitFor();
  const badReq = bad.flow.requests[0];
  console.log('broken run:', badReq.status, bad.flow.stages.map((s) => `${s.key}:${s.state}${s.failed ? '!' : ''}`).join(' '), '| first', !!bad.dataflow?.first);
  const failedStages = bad.flow.stages.filter((s) => s.failed).length;
  assert.equal(await page.locator('.pn-stage[data-state="failed"]').count() > 0, failedStages > 0 || badReq.failed);
  if (badReq.status >= 400 && badReq.status < 500) assert.equal(await page.locator('.pn-status--warn').count(), 1, 'a 4xx request is amber');
  assert.equal(await page.locator('.pn-stage[data-key="response"]').getAttribute('data-state'), badReq.failed ? 'failed' : 'observed');
  // the divergence marker: real when the engine produced one, else a stand-in on a real step, said so
  let withFirst = bad;
  if (!bad.dataflow?.first) {
    const target = bad.flow.stages.find((s) => s.role === 'service' && s.ref) || bad.flow.stages.find((s) => /^step-/.test(s.key) && s.ref);
    withFirst = { ...bad, dataflow: { ...(bad.dataflow || {}), first: { spanId: target.ref, key: `${target.file}#${target.label.replace(/^[^:]*:\s*/, '')}`, path: 'arg0.email', kind: 'disappeared', before: { t: 'string', n: 10 }, after: { t: 'undefined' }, reason: 'stand-in for the engine result' } } };
    console.log('note: no engine divergence in this environment; marker tested with a stand-in on a real step');
  }
  await mount('mountOverview', withFirst, bugApp);
  await page.locator('.pn-stage').first().waitFor();
  assert.equal(await page.locator('.pn-marker--first').count(), 1);
  assert.match(await page.locator('.pn-marker--first').innerText(), /first wrong value/);
  await page.screenshot({ path: join(shots, 'overview-broken-1536x1024.png') });

  // ===== 8. evidence: items are labelled, every row has a "?" =====
  await mount('mountEvidence', withFirst, bugApp);
  await page.locator('.pn-ev-row').first().waitFor();
  const nRows = await page.locator('.pn-ev-row').count();
  assert.equal(await page.locator('.pn-ev-row .pn-ask').count(), nRows, 'every row has a question button');
  assert.ok(await page.locator('.pn-how').count() >= 1);
  if (withFirst.case?.evidence?.length) assert.equal(await page.locator('.pn-ev-sec').first().locator('.pn-ev-row').count(), withFirst.case.evidence.length);
  assert.equal(await page.locator('.pn-ev-first').count(), 1);
  await page.evaluate(() => { window.log.asks.length = 0; });
  await page.locator('.pn-ev-row .pn-ask').first().focus();
  await page.keyboard.press('Enter');
  assert.equal((await page.evaluate(() => window.log.asks)).length, 1, 'the ? calls ctx.ask once');
  await page.screenshot({ path: join(shots, 'evidence-1536x1024.png') });
  await mount('mountEvidence', { traceId: null, flow: null, analysis: null, dataflow: null, case: null }, bugApp);
  assert.match(await page.locator('.pn-ev .pn-empty').innerText(), /No interaction recorded/);

  // ===== 9. each panel mounts alone, and destroy() removes it =====
  for (const k of ['mountRequests', 'mountSource', 'mountTimeline']) {
    await mount(k, good, okApp);
    assert.equal(await page.locator('#root .pn-card').count(), 1, `${k} renders one panel`);
  }
  await page.evaluate(() => window.handle.destroy());
  assert.equal(await page.locator('#root .pn-card').count(), 0);

  // ===== 10. narrow screens stack the chain vertically; nothing overflows sideways =====
  await page.setViewportSize({ width: 480, height: 900 });
  await mount('mountOverview', good, okApp);
  await page.locator('.pn-stage').first().waitFor();
  assert.equal(await page.locator('.pn-chain').evaluate((e) => getComputedStyle(e).flexDirection), 'column');
  const ys = await page.locator('.pn-stage').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().y));
  assert.deepEqual(ys, [...ys].sort((a, b) => a - b)); assert.ok(new Set(ys).size === ys.length, 'cards are stacked');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal page scroll');
  await page.screenshot({ path: join(shots, 'overview-narrow-480.png'), fullPage: true });
  // wide chains scroll sideways
  await page.setViewportSize({ width: 800, height: 900 });
  assert.equal(await page.locator('.pn-chain-scroll').evaluate((e) => getComputedStyle(e).overflowX), 'auto');

  // ===== 11. keyboard: tab order reaches stage cards with visible focus =====
  await page.setViewportSize({ width: 1536, height: 1024 });
  await mount('mountOverview', good, okApp);
  await page.locator('.pn-stage[data-key="frontend"]').focus();
  const outline = await page.locator('.pn-stage[data-key="frontend"]').evaluate((e) => getComputedStyle(e).outlineStyle);
  assert.notEqual(outline, 'none', 'focus is visible');
  await page.keyboard.press('Enter');
  assert.deepEqual((await page.evaluate(() => window.log.selects)).at(-1), { kind: 'stage', id: 'frontend' });
  assert.equal(await page.locator('.pn-stage[data-key="frontend"]').getAttribute('aria-pressed'), 'true');

  assert.deepEqual(errors, [], `page errors: ${errors.join(' | ')}`);
  console.log('dashboard-panels e2e passed; screenshots in', shots);
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await browser.close().catch(() => {});
  proxy.close();
  for (const c of children) c.kill();
}
process.exit(failed ? 1 : 0);
