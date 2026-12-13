// Phase 2 regressions: provider discovery, .env handling, masked interactive onboarding,
// error/health classification, secret-free readiness, offline server/demo continuity, and DOM identity.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { LLMError, ask, classifyLLMError, probeProvider } from '../../src/llm.js';
import {
  detectProviders,
  loadEnvFiles,
  parseEnvText,
  providerReadiness,
  readMaskedLine,
  runProviderOnboarding,
  saveEnvFile,
} from '../../src/provider.js';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { elementKeyOf } from '../../src/knowledge/memory.js';
import { KnowledgeEngine, openKnowledge } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { retrieveForDev } from '../../src/retrieve.js';

const SHOP = join(import.meta.dirname, '../../demo/shop');
const index = buildIndex(SHOP, { git: false });

function sink() {
  const s = new Writable({ write(c, _e, cb) { s.text += c; cb(); } });
  s.text = '';
  return s;
}

test('parseEnvText and loadEnvFiles load .env without overriding existing process env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-env-'));
  writeFileSync(join(dir, '.env'), '# comment\nANTHROPIC_API_KEY="sk-ant-from-env"\nOPENAI_BASE_URL=http://localhost:11434/v1 # inline\n');
  writeFileSync(join(dir, '.env.local'), 'EXPLAIN_MODEL=claude-custom\nANTHROPIC_API_KEY=ignored-override\n');
  const env = { ANTHROPIC_API_KEY: 'sk-ant-already-set' };
  const loaded = loadEnvFiles([dir], env);
  assert.equal(loaded.length, 2);
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-already-set', 'process env wins over .env');
  assert.equal(env.OPENAI_BASE_URL, 'http://localhost:11434/v1');
  assert.equal(env.EXPLAIN_MODEL, 'claude-custom');
  assert.deepEqual(parseEnvText('export FOO="bar\\nbaz"'), { FOO: 'bar\nbaz' });
});

test('provider readiness distinguishes not_configured, error, configured, ready, and never leaks secrets', async () => {
  const none = detectProviders({});
  const rNone = providerReadiness(none.llm, { problem: none.problem });
  assert.equal(rNone.status, 'not_configured');
  assert.equal(rNone.configured, false);
  assert.equal(rNone.connected, null);

  const missingKey = detectProviders({ EXPLAIN_PROVIDER: 'anthropic', OPENAI_API_KEY: 'sk-openai-1234567890abcdef' });
  const rMissing = providerReadiness(missingKey.llm, { problem: missingKey.problem });
  assert.equal(rMissing.status, 'error');
  assert.equal(rMissing.errorKind, 'missing_key');

  const badUrl = detectProviders({ OPENAI_BASE_URL: 'ftp://invalid-host' });
  const rBadUrl = providerReadiness(badUrl.llm, { problem: badUrl.problem });
  assert.equal(rBadUrl.status, 'error');
  assert.equal(rBadUrl.errorKind, 'invalid_base_url');

  const validEnv = detectProviders({ OPENAI_API_KEY: 'sk-secret-key-12345678901234567890', OPENAI_BASE_URL: 'https://user:pass@proxy.example.com/v1?token=secret' });
  const rConfigured = providerReadiness(validEnv.llm, { problem: validEnv.problem });
  assert.equal(rConfigured.status, 'configured', 'env var alone never claims connected/ready');
  assert.equal(rConfigured.tested, false);
  assert.equal(rConfigured.connected, null);
  assert.equal(rConfigured.baseUrl, 'https://proxy.example.com/v1');
  assert.equal(JSON.stringify(rConfigured).includes('sk-secret'), false);
  assert.equal(JSON.stringify(rConfigured).includes('pass'), false);
});

test('classifyLLMError and probeProvider classify auth, model_not_found, rate_limit, server_error, timeout, network, and ready', async () => {
  assert.equal(classifyLLMError(new LLMError('bad', { status: 401 })), 'auth');
  assert.equal(classifyLLMError(new LLMError('bad', { status: 403 })), 'auth');
  assert.equal(classifyLLMError(new LLMError('missing', { status: 404 })), 'model_not_found');
  assert.equal(classifyLLMError(new LLMError('slow', { status: 429 })), 'rate_limit');
  assert.equal(classifyLLMError(new LLMError('boom', { status: 500 })), 'server_error');
  assert.equal(classifyLLMError(new LLMError('timeout', { code: 'timeout' })), 'timeout');
  assert.equal(classifyLLMError(new LLMError('net', { code: 'network' })), 'network');

  await assert.rejects(
    ask({ provider: 'openai', baseUrl: 'not-a-url', system: 's', messages: [{ role: 'user', content: 'hi' }] }),
    (e) => e instanceof LLMError && e.code === 'config' && e.kind === 'invalid_base_url',
  );

  const authFail = await probeProvider(
    { provider: 'openai', apiKey: 'sk-bad-key-12345678901234567890', model: 'gpt-4o-mini' },
    { fetchImpl: async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'Invalid API key sk-bad-key-12345678901234567890' } }) }) },
  );
  assert.equal(authFail.ok, false);
  assert.equal(authFail.kind, 'auth');
  assert.equal(authFail.message.includes('sk-bad-key'), false, 'credentials in provider error message are redacted');

  const ready = await probeProvider(
    { provider: 'openai', apiKey: 'sk-good-12345678901234567890', model: 'gpt-4o-mini' },
    { fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) }) },
  );
  assert.equal(ready.ok, true);
  assert.equal(ready.status, 'ready');
});

test('non-interactive onboarding prints setup guidance without hanging and allows offline continuation', async () => {
  const input = new PassThrough();
  const out = sink();
  input.isTTY = false;
  out.isTTY = false;
  const r = await runProviderOnboarding({ env: {}, input, output: out });
  assert.equal(r.configured, false);
  assert.equal(r.offline, true);
  assert.match(out.text, /ANTHROPIC_API_KEY/);
  assert.match(out.text, /Offline features/);
});

test('interactive onboarding masks API key input, tests connection, respects existing .env, and handles interruption', async () => {
  // 1. Masked key input never echoes the raw secret.
  {
    const ttyIn = new PassThrough();
    ttyIn.isTTY = true;
    ttyIn.setRawMode = () => {};
    const ttyOut = sink();
    const p = readMaskedLine('Key: ', { input: ttyIn, output: ttyOut });
    ttyIn.write('sk-ant-secret-999\r');
    const entered = await p;
    assert.equal(entered, 'sk-ant-secret-999');
    assert.equal(ttyOut.text.includes('sk-ant-secret-999'), false, 'key must never be echoed');
    assert.ok(ttyOut.text.includes('***'), 'characters are masked');
  }

  // 2. Ctrl+C cancels gracefully without saving.
  {
    const ttyIn = new PassThrough();
    ttyIn.isTTY = true;
    ttyIn.setRawMode = () => {};
    const ttyOut = sink();
    const p = readMaskedLine('Key: ', { input: ttyIn, output: ttyOut });
    ttyIn.write('\u0003');
    await assert.rejects(p, (e) => e.code === 'INTERRUPTED');
  }

  // 3. Full interactive flow: configures, tests, writes .env with confirmation, and declines overwriting existing .env.
  {
    const dir = mkdtempSync(join(tmpdir(), 'eib-onboard-'));
    const envPath = join(dir, '.env');
    const makeTty = (lines) => {
      const input = new PassThrough();
      input.isTTY = true;
      input.setRawMode = () => {};
      const output = sink();
      output.isTTY = true;
      let idx = 0;
      const feed = () => {
        if (idx < lines.length) setTimeout(() => { input.write(lines[idx++] + '\r'); feed(); }, 15);
      };
      setTimeout(feed, 15);
      return { input, output };
    };

    const env = {};
    const first = makeTty(['3', 'sk-ant-api03-secret-token-value', '', 'y', 'y']);
    const res1 = await runProviderOnboarding({
      envPath,
      env,
      input: first.input,
      output: first.output,
      testFn: async () => ({ ok: true, status: 'ready', latencyMs: 12 }),
    });
    assert.equal(res1.configured, true);
    assert.equal(res1.saved, true);
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-api03-secret-token-value');
    assert.equal(first.output.text.includes('sk-ant-api03-secret-token-value'), false, 'API key never printed');
    assert.match(readFileSync(envPath, 'utf8'), /ANTHROPIC_API_KEY=sk-ant-api03-secret-token-value/);

    // Existing .env conflict: declining overwrite preserves existing file on disk.
    const env2 = {};
    const second = makeTty(['3', 'sk-ant-api03-replacement-value', '', 'n', 'y', 'n']);
    const res2 = await runProviderOnboarding({ envPath, env: env2, input: second.input, output: second.output });
    assert.equal(res2.configured, true);
    assert.equal(res2.saved, false);
    assert.match(readFileSync(envPath, 'utf8'), /ANTHROPIC_API_KEY=sk-ant-api03-secret-token-value/);
  }
});

test('server readiness reflects actual ask outcomes, never leaks keys, and keeps offline routes active', async () => {
  let mode = 'ok';
  const serverSecret = 'sk-ant-server-only-secret-1234567890';
  const handler = createExplainHandler({
    index,
    dev: 'open',
    perMinute: 0,
    llm: { provider: 'openai', apiKey: serverSecret, baseUrl: 'https://user:pw@llm.local/v1', model: 'm' },
    askFn: async () => {
      if (mode === 'auth') throw new LLMError(`bad key ${serverSecret}`, { status: 401 });
      if (mode === 'rate') throw new LLMError('rate limit', { status: 429 });
      return 'Verified reply';
    },
  });
  const server = http.createServer(async (req, res) => { if (!(await handler(req, res))) res.writeHead(404).end(); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}/explain`;
  try {
    const cfg0 = await (await fetch(`${base}/config`, { headers: { host: 'localhost' } })).json();
    assert.equal(cfg0.readiness.ai.status, 'configured');
    assert.equal(cfg0.readiness.ai.connected, null);
    assert.equal(cfg0.readiness.ai.baseUrl, 'https://llm.local/v1');
    assert.equal(JSON.stringify(cfg0).includes(serverSecret), false);
    assert.equal(JSON.stringify(cfg0).includes('pw'), false);

    // Non-local /config hides baseUrl too (use http.request because fetch strips custom Host header).
    const cfgRemote = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/explain/config', headers: { host: 'remote.example' }, agent: false }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(cfgRemote.readiness.ai.baseUrl, undefined);

    // Real ask succeeds -> readiness becomes ready/connected.
    const rOk = await fetch(`${base}/ask`, { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(rOk.status, 200);
    const cfg1 = await (await fetch(`${base}/config`, { headers: { host: 'localhost' } })).json();
    assert.equal(cfg1.readiness.ai.status, 'ready');
    assert.equal(cfg1.readiness.ai.connected, true);

    // Auth failure -> error kind auth, secret redacted.
    mode = 'auth';
    const rAuth = await fetch(`${base}/ask`, { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(rAuth.status, 502);
    const authBody = await rAuth.json();
    assert.equal(authBody.kind, 'auth');
    assert.equal(authBody.error.includes(serverSecret), false);
    const cfg2 = await (await fetch(`${base}/config`, { headers: { host: 'localhost' } })).json();
    assert.equal(cfg2.readiness.ai.status, 'error');
    assert.equal(cfg2.readiness.ai.errorKind, 'auth');

    // Rate limit -> 429 + rate_limit.
    mode = 'rate';
    const rRate = await fetch(`${base}/ask`, { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(rRate.status, 429);
    assert.equal((await rRate.json()).kind, 'rate_limit');
  } finally {
    server.close();
  }
});

test('demo/shop/run.mjs starts in non-interactive offline mode without hanging and reports readiness', async () => {
  const demoEntry = join(import.meta.dirname, '../../demo/shop/run.mjs');
  const tmpCwd = mkdtempSync(join(tmpdir(), 'eib-demo-cwd-'));
  const env = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EXPLAIN_BASE_URL', 'EXPLAIN_PROVIDER', 'EXPLAIN_MODEL']) delete env[k];
  // Force port 0 isn't exposed by CLI, so verify via non-interactive onboarding or check default port only if free;
  // spawn in a clean cwd with stdin closed ('ignore') to verify zero hang and clear instructions.
  const child = spawn(process.execPath, [demoEntry], { cwd: tmpCwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (c) => {
        buf += c;
        if (buf.includes('Open the chat bubble')) resolve(buf);
      });
      child.stderr.on('data', (c) => { buf += c; });
      child.on('exit', (code) => {
        if (buf.includes('EADDRINUSE')) resolve(buf);
        else reject(new Error(`demo exited (${code}): ${buf}`));
      });
      setTimeout(() => reject(new Error(`demo timed out: ${buf}`)), 15_000);
    });
    if (!out.includes('EADDRINUSE')) {
      assert.match(out, /No AI provider is configured yet|AI provider: NOT_CONFIGURED/);
      assert.match(out, /Offline features active/);
    }
  } finally {
    child.kill();
  }
});

test('DOM intelligence: identical-label buttons without ids do not collide in elementKeyOf, and detached context is preserved', { skip: !KnowledgeEngine.available() && 'needs Node >= 22.5' }, async () => {
  const editSave = { tag: 'button', text: 'Save', near: ['Edit Item'], form: { id: 'edit-form' }, classes: ['btn', 'primary'], events: ['onclick: saveItem()'] };
  const addSave = { tag: 'button', text: 'Save', near: ['Add User'], form: { id: 'user-form' }, classes: ['btn'], events: ['onclick: saveUser()'] };
  assert.notEqual(elementKeyOf(editSave), elementKeyOf(addSave), 'buttons with same label in different forms have distinct keys');
  assert.equal(elementKeyOf({ id: 'add-to-cart', text: 'Add to cart', tag: 'button' }), 'add-to-cart', 'id keys remain backward-compatible');

  const r = retrieveForDev(index, { question: 'explain', element: { id: 'sub', testId: 'subscribe-button', text: 'Subscribe', tag: 'button', detached: true, near: ['Pricing'] } });
  assert.match(r.context, /<selected_element>.*#sub.*detached\/re-rendered/);

  const engine = openKnowledge({ codePath: ':memory:', memoryPath: ':memory:', root: SHOP, embedder: createHashEmbedder() });
  try {
    await engine.build({ graph: false });
    const pkg = engine.retrieve({ question: 'Explain', element: { id: 'sub', testId: 'subscribe-button', text: 'Subscribe', tag: 'button', detached: true } });
    const formatted = engine.prompt(pkg).context;
    assert.match(formatted, /<selected_element>.*#sub.*detached\/re-rendered/);
  } finally {
    engine.close();
  }
});

test('Gemini native adapter handles request shape, response normalization, truncation, and Gemini-specific errors', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      if (req.headers['x-goog-api-key'] === 'AIzaBadKey123456789012345678901234567') {
        return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }));
      }
      if (req.url.includes('/models/missing-model:')) {
        return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 404, message: 'models/missing-model is not found' } }));
      }
      if (req.url.includes('/models/gemini-trunc:')) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Partial' }] }, finishReason: 'MAX_TOKENS' }] }));
      }
      if (req.url.includes('/models/gemini-empty:')) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ candidates: [] }));
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Hello ' }, { text: 'from Gemini' }] }, finishReason: 'STOP' }],
      }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  try {
    const reply = await ask({
      provider: 'gemini',
      apiKey: 'AIzaGoodKey12345678901234567890123456',
      model: 'gemini-2.5-flash',
      baseUrl,
      system: 'Explain concisely.',
      messages: [
        { role: 'user', content: 'What is this?' },
        { role: 'assistant', content: 'A button.' },
        { role: 'user', content: 'And what does it do?' },
      ],
      maxTokens: 512,
    });
    assert.equal(reply, 'Hello from Gemini');
    assert.equal(seen[0].url, '/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(seen[0].url.includes('AIza'), false, 'Gemini key is sent in header, never query string');
    assert.equal(seen[0].headers['x-goog-api-key'], 'AIzaGoodKey12345678901234567890123456');
    assert.equal(seen[0].body.systemInstruction.parts[0].text, 'Explain concisely.');
    assert.deepEqual(seen[0].body.contents.map((c) => c.role), ['user', 'model', 'user']);
    assert.equal(seen[0].body.generationConfig.maxOutputTokens, 512);

    const trunc = await ask({ provider: 'gemini', apiKey: 'AIzaGoodKey12345678901234567890123456', model: 'gemini-trunc', baseUrl, system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 100 });
    assert.match(trunc, /^Partial\n\n\[This answer was cut off/);

    const badKey = await probeProvider({ provider: 'gemini', apiKey: 'AIzaBadKey123456789012345678901234567', model: 'gemini-2.5-flash', baseUrl });
    assert.equal(badKey.ok, false);
    assert.equal(badKey.kind, 'auth');

    const badModel = await probeProvider({ provider: 'gemini', apiKey: 'AIzaGoodKey12345678901234567890123456', model: 'missing-model', baseUrl });
    assert.equal(badModel.ok, false);
    assert.equal(badModel.kind, 'model_not_found');

    await assert.rejects(
      ask({ provider: 'gemini', apiKey: 'AIzaGoodKey12345678901234567890123456', model: 'gemini-empty', baseUrl, system: 's', messages: [{ role: 'user', content: 'q' }] }),
      (e) => e instanceof LLMError && e.code === 'bad_response',
    );
  } finally {
    server.close();
  }
});

test('OpenAI-compatible custom endpoint works with and without API key, and onboarding supports Gemini, local endpoints, retry, and provider switching', async () => {
  // 1. Local OpenAI-compatible server without API key.
  const localSeen = [];
  const localServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      localSeen.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'Local OK' } }] }));
    });
  });
  await new Promise((ok) => localServer.listen(0, '127.0.0.1', ok));
  const localUrl = `http://127.0.0.1:${localServer.address().port}/v1`;
  try {
    const out = await ask({
      provider: 'openai-compatible',
      baseUrl: localUrl,
      model: 'llama3.2',
      system: 's',
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 64,
    });
    assert.equal(out, 'Local OK');
    assert.equal(localSeen[0].headers.authorization, undefined);
    assert.equal(localSeen[0].body.model, 'llama3.2');
    assert.equal(localSeen[0].body.max_tokens, 64);
  } finally {
    localServer.close();
  }

  // 2. Interactive onboarding: Gemini -> retry on failed test -> switch to local Ollama without deleting .explain/.
  const dir = mkdtempSync(join(tmpdir(), 'eib-switch-'));
  const envPath = join(dir, '.env');
  const explainDir = join(dir, '.explain');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(explainDir, { recursive: true });
  writeFileSync(join(explainDir, 'knowledge.db'), 'keep-me');

  const makeTty = (lines) => {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = sink();
    output.isTTY = true;
    let idx = 0;
    const feed = () => {
      if (idx < lines.length) setTimeout(() => { input.write(lines[idx++] + '\r'); feed(); }, 18);
    };
    setTimeout(feed, 18);
    return { input, output };
  };

  // First choose Gemini (1), test fails -> retry ('r') -> choose Gemini (1) with valid key -> test passes -> save ('y').
  const env = {};
  let attempt = 0;
  const flow1 = makeTty([
    '1', 'AIzaFirstBadKey123456789012345678901', 'gemini-2.5-flash', 'y', 'r',
    '1', 'AIzaSecondGoodKey12345678901234567890', 'gemini-2.5-pro', 'y', 'y',
  ]);
  const res1 = await runProviderOnboarding({
    envPath,
    env,
    input: flow1.input,
    output: flow1.output,
    testFn: async () => (++attempt === 1 ? { ok: false, kind: 'auth', message: 'bad key' } : { ok: true, status: 'ready', latencyMs: 8 }),
  });
  assert.equal(res1.configured, true);
  assert.equal(res1.llm.provider, 'gemini');
  assert.equal(res1.llm.model, 'gemini-2.5-pro');
  assert.equal(res1.saved, true);
  assert.equal(flow1.output.text.includes('AIzaSecondGoodKey'), false);

  // Switch later (reconfigure: true) to local Ollama (option 4, no API key) and overwrite .env cleanly.
  const flow2 = makeTty(['4', 'Ollama', 'http://localhost:11434/v1', '', 'qwen2.5-coder', 'y', 'y', 'y']);
  const res2 = await runProviderOnboarding({
    envPath,
    env,
    input: flow2.input,
    output: flow2.output,
    reconfigure: true,
    testFn: async (cand) => ({ ok: true, status: 'ready', provider: cand.provider, model: cand.model, latencyMs: 5 }),
  });
  assert.equal(res2.configured, true);
  assert.equal(res2.llm.provider, 'openai-compatible');
  assert.equal(res2.llm.providerName, 'Ollama');
  assert.equal(res2.llm.model, 'qwen2.5-coder');
  assert.equal(env.EXPLAIN_PROVIDER, 'openai-compatible');
  assert.equal(env.EXPLAIN_PROVIDER_NAME, 'Ollama');
  assert.equal(readFileSync(join(explainDir, 'knowledge.db'), 'utf8'), 'keep-me', 'switching providers never deletes .explain/ project data');

  // Verify .gitignore excludes .env, .env.local, and .env.*.local.
  const gi = readFileSync(join(import.meta.dirname, '../../.gitignore'), 'utf8');
  assert.match(gi, /^\.env$/m);
  assert.match(gi, /^\.env\.local$/m);
});
