// THE PROOF for the autopilot: a real bug is injected into a real app, and mikiwame finds the method that caused it by itself.
//
//   app      : the sample sign-in app (test/fixtures/login-app), copied to a temp folder and started THROUGH `cmdStart`, the same
//              code `mikiwame start -- node app.mjs` runs, so the Node inspector, the proxy's failure observer and the autopilot
//              are the real ones. HARBOR_BUG=drop-email makes authenticate() forget to pass the email to findUserByEmail().
//   engine   : the real Rust engine (EXPLAIN_ENGINE_PATH, or engine/target/release): planner, inspect.watch, runtime.dataflow
//   browser  : real Chromium, to read the banner the widget shows
//   no model : the autopilot makes no AI call, so there is nothing to fake
//
// The flow asserted: login fails (500) -> armed -> the developer retries -> captured -> verdict names `authenticate` as the
// method that dropped `email` (string -> undefined) before `findUserByEmail`; the app answered exactly as it does with no watch;
// no secret appears in the page, the trace store, the logs or the state; no breakpoint remains. Then the SAME flow on the app
// without the bug reports no divergence.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';

const repo = join(import.meta.dirname, '../..');
if (!process.env.EXPLAIN_ENGINE_PATH) {
  const built = join(repo, 'engine', 'target', 'release', process.platform === 'win32' ? 'explain-engine.exe' : 'explain-engine');
  assert.ok(existsSync(built), 'The Rust engine is needed: cargo build --release --locked (in engine/), or set EXPLAIN_ENGINE_PATH.');
  process.env.EXPLAIN_ENGINE_PATH = built;
}
process.env.EXPLAIN_NO_DOTENV = '1';
const { cmdStart } = await import('../../cli/start.js');
const { stopEngine } = await import('../../src/engine/index.js');
const { chromium } = createRequire(import.meta.url)('playwright');

const SECRETS = ['correct-horse', 'demo@example.com', 'wrong-password-123'];
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (fn, what, ms = 25000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await sleep(100); }
};
const call = (port, method, path, body) => new Promise((ok, fail) => {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port, method, path, headers: raw ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {} }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => ok({ status: res.statusCode, body: b }));
  });
  r.on('error', fail); r.end(raw);
});
const killTree = (child) => { if (child?.pid) { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else child.kill(); } };

// A throwaway copy of the app (so nothing is written into the repository) with a tiny launcher and a ready-made code index.
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'mk-autopilot-'));
  const src = join(repo, 'test', 'fixtures', 'login-app');
  cpSync(join(src, 'server'), join(dir, 'server'), { recursive: true });
  cpSync(join(src, 'public'), join(dir, 'public'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"harbor","type":"module"}\n');
  writeFileSync(join(dir, 'app.mjs'), "import { createLoginServer } from './server/app.js';\ncreateLoginServer().listen(Number(process.env.PORT), '127.0.0.1', () => console.log('harbor up'));\n");
  mkdirSync(join(dir, '.explain'));
  writeFileSync(join(dir, '.explain', 'index.json'), JSON.stringify(buildIndex(dir, { git: false })));
  return dir;
}

/** The app with no mikiwame at all: the baseline its answers are compared with. */
async function bareApp(dir, env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['app.mjs'], { cwd: dir, env: { ...process.env, ...env, PORT: String(port) }, stdio: 'ignore', windowsHide: true });
  await until(async () => (await call(port, 'GET', '/').catch(() => null))?.status === 200, 'the bare app to start');
  return { port, stop: () => killTree(child) };
}

const GOOD = { email: 'demo@example.com', password: 'correct-horse' };
const WRONG = { email: 'demo@example.com', password: 'wrong-password-123' };
const auto = async (port) => JSON.parse((await call(port, 'GET', '/explain/investigate/autopilot')).body);

/** Everything mikiwame could have written down, as one string, so a secret can be searched for. */
async function everythingWritten({ server, logs, out, port }) {
  const store = server.traceStore;
  const traces = store.list({ limit: 200 }).map((t) => store.get(t.traceId));
  const state = (await call(port, 'GET', '/explain/investigate/autopilot')).body;
  const ids = traces.map((t) => t.traceId);
  const cases = [];
  for (const id of ids) cases.push((await call(port, 'GET', `/explain/investigate/case?id=${id}`)).body);
  return JSON.stringify({ traces, logs, out, state, cases });
}

const browser = await chromium.launch();
const toStop = [];
let failure = null;
try {
  // ===================================================================== A. the bug is present
  const dirA = project(); toStop.push(() => rmSync(dirA, { recursive: true, force: true }));
  const baseA = await bareApp(dirA, { HARBOR_BUG: 'drop-email' }); toStop.push(baseA.stop);
  const baseline500 = await call(baseA.port, 'POST', '/api/login', GOOD);
  assert.equal(baseline500.status, 500, 'the injected bug makes the bare app fail with a server error');

  const appPortA = await freePort(); const proxyPortA = await freePort();
  const logs = []; const out = [];
  process.env.HARBOR_BUG = 'drop-email';
  const server = await cmdStart({ dir: dirA, app: String(appPortA), port: proxyPortA, run: 'node app.mjs', log: (l) => { logs.push(l); if (process.env.AUTOPILOT_DEBUG) console.error(l); }, onOutput: (s, t) => out.push(t), quietChild: true, windowMs: 40_000, failOn: 500 });
  toStop.push(() => server.close());
  delete process.env.HARBOR_BUG;
  assert.equal(server.live.mode, 'direct', 'a plain `node` command gets its own inspector port');
  assert.ok(logs.some((l) => /Live debugging is on/.test(l)), `one line says live debugging is on: ${logs.join(' | ')}`);
  await until(async () => (await call(proxyPortA, 'GET', '/').catch(() => null))?.status === 200, 'the app behind the proxy');
  assert.deepEqual(await auto(proxyPortA).then((a) => [a.state, a.enabled]), ['idle', true]);

  // The browser: the panel is open, so the banner can be read as a developer would.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`http://localhost:${proxyPortA}/`);
  // (the sample page already embeds the widget and the proxy adds its own: read the first one)
  await page.evaluate(() => document.querySelector('explain-widget').shadowRoot.getElementById('fab').click());
  const banner = page.locator('#autopilot').first();
  assert.equal(await banner.isVisible(), false, 'nothing failed yet: no banner');

  // 1. The first failure: observed, armed.
  const first = await call(proxyPortA, 'POST', '/api/login', GOOD);
  assert.deepEqual([first.status, first.body], [baseline500.status, baseline500.body], 'the proxied answer is the bare app\'s answer');
  const armed = await until(async () => { const a = await auto(proxyPortA); return a.state === 'armed' && a.watching ? a : null; }, 'armed and watching');
  assert.deepEqual([armed.failure.method, armed.failure.path, armed.failure.status], ['POST', '/api/login', 500]);
  assert.equal(armed.replay, false, 'a POST is never offered for replay');
  const planned = Object.fromEntries(armed.plan.points.map((p) => [p.name, p]));
  for (const fn of ['loginController', 'authenticate', 'findUserByEmail']) assert.ok(planned[fn], `the plan watches ${fn}: ${Object.keys(planned)}`);
  assert.deepEqual(planned.authenticate.typeOnly, ['email', 'password'], 'secret-looking names are watched by type only');
  assert.deepEqual(planned.authenticate.capture, []);
  assert.equal(armed.plan.via, 'rust', 'planned by the real engine');
  assert.ok(logs.some((l) => /POST \/api\/login returned 500/.test(l)), logs.join('\n'));
  await banner.waitFor({ timeout: 8000 });
  assert.match(await banner.innerText(), /Watching POST \/api\/login: retry it/);

  // 2. The developer retries: captured, then analysed.
  const retry = await call(proxyPortA, 'POST', '/api/login', GOOD);
  assert.deepEqual([retry.status, retry.body], [baseline500.status, baseline500.body], 'the watched request answers exactly as before');
  const done = await until(async () => { const a = await auto(proxyPortA); return a.state === 'analysed' ? a : null; }, 'analysed');
  assert.ok(done.traceId);
  if (process.env.AUTOPILOT_DEBUG) console.error(server.traceStore.get(done.traceId).spansFlat.map((x) => `${x.t0} ${x.fn} ${x.file}:${x.line} ${JSON.stringify(x.attrs?.captures)}`).join('\n'));
  const v = done.verdict;
  assert.equal(v.found, true);
  assert.equal(v.via, 'rust', 'runtime.dataflow ran in the real engine');
  assert.equal(v.divergence.from.fn, 'authenticate', 'the method that dropped the field');
  assert.equal(v.divergence.to.fn, 'findUserByEmail', 'the method that received it without the field');
  assert.equal(v.divergence.field, 'email');
  assert.equal(v.divergence.path, 'capture.email');
  assert.deepEqual([v.divergence.before.t, v.divergence.after.t], ['string', 'undefined'], 'before -> after shape');
  assert.ok(v.divergence.before.redacted && v.divergence.after.redacted, 'seen by type only');
  assert.ok(!('n' in v.divergence.before) && !('keys' in v.divergence.before) && !('v' in v.divergence.before), 'no length, keys or value');
  assert.match(v.divergence.to.file, /userRepository\.js$/);
  assert.match(v.headline, /email/);
  assert.match(v.headline, /authenticate/);
  assert.match(v.headline, /findUserByEmail/);
  assert.match(v.summary, /email went from string to undefined between authenticate and findUserByEmail/);
  assert.ok(v.case, 'the case file is assembled by the existing builder');
  assert.ok(logs.some((l) => /returned 500 -> watched the next one .* -> verdict: email went from string to undefined/.test(l)), logs.join('\n'));
  await page.waitForFunction(() => /Found it/.test(document.querySelector('explain-widget').shadowRoot.getElementById('autopilot').textContent), null, { timeout: 8000 });
  assert.match(await banner.innerText(), /Found it:.*email/);
  assert.equal(await banner.locator('button').innerText(), 'Open case file');
  // The stored recording is the evidence: a debug session whose steps are the planned methods.
  const stored = server.traceStore.get(done.traceId);
  const steps = stored.spansFlat.filter((s) => s.kind === 'logpoint').map((s) => s.fn);
  assert.ok(steps.indexOf('authenticate') >= 0 && steps.indexOf('authenticate') < steps.indexOf('findUserByEmail'), `in call order: ${steps}`);

  // 3. Nothing secret anywhere: the widget's DOM, the trace store, the case files, the state, the logs and the app's output.
  const dom = await page.evaluate(() => { const w = document.querySelector('explain-widget'); return w.shadowRoot.innerHTML + w.shadowRoot.textContent; });
  const written = await everythingWritten({ server, logs, out, port: proxyPortA });
  for (const secret of SECRETS) {
    assert.ok(!dom.includes(secret), `the panel does not contain ${secret.slice(0, 4)}...`);
    assert.ok(!written.includes(secret), `no trace, case, state, log or output contains ${secret.slice(0, 4)}...`);
  }

  // 4. No breakpoint is left behind: a request through the watched code, over a second inspector connection, reports nothing.
  assert.ok(globalThis.WebSocket, 'Node 22 or newer is needed for this check (global WebSocket)');
  const list = await (await fetch(`http://127.0.0.1:${server.live.port}/json/list`)).json();
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  const events = [];
  let seq = 0;
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('could not open the inspector')); });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Runtime.consoleAPICalled') events.push(d.params.args.map((a) => a.value)); };
  const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++seq, method, params }));
  send('Runtime.enable');
  await sleep(300);
  send('Runtime.evaluate', { expression: "console.debug('probe')" });
  await until(() => events.some((e) => e[0] === 'probe'), 'the probe console message (proves this listener works)', 5000);
  events.length = 0;
  const quiet = await call(proxyPortA, 'POST', '/api/login', {}); // 400 from validateLogin: runs through watched code, is not a failure
  assert.equal(quiet.status, 400);
  await sleep(600);
  assert.deepEqual(events.filter((e) => e[0] === '__eib_hit'), [], 'no tracepoint is left set after the verdict');
  ws.close();
  assert.equal((await auto(proxyPortA)).state, 'analysed', 'a 400 is not a failure at the default threshold');

  await page.close();
  server.close();
  baseA.stop();

  // ===================================================================== B. the same flow, without the bug: no divergence
  const dirB = project(); toStop.push(() => rmSync(dirB, { recursive: true, force: true }));
  const baseB = await bareApp(dirB, {}); toStop.push(baseB.stop);
  const baseline401 = await call(baseB.port, 'POST', '/api/login', WRONG);
  const baseline200 = await call(baseB.port, 'POST', '/api/login', GOOD);
  assert.equal(baseline401.status, 401); assert.equal(baseline200.status, 200);
  const appPortB = await freePort(); const proxyPortB = await freePort();
  const logsB = []; const outB = [];
  const serverB = await cmdStart({ dir: dirB, app: String(appPortB), port: proxyPortB, run: 'node app.mjs', log: (l) => { logsB.push(l); if (process.env.AUTOPILOT_DEBUG) console.error(l); }, onOutput: (s, t) => outB.push(t), quietChild: true, windowMs: 40_000, failOn: 400 });
  toStop.push(() => serverB.close());
  await until(async () => (await call(proxyPortB, 'GET', '/').catch(() => null))?.status === 200, 'app B behind the proxy');
  const f1 = await call(proxyPortB, 'POST', '/api/login', WRONG);
  assert.deepEqual([f1.status, f1.body], [baseline401.status, baseline401.body]);
  await until(async () => { const a = await auto(proxyPortB); return a.state === 'armed' && a.watching; }, 'B armed and watching');
  const f2 = await call(proxyPortB, 'POST', '/api/login', WRONG);
  assert.deepEqual([f2.status, f2.body], [baseline401.status, baseline401.body]);
  const clean = await until(async () => { const a = await auto(proxyPortB); return a.state === 'analysed' ? a : null; }, 'B analysed');
  assert.equal(clean.verdict.found, false, 'without the bug the data never changes shape');
  assert.equal(clean.verdict.divergence, null);
  assert.match(clean.verdict.summary, /no data divergence/);
  const ok = await call(proxyPortB, 'POST', '/api/login', GOOD);
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(JSON.parse(ok.body)), Object.keys(JSON.parse(baseline200.body)));
  const writtenB = await everythingWritten({ server: serverB, logs: logsB, out: outB, port: proxyPortB });
  for (const secret of SECRETS) assert.ok(!writtenB.includes(secret), `B: nothing contains ${secret.slice(0, 4)}...`);
  console.log('autopilot e2e: ok');
} catch (e) {
  failure = e;
} finally {
  for (const stop of toStop.reverse()) { try { stop(); } catch { /* best effort */ } }
  await browser.close().catch(() => {});
  await stopEngine().catch(() => {});
}
if (failure) { console.error(failure); process.exit(1); }
process.exit(0);
