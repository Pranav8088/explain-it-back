// `mikiwame start`: the one command. Indexes the project if needed, asks for an AI key once (or continues without),
// then serves your running app through a small local proxy that adds the chat icon to every HTML page.
// Nothing in your code changes. Open http://localhost:4500 (the proxy) instead of your app's own port.
//
//   mikiwame start                       your app is already running on port 3000
//   mikiwame start --app 5173            ... on another port (or a full URL)
//   mikiwame start -- npm run dev        start your app too, and stop it when you stop mikiwame
//
// Live debugging (Node apps started by `start --`): the app is started with the Node inspector on this computer, the proxy
// notices a failed response (status 500 and up; `--fail-on 400` to include client errors), and the autopilot
// (src/investigate/autopilot.js) watches the NEXT occurrence with non-pausing tracepoints and reports where the data first
// went wrong. `--no-debug` turns it off; `--inspect-port <n>` attaches to an app that is already running with --inspect.
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createExplainHandler } from '../server/explain-server.js';
import { createAutopilot } from '../src/investigate/autopilot.js';
import { defaultTracePath, openTraceStore } from '../src/trace/open.js';
import { askPlainLine, detectProviders, isLocalBaseUrl, llmFromEnv, readMaskedLine, saveEnvFile } from '../src/provider.js';
import { defaultModel } from '../src/llm.js';
import { cmdInit, cmdKnowledgeBuild, ensureGitignore } from './commands.js';

const SNIPPET = '<script type="module" src="/explain/widget/explain-widget.js"></script><explain-widget server="/explain"></explain-widget>';
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** "3000" | "localhost:3000" | "http://localhost:3000" -> {host, port, origin} (only this computer is allowed). */
export function parseTarget(app = '3000') {
  const s = String(app).trim();
  const url = new URL(/^\d+$/.test(s) ? `http://127.0.0.1:${s}` : /^https?:\/\//.test(s) ? s : `http://${s}`);
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)) throw new Error('--app must be a port or a URL on this computer (localhost). mikiwame does not proxy to other machines.');
  const port = Number(url.port || 80);
  // We connect by IP, but the app must be addressed the way a browser addresses it. A bare port means "localhost":
  // Next.js (dev) refuses WebSocket upgrades whose Origin is http://127.0.0.1:<port> with a raw "Unauthorized", so the
  // hot-reload socket never opens, and Next then reloads the page, which cancels any question in flight.
  const name = /^\d+$/.test(s) ? 'localhost' : url.hostname;
  return { host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, ''), port, origin: `http://${name}:${port}`, authority: `${name}:${port}` };
}

export function injectWidget(html) {
  const i = html.search(/<\/body\s*>/i);
  return i >= 0 ? html.slice(0, i) + SNIPPET + html.slice(i) : html + SNIPPET;
}

/** The proxy: everything except /explain goes to the app; HTML gets the widget; WebSockets (hot reload) pass through. */
export function createAppProxy({ target, explain, publicOrigin, observe }) {
  const down = (res, why) => res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><meta charset="utf-8"><title>App not reachable</title><body style="font:16px system-ui;max-width:40em;margin:3em auto"><h1>Your app is not running on port ${target.port}</h1><p>mikiwame is waiting for it (${why}). Start your app (for example <code>npm run dev</code>), then refresh this page. If it uses another port, restart with <code>mikiwame start --app &lt;port&gt;</code>.</p>${SNIPPET}`);
  const server = http.createServer(async (req, res) => {
    if (await explain(req, res)) return;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers.host = target.authority;
    delete headers['accept-encoding']; // so HTML arrives as text we can add the icon to
    const t0 = Date.now();
    // Credentials are never read, only noticed: a request that carried any is never offered for replay.
    const credentialed = Object.keys(req.headers).some((k) => /^(authorization|proxy-authorization|cookie)$|auth|token|key|session|csrf/i.test(k));
    if (headers.origin) headers.origin = target.origin;
    if (headers.referer) headers.referer = String(headers.referer).replace(publicOrigin, target.origin);
    const up = http.request({ host: target.host, port: target.port, method: req.method, path: req.url, headers }, (r) => {
      // Observation only: method, path, status and time. Never headers or bodies.
      if (observe) res.once('finish', () => { try { observe({ method: req.method, url: req.url, status: r.statusCode, ms: Date.now() - t0, t: Date.now(), credentialed, replayUrl: `http://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}${req.url}` }); } catch { /* observing must never affect the response */ } });
      const out = {};
      for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k)) out[k] = v;
      if (out.location) out.location = String(out.location).replace(target.origin, publicOrigin).replace(`http://localhost:${target.port}`, publicOrigin);
      const html = /text\/html/i.test(String(r.headers['content-type'] || '')) && !/attachment/i.test(String(r.headers['content-disposition'] || ''));
      if (!html || req.method === 'HEAD') { res.writeHead(r.statusCode, out); r.pipe(res); return; }
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const body = Buffer.from(injectWidget(Buffer.concat(chunks).toString('utf8')));
        delete out['content-length']; delete out.etag;
        res.writeHead(r.statusCode, { ...out, 'content-length': body.length, 'cache-control': 'no-store' });
        res.end(body);
      });
    });
    up.on('error', (e) => { if (!res.headersSent) down(res, e.code || e.message); else res.destroy(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    if (String(req.url).startsWith('/explain')) return socket.destroy();
    const up = net.connect(target.port, target.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        lines.push(`${k}: ${k.toLowerCase() === 'host' ? target.authority : k.toLowerCase() === 'origin' ? target.origin : req.rawHeaders[i + 1]}`);
      }
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  return server;
}

const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

/** The key's own shape says which provider it is: sk-or- OpenRouter, sk-ant- Anthropic, AIza Google Gemini, sk- OpenAI. */
export function providerForKey(key) {
  if (/^sk-or-/.test(key)) return { provider: 'openai-compatible', name: 'OpenRouter', env: 'EXPLAIN_API_KEY', baseUrl: OPENROUTER_URL, model: 'anthropic/claude-sonnet-4.5' };
  if (/^sk-ant-/.test(key)) return { provider: 'anthropic', name: 'Anthropic Claude', env: 'ANTHROPIC_API_KEY' };
  if (/^AIza/.test(key)) return { provider: 'gemini', name: 'Google Gemini', env: 'GEMINI_API_KEY' };
  if (/^sk-/.test(key)) return { provider: 'openai', name: 'OpenAI', env: 'OPENAI_API_KEY' };
  return null;
}

/** The only setup mikiwame asks for: provider, model and key (Enter skips). Already configured, or not a terminal: no question. */
export async function askForKey({ root, log, input = process.stdin, output = process.stdout, env = process.env }) {
  // An OpenRouter key saved by an older version under OPENAI_API_KEY would be sent to OpenAI: move it.
  if (/^sk-or-/.test(env.OPENAI_API_KEY || '') && !env.EXPLAIN_API_KEY) { env.EXPLAIN_API_KEY = env.OPENAI_API_KEY; delete env.OPENAI_API_KEY; env.EXPLAIN_PROVIDER = 'openai-compatible'; }
  // A saved OpenRouter key: a project .env may not set a remote base URL, so supply OpenRouter's own here.
  if (/^sk-or-/.test(env.EXPLAIN_API_KEY || '') && !env.EXPLAIN_BASE_URL) {
    env.EXPLAIN_BASE_URL = OPENROUTER_URL;
    env.EXPLAIN_PROVIDER ||= 'openai-compatible';
    env.EXPLAIN_PROVIDER_NAME ||= 'OpenRouter';
    if (!env.EXPLAIN_MODEL) env.EXPLAIN_MODEL = 'anthropic/claude-sonnet-4.5';
  }
  const have = detectProviders(env);
  if (have.configured) return { configured: true, llm: have.llm };
  if (!(input?.isTTY && output?.isTTY)) return { configured: false, llm: null };
  try {
    return await chooseProvider({ root, log, input, output, env });
  } catch (e) {
    if (e?.code === 'INTERRUPTED') { log('\n  Skipped. Add a key later: npx mikiwame provider'); return { configured: false, llm: null }; }
    throw e;
  }
}

// What the setup menu offers. `prefix` is how that provider's keys start (a typo check, not a secret).
const CHOICES = [
  { id: 'anthropic', name: 'Anthropic Claude', provider: 'anthropic', env: 'ANTHROPIC_API_KEY', prefix: /^sk-ant-/, hint: 'sk-ant-…', list: 'anthropic',
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'] },
  { id: 'openai', name: 'OpenAI', provider: 'openai', env: 'OPENAI_API_KEY', prefix: /^sk-(?!or-|ant-)/, hint: 'sk-…', list: 'openai',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1'] },
  { id: 'gemini', name: 'Google Gemini', provider: 'gemini', env: 'GEMINI_API_KEY', prefix: /^(AIza|AQ\.)/, hint: 'AIza… or AQ.…', list: 'gemini',
    models: ['gemini-flash-latest', 'gemini-pro-latest'] },
  { id: 'openrouter', name: 'OpenRouter (many models, one key)', provider: 'openai-compatible', env: 'EXPLAIN_API_KEY', prefix: /^sk-or-/, hint: 'sk-or-…',
    baseUrl: OPENROUTER_URL, label: 'OpenRouter', list: 'openrouter',
    models: ['openrouter/auto', 'anthropic/claude-sonnet-4.5', 'openai/gpt-4o-mini', 'google/gemini-2.5-flash', 'deepseek/deepseek-chat', 'meta-llama/llama-3.3-70b-instruct:free'] },
  { id: 'custom', name: 'Custom endpoint (Ollama, LM Studio, Groq, DeepSeek, your own…)', provider: 'openai-compatible', env: 'EXPLAIN_API_KEY', custom: true, models: [] },
];

/** Provider keys by shape: a key that is plainly another provider's is refused; an unfamiliar shape is let through (providers change key formats). */
function keyProblem(c, key) {
  if (c.prefix.test(key)) return null;
  const other = CHOICES.find((o) => o !== c && o.prefix && o.prefix.test(key));
  if (other) return `That looks like a ${other.name.split(' (')[0]} key, not a ${c.name.split(' (')[0]} key.`;
  if (key.length < 20 || /\s/.test(key)) return 'That is too short to be an API key.';
  return null;
}

/** The provider's own current model list (so the menu is never out of date). [] on any failure: the built-in list is used. */
export async function fetchModels(c, key, baseUrl, fetchFn = globalThis.fetch) {
  const get = async (url, headers) => {
    const r = await fetchFn(url, { headers, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };
  try {
    if (c.list === 'gemini') {
      const j = await get('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { 'x-goog-api-key': key });
      return (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => String(m.name).replace(/^models\//, ''))
        .filter((id) => /^gemini-/.test(id) && !/embedding|tts|image|live|audio|robotics|computer-use|aqa|learnlm|customtools|-\d{3}$/.test(id))
        .sort().reverse();
    }
    if (c.list === 'openai') {
      const j = await get('https://api.openai.com/v1/models', { authorization: `Bearer ${key}` });
      return (j.data || []).filter((m) => /^(gpt-|o\d)/.test(m.id) && !/audio|realtime|transcribe|tts|image|search|embed|moderation|instruct|codex|\d{4}-\d{2}-\d{2}$/.test(m.id))
        .sort((x, y) => (y.created || 0) - (x.created || 0)).map((m) => m.id);
    }
    if (c.list === 'anthropic') {
      const j = await get('https://api.anthropic.com/v1/models?limit=50', { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
      return (j.data || []).map((m) => m.id);
    }
    if (c.list === 'openrouter' || (c.custom && baseUrl)) {
      const j = await get(`${(baseUrl || OPENROUTER_URL).replace(/\/+$/, '')}/models`, key ? { authorization: `Bearer ${key}` } : {});
      return (j.data || []).map((m) => m.id).filter(Boolean);
    }
  } catch { /* offline, or the provider refused the list: fall back */ }
  return [];
}

/** Model menu: a number picks from the list; typing text uses it as a model id, or searches the provider's full list. */
async function pickModel(ask, log, name, shown, all) {
  for (;;) {
    log(`\n  Model for ${name}:`);
    shown.forEach((m, i) => log(`    ${i + 1}) ${m}${i === 0 ? '  (recommended)' : ''}`));
    log('  Press Enter for the first one, type a number, or type any model id / a word to search (e.g. "gemini 3", "llama").');
    const a = (await ask('  Model: ')).trim();
    if (!a) return shown[0];
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= shown.length) return shown[n - 1];
    if (all.includes(a)) return a;
    const words = a.toLowerCase().split(/[\s/_-]+/).filter(Boolean);
    const hits = all.filter((id) => words.every((w) => id.toLowerCase().includes(w))).slice(0, 12);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) { shown = hits; continue; }
    if (!all.length || /[-./:]/.test(a)) return a; // no list to check against: trust the typed id
    log(`  No model matches "${a}".`);
  }
}

async function chooseProvider({ root, log, input, output, env }) {
  const ask = (q) => askPlainLine(q, { input, output });
  const skip = () => { log('  Skipped. Add one later: npx mikiwame provider'); return { configured: false, llm: null }; };
  log('');
  log('  AI answers need a model. Pick a provider (everything else works without one):');
  CHOICES.forEach((c, i) => log(`    ${i + 1}) ${c.name}`));
  let ci = null;
  for (let i = 0; i < 3 && ci === null; i++) {
    const a = (await ask('  Choose [1-5] (Enter = skip): ')).trim();
    if (!a) return skip();
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= CHOICES.length) ci = n - 1;
  }
  if (ci === null) return skip();
  const c = CHOICES[ci];
  const pname = c.label || c.name.split(' (')[0];

  let baseUrl = c.baseUrl || null;
  if (c.custom) {
    baseUrl = (await ask('  Base URL (e.g. http://localhost:11434/v1): ')).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) { log('  That is not an http(s) URL. Skipped.'); return { configured: false, llm: null }; }
  }

  let key = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    // Tolerate a pasted `ANTHROPIC_API_KEY=...`, `export ...`, surrounding quotes or a "Bearer " prefix.
    key = (await readMaskedLine(`  Paste your ${c.custom ? 'API key (Enter if none needed)' : 'key'} (hidden): `, { input, output }))
      .trim().replace(/^(export\s+)?[A-Z_]*API_KEY\s*=\s*/i, '').replace(/^Bearer\s+/i, '').replace(/^["']|["']$/g, '').trim();
    if (c.custom) break;
    if (!key) return skip();
    const problem = keyProblem(c, key);
    if (!problem) break;
    log(`  ${problem} (${key.length} characters, starts "${key.slice(0, 3)}"). Try again, or press Enter to skip.`);
    key = '';
  }
  if (!key && !c.custom) return skip();

  log('  Checking which models your key can use…');
  const all = await fetchModels(c, key, baseUrl);
  let model;
  if (all.length) model = await pickModel(ask, log, pname, c.list === 'openrouter' ? [...new Set([...c.models, ...all])].slice(0, c.models.length) : all.slice(0, 8), all);
  else if (c.models.length) model = await pickModel(ask, log, pname, c.models, []);
  else model = (await ask('  Model id (e.g. llama3.2): ')).trim();
  if (!model) { log('  A model id is needed. Skipped.'); return { configured: false, llm: null }; }

  const updates = { EXPLAIN_PROVIDER: c.provider, EXPLAIN_MODEL: model, ...(key ? { [c.env]: key } : {}), ...(c.label ? { EXPLAIN_PROVIDER_NAME: c.label } : {}) };
  Object.assign(env, updates);
  let note = '';
  if (baseUrl) {
    env.EXPLAIN_BASE_URL = baseUrl;
    // A project .env may only hold a base URL on this computer; a remote one lives in memory for this run.
    if (isLocalBaseUrl(baseUrl)) updates.EXPLAIN_BASE_URL = baseUrl;
    else if (!c.baseUrl) note = `  Note: for next time set EXPLAIN_BASE_URL=${baseUrl} in your own environment (a project .env cannot hold a remote URL).`;
  }
  saveEnvFile(join(root, '.env'), updates);
  log(`\n  \u2713 Using ${pname} · ${model}. Saved to .env (git-ignored).${note ? `\n${note}` : ''}`);
  return { configured: true, llm: llmFromEnv(env) };
}

function detectRunCommand(root) {
  try { const s = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts || {}; return s.dev ? 'npm run dev' : s.start ? 'npm start' : null; } catch { return null; }
}

// ---------------------------------------------------------------- live debugging

const NODE_COMMANDS = new Set(['node', 'nodemon', 'ts-node', 'ts-node-dev', 'tsx', 'npm', 'npx', 'yarn', 'pnpm', 'next', 'vite', 'nuxt', 'nuxi', 'remix', 'astro', 'webpack', 'react-scripts', 'cross-env', 'dotenv', 'env']);
const OTHER_RUNTIMES = new Set(['dotnet', 'python', 'python3', 'py', 'java', 'mvn', 'mvnw', 'gradle', 'gradlew', 'go', 'cargo', 'ruby', 'rails', 'bundle', 'php', 'composer', 'flask', 'uvicorn', 'gunicorn', 'django-admin', 'bun', 'deno']);

/** `"C:\\tools\\npm.cmd" run dev` -> `npm` (the program a start command begins with). */
export function commandProgram(run) {
  const first = String(run || '').trim().replace(/^(\w+=\S*\s+)+/, '').match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
  const word = first ? first[1] || first[2] || first[3] : '';
  return basename(word.replace(/\\/g, '/')).toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, '');
}

/** 'node' (the program itself), 'wrapper' (npm, yarn, nodemon ...: Node processes start below it), 'other' (not Node) or 'unknown'. */
export function classifyCommand(run) {
  const p = commandProgram(run);
  if (p === 'node') return 'node';
  if (NODE_COMMANDS.has(p)) return 'wrapper';
  if (OTHER_RUNTIMES.has(p)) return 'other';
  return 'unknown';
}

/** Adds `flag` to NODE_OPTIONS without losing what the user already set. If they already enabled an inspector, theirs is left alone. */
export function mergeNodeOptions(existing, flag) {
  const have = String(existing || '').trim();
  if (/(^|\s)--inspect(-brk|-wait)?(=|\s|$)/.test(have)) return { value: have, own: true };
  return { value: have ? `${have} ${flag}` : flag, own: false };
}

const freePort = () => new Promise((ok, fail) => { const s = net.createServer(); s.once('error', fail); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

/**
 * Decides how live debugging is switched on. Pure apart from picking a free port.
 * @returns {Promise<{mode: 'off'|'direct'|'wrapped'|'attach'|'unavailable', env?: object, port?: number, line: string}>}
 */
export async function planLiveDebugging({ run, debug = true, inspectPort, env = process.env } = {}) {
  if (!debug) return { mode: 'off', line: 'Live debugging is off (--no-debug).' };
  if (inspectPort !== undefined) return { mode: 'attach', port: inspectPort, line: `Live debugging is on: attached to the Node inspector on 127.0.0.1:${inspectPort}.` };
  if (!run) return { mode: 'unavailable', line: 'Live debugging: to watch a failing request, start the app through mikiwame (mikiwame start -- npm run dev) or pass --inspect-port <n> for an app already running with --inspect.' };
  const kind = classifyCommand(run);
  if (kind === 'other' || kind === 'unknown') return { mode: 'unavailable', line: `Live debugging: ${kind === 'other' ? 'this does not look like a Node app' : 'mikiwame cannot tell that this is a Node app'}, so static planning works but live watching is Node-only for now.` };
  const own = mergeNodeOptions(env.NODE_OPTIONS, '--inspect');
  if (own.own) { const m = /--inspect(?:-brk|-wait)?=(?:[^\s:]*:)?(\d+)/.exec(own.value); return { mode: 'attach', port: m ? Number(m[1]) : 9229, line: `Live debugging is on: using the Node inspector you already enabled in NODE_OPTIONS (port ${m ? m[1] : 9229}).` }; }
  if (kind === 'node') {
    const port = await freePort();
    return { mode: 'direct', port, env: { NODE_OPTIONS: mergeNodeOptions(env.NODE_OPTIONS, `--inspect=127.0.0.1:${port}`).value }, line: `Live debugging is on: a failed request is watched on its next retry (Node inspector, this computer only, port ${port}).` };
  }
  // npm, yarn, nodemon ...: several Node processes start, and they would fight over one fixed port. Each takes its own free port
  // (`:0`) and announces it on stderr; the autopilot tries them until one has the route's code loaded.
  return { mode: 'wrapped', env: { NODE_OPTIONS: mergeNodeOptions(env.NODE_OPTIONS, '--inspect=127.0.0.1:0').value }, line: 'Live debugging is on: a failed request is watched on its next retry (Node inspector, this computer only).' };
}

/** Stops the app and everything it started (a shell on Windows does not pass the signal on). */
function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill();
  } catch { /* gone */ }
}

const INSPECTOR_NOISE = /^(Debugger listening on ws:|For help, see: https:\/\/nodejs\.org\/en\/docs\/inspector|Debugger attached\.|Waiting for the debugger to disconnect)/;

/** Line-wise filter for a child's stderr: learns inspector ports, hides the inspector's own banner, passes the rest on. */
function teeStderr(child, { onPort, onOutput, quiet }) {
  let pending = '';
  const line = (l) => {
    const m = /Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(l);
    if (m) onPort(Number(m[1]));
    if (INSPECTOR_NOISE.test(l.trim())) return;
    onOutput?.('stderr', `${l}\n`);
    if (!quiet) process.stderr.write(`${l}\n`);
  };
  child.stderr.on('data', (d) => { pending += d; const parts = pending.split(/\r?\n/); pending = parts.pop(); parts.forEach(line); });
  child.stderr.on('end', () => { if (pending) line(pending); pending = ''; });
}

function indexReader(indexPath) {
  let cached = null; let mtime = 0;
  return () => {
    try { const m = statSync(indexPath).mtimeMs; if (m !== mtime || !cached) { cached = JSON.parse(readFileSync(indexPath, 'utf8')); mtime = m; } } catch { /* keep the last good index */ }
    return cached;
  };
}

const replayGet = (url) => new Promise((ok, fail) => {
  const u = new URL(url);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) return fail(new Error('Replay only talks to this computer.'));
  // A GET with no credentials of any kind: the same request a logged-out visitor would make.
  const r = http.request({ host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port, path: `${u.pathname}${u.search}`, method: 'GET', headers: { host: u.host } }, (res) => { res.resume(); res.on('end', () => ok({ status: res.statusCode })); });
  r.setTimeout(15_000, () => r.destroy(new Error('The replay timed out.')));
  r.on('error', fail);
  r.end();
});

export async function cmdStart({ dir = '.', app, port = 4500, run, log = console.log, debug = true, inspectPort, failOn = 500, windowMs, manualPoints, onOutput, quietChild = false, engineClient }) {
  const root = resolve(dir);
  const target = parseTarget(app || '3000');
  const indexPath = join(root, '.explain', 'index.json');
  if (!existsSync(indexPath)) {
    log('  Reading your project (it stays on this computer)…');
    cmdInit({ dir: root, log: () => {}, port });
    await cmdKnowledgeBuild({ dir: root, log: () => {} });
    log('  \u2713 Done');
  }
  ensureGitignore(root, ['.env']); // an API key saved below must never be committed
  const ob = await askForKey({ root, log });

  // Live debugging: the inspector ports to watch, the store the watch writes to, and the autopilot that uses both.
  const live = await planLiveDebugging({ run, debug, inspectPort });
  const ports = live.port ? [live.port] : [];
  const getIndex = indexReader(indexPath);
  const traceStore = openTraceStore({ path: defaultTracePath(indexPath), hashes: () => getIndex()?.hashes, warn: (m) => log(`  ${m}`) });
  const autopilot = createAutopilot({
    root, getIndex, store: traceStore, ports: () => [...ports].reverse(), log, replayGet, manualPoints, ...(windowMs ? { windowMs } : {}), ...(engineClient !== undefined ? { client: engineClient } : {}),
    disabledReason: live.mode === 'off' ? 'Live debugging is off.' : 'Live watching is Node-only for now; static planning still works (mikiwame debug --route).',
  });
  const explain = createExplainHandler({ indexPath, root, dev: 'open', traceStore, autopilot });
  const publicOrigin = `http://localhost:${port}`;
  const observe = (r) => autopilot.onResponse({ method: r.method, path: r.url, status: r.status, ms: r.ms, t: r.t, failure: r.status >= failOn, replayUrl: r.credentialed ? null : r.replayUrl });
  const server = createAppProxy({ target, explain, publicOrigin, observe });
  server.on('close', () => { autopilot.stop(); explain.close(); killTree(child); });
  await new Promise((ok, fail) => {
    server.once('error', (e) => fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Try: npx mikiwame start --port ${port + 1}`) : e));
    server.listen(port, '127.0.0.1', ok);
  });
  const appUp = await new Promise((ok) => { const c = net.connect(target.port, target.host, () => { c.destroy(); ok(true); }); c.on('error', () => ok(false)); });
  let child = null;
  if (run) {
    const pipeOut = !!onOutput || quietChild;
    child = spawn(run, { cwd: root, shell: true, stdio: ['inherit', pipeOut ? 'pipe' : 'inherit', pipeOut || live.mode === 'wrapped' ? 'pipe' : 'inherit'], env: { ...process.env, ...(live.env || {}), PORT: String(target.port) } });
    if (child.stdout) child.stdout.on('data', (d) => { onOutput?.('stdout', String(d)); if (!quietChild) process.stdout.write(d); });
    if (child.stderr) teeStderr(child, { onPort: (p) => { if (!ports.includes(p)) ports.push(p); }, onOutput, quiet: quietChild });
    child.on('exit', (c) => log(`Your app stopped (exit ${c}).`));
  }
  log('');
  log(`  \u2713 Ready${ob.configured ? `    ${ob.llm.providerName || ob.llm.provider}` : '    (no AI key: everything except AI answers works. Add one with: npx mikiwame provider)'}`);
  log('');
  log(`  Open    ${publicOrigin}${run ? '' : `    (your app on port ${target.port})`}`);
  if (!run && !appUp) log(`  Your app is not running on port ${target.port} yet. Start it${detectRunCommand(root) ? `: ${detectRunCommand(root)}` : ''}`);
  log(`  ${live.line}`);
  log('  Stop    Ctrl+C        Help    npx mikiwame help');
  const stop = () => { server.close(); setTimeout(() => process.exit(0), 300).unref(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.autopilot = autopilot; server.live = live; server.inspectorPorts = ports; server.traceStore = traceStore;
  return server;
}
