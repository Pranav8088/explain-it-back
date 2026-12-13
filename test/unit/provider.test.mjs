// AI provider reliability: time limits, cancellation, safe retries, malformed/empty/truncated answers,
// clear errors, and settings that cannot work. Everything runs against a fake provider; no paid API is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LLMError, ask, defaultTimeoutMs } from '../../src/llm.js';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler, llmFromEnv, llmProblem } from '../../server/explain-server.js';
import { cmdDoctor } from '../../cli/commands.js';

const SHOP = join(import.meta.dirname, '../../demo/shop');
const ok = (content, finish = 'stop') => ({ status: 200, json: { choices: [{ message: { content }, finish_reason: finish }] } });

/** A fake OpenAI-compatible server; `script(n, req)` decides the n-th response (or 'hang' / 'close'). */
async function fakeProvider(script) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const n = seen.length;
      const entry = { body: body && JSON.parse(body), closedEarly: false };
      seen.push(entry);
      res.on('close', () => { if (!res.writableEnded) entry.closedEarly = true; });
      const r = script(n, entry);
      if (r === 'hang') return;
      if (r.raw !== undefined) return res.writeHead(r.status, { 'content-type': 'text/plain' }).end(r.raw);
      res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers || {}) }).end(JSON.stringify(r.json));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    seen,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}
const base = (p) => ({ provider: 'openai', baseUrl: p.baseUrl, model: 'm', system: 's', messages: [{ role: 'user', content: 'q' }] });
const rejectsWith = (p, code, re) => assert.rejects(p, (e) => e instanceof LLMError && e.code === code && (!re || re.test(e.message)));

test('a provider that never answers times out with a clear message, and is not retried', async () => {
  const p = await fakeProvider(() => 'hang');
  try {
    const t = Date.now();
    await rejectsWith(ask({ ...base(p), timeoutMs: 300 }), 'timeout', /did not answer within 0 s|did not answer within/);
    assert.ok(Date.now() - t < 3000);
    assert.equal(p.seen.length, 1, 'a timed-out request may have been processed: never sent twice');
  } finally { p.close(); }
});

test('a call can be cancelled', async () => {
  const p = await fakeProvider(() => 'hang');
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 100);
    await rejectsWith(ask({ ...base(p), signal: ctrl.signal, timeoutMs: 5000 }), 'cancelled');
  } finally { p.close(); }
});

test('retries only when the provider says it did no work (429/503/529), honouring Retry-After', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const busy = await fakeProvider((n) => (n < 2 ? { status: 529, json: { error: { message: 'overloaded' } }, headers: { 'retry-after': '2' } } : ok('fine')));
  try {
    assert.equal(await ask({ ...base(busy), sleep }), 'fine');
    assert.equal(busy.seen.length, 3);
    assert.deepEqual(waits, [2000, 2000]);
  } finally { busy.close(); }

  for (const status of [500, 502, 504, 400]) {
    const p = await fakeProvider(() => ({ status, json: { error: { message: `status ${status}` } } }));
    try {
      await rejectsWith(ask({ ...base(p), sleep }), 'http', new RegExp(`\\(${status}\\)`));
      assert.equal(p.seen.length, 1, `${status} is not retried`);
    } finally { p.close(); }
  }

  const longWait = await fakeProvider(() => ({ status: 429, json: { error: { message: 'slow down' } }, headers: { 'retry-after': '120' } }));
  try {
    await rejectsWith(ask({ ...base(longWait), sleep }), 'http', /429.*slow down.*busy or rate limiting/);
    assert.equal(longWait.seen.length, 1, 'a long Retry-After is reported, not waited out');
  } finally { longWait.close(); }
});

test('malformed and empty responses are errors, never an empty explanation', async () => {
  const cases = [
    [{ status: 200, raw: '<html>gateway</html>' }, 'bad_response', /not valid JSON/],
    [{ status: 200, json: { error: { message: 'model is loading' } } }, 'bad_response', /model is loading/],
    [{ status: 200, json: { choices: [] } }, 'bad_response', /no choices/],
    [ok(''), 'empty', /empty answer/],
    [ok('   \n'), 'empty', /empty answer/],
    [ok('', 'length'), 'empty', /token limit before writing/],
  ];
  for (const [response, code, re] of cases) {
    const p = await fakeProvider(() => response);
    try { await rejectsWith(ask(base(p)), code, re); } finally { p.close(); }
  }
});

test('an answer cut off by the token limit says so; it is not passed off as complete', async () => {
  const p = await fakeProvider(() => ok('Step 1: the click handler calls', 'length'));
  try {
    const text = await ask({ ...base(p), maxTokens: 300 });
    assert.match(text, /^Step 1: the click handler calls\n\n\[This answer was cut off: it reached the 300-token limit, so it is incomplete\./);
  } finally { p.close(); }
  const anthropic = async (url, init) => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'partial' }], stop_reason: 'max_tokens' }) });
  assert.match(await ask({ provider: 'anthropic', apiKey: 'k', system: 's', messages: [], fetchImpl: anthropic, maxTokens: 50 }), /partial\n\n\[This answer was cut off/);
});

test('unreachable provider, bad key and unknown model give errors that say what to fix', async () => {
  const closed = await fakeProvider(() => ok('x'));
  const url = closed.baseUrl;
  closed.close();
  await new Promise((r) => setTimeout(r, 50));
  await rejectsWith(ask({ provider: 'openai', baseUrl: url, model: 'm', system: 's', messages: [] }), 'network', /Cannot reach the AI provider at 127\.0\.0\.1:\d+: ECONNREFUSED/);

  const p = await fakeProvider((n) => (n === 0 ? { status: 401, json: { error: { message: 'invalid key' } } } : { status: 404, json: { error: { message: 'model "nope" not found' } } }));
  try {
    await rejectsWith(ask(base(p)), 'http', /401.*invalid key.*Check the API key/);
    await rejectsWith(ask({ ...base(p), model: 'nope' }), 'http', /404.*Check the model name \("nope", set with EXPLAIN_MODEL\)/);
  } finally { p.close(); }
});

test('OpenAI gets max_completion_tokens; OpenAI-compatible servers keep max_tokens', async () => {
  let body;
  const fetchImpl = async (url, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ok('x').json }; };
  await ask({ provider: 'openai', apiKey: 'k', system: 's', messages: [], fetchImpl, maxTokens: 77 });
  assert.equal(body.max_completion_tokens, 77);
  assert.equal(body.max_tokens, undefined);
  await ask({ provider: 'openai', baseUrl: 'http://localhost:11434/v1', system: 's', messages: [], fetchImpl, maxTokens: 77 });
  assert.equal(body.max_tokens, 77);
  assert.equal(defaultTimeoutMs('http://localhost:11434/v1'), 600_000, 'local models get a long time limit');
  assert.equal(defaultTimeoutMs(undefined), 120_000);
  assert.equal(llmFromEnv({ OPENAI_BASE_URL: 'http://x/v1', EXPLAIN_TIMEOUT_MS: '9000' }).timeoutMs, 9000);
});

test('provider settings that cannot work are named (P16)', () => {
  assert.match(llmProblem(llmFromEnv({ EXPLAIN_PROVIDER: 'anthropic', OPENAI_API_KEY: 'sk-x' })), /ANTHROPIC_API_KEY is not set/);
  assert.match(llmProblem(llmFromEnv({ EXPLAIN_PROVIDER: 'gemini', ANTHROPIC_API_KEY: 'k' })), /GEMINI_API_KEY.*is not set/);
  assert.match(llmProblem(llmFromEnv({ EXPLAIN_PROVIDER: 'unknown-ai', ANTHROPIC_API_KEY: 'k' })), /must be "gemini", "openai", "anthropic", or "openai-compatible"/);
  assert.match(llmProblem(llmFromEnv({ OPENAI_BASE_URL: 'localhost:11434' })), /not a valid URL|http:\/\/ or https:\/\//);
  assert.equal(llmProblem(llmFromEnv({ OPENAI_BASE_URL: 'http://localhost:11434/v1' })), null);
  assert.equal(llmProblem(llmFromEnv({ ANTHROPIC_API_KEY: 'k' })), null);
  assert.equal(llmProblem(llmFromEnv({ GEMINI_API_KEY: 'AIzaTestKey123' })), null);
});

// ---------- through the server ----------

const index = buildIndex(SHOP, { git: false });
async function serve(opts, fn) {
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, knowledge: false, onError: () => {}, ...opts });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/explain`;
  try { await fn(url); } finally { server.closeAllConnections(); server.close(); }
}
const question = JSON.stringify({ messages: [{ role: 'user', content: 'how do I subscribe?' }] });

test('server: a hung provider becomes a 504, an empty answer a 502, a misconfigured one a 503 with the reason', async () => {
  const hung = await fakeProvider(() => 'hang');
  try {
    await serve({ llm: { provider: 'openai', baseUrl: hung.baseUrl, model: 'm', timeoutMs: 300 } }, async (url) => {
      const r = await fetch(`${url}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: question });
      assert.equal(r.status, 504);
      assert.match((await r.json()).error, /timed out/);
    });
  } finally { hung.close(); }

  const empty = await fakeProvider(() => ok(''));
  try {
    await serve({ llm: { provider: 'openai', baseUrl: empty.baseUrl, model: 'm' } }, async (url) => {
      const r = await fetch(`${url}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: question });
      assert.equal(r.status, 502);
      assert.match((await r.json()).error, /empty answer/);
    });
  } finally { empty.close(); }

  await serve({ llm: llmFromEnv({ EXPLAIN_PROVIDER: 'anthropic', OPENAI_API_KEY: 'sk-x' }) }, async (url) => {
    assert.equal((await (await fetch(`${url}/config`)).json()).ai, false, 'config no longer claims a working AI');
    const r = await fetch(`${url}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: question });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /misconfigured.*ANTHROPIC_API_KEY is not set/);
  });
});

test('server: when the browser goes away, its model call is cancelled', async () => {
  const p = await fakeProvider(() => 'hang');
  try {
    await serve({ llm: { provider: 'openai', baseUrl: p.baseUrl, model: 'm', timeoutMs: 10_000 } }, async (url) => {
      const ctrl = new AbortController();
      const pending = fetch(`${url}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: question, signal: ctrl.signal }).catch((e) => e.name);
      for (let i = 0; i < 100 && !p.seen.length; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(p.seen.length, 1, 'the provider was called');
      ctrl.abort();
      assert.equal(await pending, 'AbortError');
      for (let i = 0; i < 100 && !p.seen[0].closedEarly; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(p.seen[0].closedEarly, true, 'the request to the provider was aborted, not left running');
    });
  } finally { p.close(); }
});

test('doctor reports provider settings that cannot work instead of a green check', async () => {
  const d = mkdtempSync(join(tmpdir(), 'eib-doc-'));
  mkdirSync(join(d, '.explain'));
  writeFileSync(join(d, '.explain/index.json'), JSON.stringify(index));
  const saved = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EXPLAIN_BASE_URL', 'EXPLAIN_MODEL']) delete process.env[k];
  process.env.EXPLAIN_PROVIDER = 'anthropic';
  process.env.OPENAI_API_KEY = 'sk-only-openai';
  const logs = [];
  const exit = process.exitCode;
  try {
    await cmdDoctor({ dir: d, log: (m) => logs.push(m) });
    assert.match(logs.join('\n'), /✗ AI provider settings do not work: The provider is Anthropic but ANTHROPIC_API_KEY is not set/);
  } finally {
    process.exitCode = exit;
    process.env = saved;
  }
});
