// `mikiwame start`: the one command. Indexes the project if needed, asks for an AI key once (or continues without),
// then serves your running app through a small local proxy that adds the chat icon to every HTML page.
// Nothing in your code changes. Open http://localhost:4500 (the proxy) instead of your app's own port.
//
//   mikiwame start                       your app is already running on port 3000
//   mikiwame start --app 5173            ... on another port (or a full URL)
//   mikiwame start -- npm run dev        start your app too, and stop it when you stop mikiwame
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createExplainHandler } from '../server/explain-server.js';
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
export function createAppProxy({ target, explain, publicOrigin }) {
  const down = (res, why) => res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><meta charset="utf-8"><title>App not reachable</title><body style="font:16px system-ui;max-width:40em;margin:3em auto"><h1>Your app is not running on port ${target.port}</h1><p>mikiwame is waiting for it (${why}). Start your app (for example <code>npm run dev</code>), then refresh this page. If it uses another port, restart with <code>mikiwame start --app &lt;port&gt;</code>.</p>${SNIPPET}`);
  const server = http.createServer(async (req, res) => {
    if (await explain(req, res)) return;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers.host = target.authority;
    delete headers['accept-encoding']; // so HTML arrives as text we can add the icon to
    if (headers.origin) headers.origin = target.origin;
    if (headers.referer) headers.referer = String(headers.referer).replace(publicOrigin, target.origin);
    const up = http.request({ host: target.host, port: target.port, method: req.method, path: req.url, headers }, (r) => {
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

export async function cmdStart({ dir = '.', app, port = 4500, run, log = console.log }) {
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
  const explain = createExplainHandler({ indexPath, root, dev: 'open' });
  const publicOrigin = `http://localhost:${port}`;
  const server = createAppProxy({ target, explain, publicOrigin });
  server.on('close', () => explain.close());
  await new Promise((ok, fail) => {
    server.once('error', (e) => fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Try: npx mikiwame start --port ${port + 1}`) : e));
    server.listen(port, '127.0.0.1', ok);
  });
  const appUp = await new Promise((ok) => { const c = net.connect(target.port, target.host, () => { c.destroy(); ok(true); }); c.on('error', () => ok(false)); });
  let child = null;
  if (run) {
    child = spawn(run, { cwd: root, shell: true, stdio: 'inherit', env: { ...process.env, PORT: String(target.port) } });
    child.on('exit', (c) => log(`Your app stopped (exit ${c}).`));
  }
  log('');
  log(`  \u2713 Ready${ob.configured ? `    ${ob.llm.providerName || ob.llm.provider}` : '    (no AI key: everything except AI answers works. Add one with: npx mikiwame provider)'}`);
  log('');
  log(`  Open    ${publicOrigin}${run ? '' : `    (your app on port ${target.port})`}`);
  if (!run && !appUp) log(`  Your app is not running on port ${target.port} yet. Start it${detectRunCommand(root) ? `: ${detectRunCommand(root)}` : ''}`);
  log('  Stop    Ctrl+C        Help    npx mikiwame help');
  const stop = () => { try { child?.kill(); } catch { /* gone */ } server.close(); setTimeout(() => process.exit(0), 300).unref(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return server;
}
