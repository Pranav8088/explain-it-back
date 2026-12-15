// AI consent: nothing is sent to an external provider without the developer's explicit yes, to THAT provider,
// with a scope they chose; secrets are replaced before anything leaves; revocation is immediate.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { join as j } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { ConsentRequired, consentFileFor, createConsentStore, providerIdentity, summarizePayload } from '../../src/consent.js';
import { redact, registerSensitiveNames } from '../../src/redact.js';

const SHOP = j(import.meta.dirname, '../../demo/shop');
const index = buildIndex(SHOP, { git: false });
const EXTERNAL = { provider: 'openai', apiKey: 'sk-server-only', model: 'm', providerName: 'OpenAI' };
const LOCAL = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama', apiKey: 'x' };

async function app(opts, fn) {
  const calls = [];
  const inner = opts.askFn || (async () => 'An answer.');
  const { askFn: _ignored, ...rest } = opts;
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, knowledge: false, traceDb: false, llm: EXTERNAL, ...rest, askFn: async (o) => { calls.push(o); return inner(o); } });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (path, { method, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method: method || (data ? 'POST' : 'GET'), path: `/explain/${path}`, agent: false, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, json: t ? JSON.parse(t) : null })); });
    req.on('error', reject); req.end(data);
  });
  try { await fn({ call, calls, handler, port }); } finally { server.close(); handler.close(); }
}
const ask = (call, extra = {}, q = 'how does subscribe work?') => call('ask', { body: { lens: 'how', messages: [{ role: 'user', content: q }], ...extra } });
const ID = providerIdentity(EXTERNAL).id;
const grant = (call, scope) => call('consent/grant', { body: { scope, provider: ID, confirm: true } });

// ---------- the store ----------
test('store: scopes, spending, persistence, local providers, revocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-consent-'));
  const ext = providerIdentity(EXTERNAL);
  const s = createConsentStore({ dir });
  assert.deepEqual(s.status(ext), { required: true, granted: false, scope: null, grantedAt: null });
  assert.throws(() => s.authorize(ext), (e) => e instanceof ConsentRequired && e.status === 428 && /Nothing has been sent/.test(e.message));
  assert.equal(s.status(providerIdentity(LOCAL)).required, false, 'a model on this machine needs no consent');
  assert.equal(s.authorize(providerIdentity(LOCAL)).via, 'local');
  const once = s.grant(ext, 'once');
  assert.equal(s.authorize(ext, { ticket: once.ticket }).via, 'once');
  assert.equal(s.authorize(ext, { ticket: once.ticket }).via, 'once', 'valid for the whole request (repair call included)');
  s.spend(once.ticket);
  assert.throws(() => s.authorize(ext, { ticket: once.ticket }), ConsentRequired);
  assert.throws(() => s.authorize(ext, { ticket: 'forged' }), ConsentRequired);
  s.grant(ext, 'session');
  assert.equal(s.authorize(ext).via, 'session');
  assert.equal(existsSync(consentFileFor(dir)), false, 'session consent is never written to disk');
  assert.equal(createConsentStore({ dir }).status(ext).granted, false, 'and a new process does not have it');
  s.grant(ext, 'project');
  assert.equal(JSON.parse(readFileSync(consentFileFor(dir), 'utf8')).grants[0].id, ext.id);
  assert.equal(createConsentStore({ dir }).authorize(ext).via, 'project', 'project consent survives a restart');
  const other = providerIdentity({ provider: 'anthropic', model: 'x' });
  assert.throws(() => s.authorize(other), ConsentRequired, 'consent for one provider is not consent for another');
  assert.equal(s.revoke(ext).revoked >= 2, true);
  assert.throws(() => s.authorize(ext), ConsentRequired);
  assert.equal(createConsentStore({ dir }).status(ext).granted, false, 'revocation is persisted');
  assert.throws(() => s.grant(ext, 'forever'), /scope must be one of/);
});

test('providerIdentity: who would receive the data', () => {
  assert.equal(providerIdentity({ provider: 'anthropic' }).host, 'api.anthropic.com');
  assert.equal(providerIdentity({ provider: 'openai-compatible', baseUrl: 'https://llm.corp.example:8443/v1' }).host, 'llm.corp.example:8443');
  assert.equal(providerIdentity({ provider: 'openai-compatible', baseUrl: 'https://llm.corp.example/v1' }).local, false);
  assert.equal(providerIdentity({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' }).local, true);
});

// ---------- through the server ----------
test('no consent: every kind of model request is refused with 428 and nothing is sent', () => app({}, async ({ call, calls }) => {
  const r = await ask(call);
  assert.equal(r.status, 428);
  assert.equal(r.json.kind, 'consent_required');
  assert.match(r.json.error, /OpenAI \(api\.openai\.com\)/);
  assert.equal((await call('overview', { body: {} })).status, 428);
  assert.equal((await ask(call, { lens: 'bugs' })).status, 428);
  assert.equal((await ask(call, { lens: 'quiz' })).status, 428);
  assert.equal(calls.length, 0, 'the provider was never contacted');
}));

test('opening the project, loading config and polling are not consent and send nothing', () => app({}, async ({ call, calls }) => {
  const cfg = await call('config');
  assert.deepEqual([cfg.json.readiness.consent.enforced, cfg.json.readiness.consent.status.granted], [true, false]);
  assert.equal(cfg.json.readiness.consent.provider.host, 'api.openai.com');
  await call('trace/list'); await call('trace/coverage'); await call('source?file=public/app.js&line=1');
  assert.equal((await call('consent')).json.status.granted, false);
  assert.equal(calls.length, 0);
}));

test('preview shows exactly what would be sent (redacted), the provider, and sends nothing', () => app({}, async ({ call, calls }) => {
  const q = [
    'It fails with password=hunter2-hunter2 and Authorization: Bearer abcDEF12345',
    'Cookie: sid=topsecretsession; theme=dark',
    'db: postgres://admin:s3cr3tpw@db.internal:5432/app',
    `token ${'eyJhbGciOiJIUzI1NiJ9'}.${'eyJzdWIiOiIxMjM0NTY3ODkwIn0'}.${'abcdefghijklmnopqrstuv'}`,
    'api_key: sk-ant-api03-' + 'z'.repeat(40),
  ].join('\n');
  const r = await call('consent/preview', { body: { lens: 'how', messages: [{ role: 'user', content: q }] } });
  assert.equal(r.status, 200);
  const p = r.json.preview;
  assert.deepEqual([p.provider.name, p.provider.host, p.provider.local], ['OpenAI', 'api.openai.com', false]);
  assert.match(p.disclosure, /will be sent to OpenAI at api\.openai\.com/);
  assert.match(p.disclosure, /never includes: your API keys/i);
  assert.ok(p.secretsReplaced >= 4, `secrets replaced: ${p.secretsReplaced}`);
  assert.ok(p.characters > 100 && p.conversationMessages === 1);
  assert.ok(p.files.length >= 1, 'the files whose code is included are listed');
  const wire = JSON.stringify(p.payload);
  for (const leak of ['hunter2', 'abcDEF12345', 'topsecretsession', 's3cr3tpw', 'eyJzdWIiOiIx', 'zzzzzzzz']) assert.equal(wire.includes(leak), false, `${leak} must not be in what would be sent`);
  assert.match(wire, /\[REDACTED\]/);
  assert.equal(calls.length, 0, 'previewing is not sending');
  const o = await call('consent/preview', { body: { target: 'overview' } });
  assert.equal(o.status, 200);
  assert.match(o.json.preview.payload.system, /architecture overview/);
  assert.equal(calls.length, 0);
}));

test('grant needs an explicit confirmation naming the provider; scopes work as described', () => app({}, async ({ call, calls }) => {
  assert.equal((await call('consent/grant', { body: { scope: 'session', provider: ID } })).status, 400, 'no confirm: no consent');
  assert.equal((await call('consent/grant', { body: { scope: 'session', provider: 'anthropic|api.anthropic.com', confirm: true } })).status, 409, 'consent for a different provider');
  assert.equal((await call('consent/grant', { body: { scope: 'forever', provider: ID, confirm: true } })).status, 400);
  assert.equal(calls.length, 0);
  // once: one question
  const t = (await grant(call, 'once')).json.ticket;
  assert.equal((await ask(call, { consentTicket: t })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal((await ask(call, { consentTicket: t })).status, 428, 'the ticket was spent by the first question');
  assert.equal((await ask(call)).status, 428);
  // session: every question until the server stops
  assert.equal((await grant(call, 'session')).json.status.scope, 'session');
  assert.equal((await ask(call)).status, 200);
  assert.equal((await ask(call, {}, 'and the cart?')).status, 200);
  assert.equal(calls.length, 3);
}));

test('project consent persists in .explain/consent.json and survives a restart; revoking removes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-proj-'));
  mkdirSync(join(dir, '.explain'));
  const indexPath = join(dir, '.explain', 'index.json');
  (await import('node:fs')).writeFileSync(indexPath, JSON.stringify(index));
  await app({ index: undefined, indexPath }, async ({ call }) => { assert.equal((await grant(call, 'project')).json.status.scope, 'project'); });
  assert.ok(existsSync(consentFileFor(join(dir, '.explain'))), 'kept in the developer\'s home folder');
  assert.equal(existsSync(join(dir, '.explain', 'consent.json')), false, 'and never inside the project');
  await app({ index: undefined, indexPath }, async ({ call, calls }) => {
    assert.equal((await call('consent')).json.status.granted, true, 'the new process knows');
    assert.equal((await ask(call)).status, 200);
    assert.equal((await call('consent/revoke', { body: { provider: ID } })).json.status.granted, false);
    assert.equal((await ask(call)).status, 428);
    assert.equal(calls.length, 1, 'nothing was sent after revocation');
  });
  await app({ index: undefined, indexPath }, async ({ call }) => { assert.equal((await call('consent')).json.status.granted, false, 'and it stays revoked after a restart'); });
});

test('revocation is immediate, even for the second model call inside a running request', () => {
  let revoke; let n = 0;
  return app({ askFn: async () => { n++; if (n === 1) { await revoke(); return 'It is defined in `server/ghost.js:4` and `server/none.js:9`.'; } return 'unreachable'; } }, async ({ call, calls }) => {
    await grant(call, 'session');
    revoke = () => call('consent/revoke', { body: { provider: ID } });
    const r = await ask(call);
    assert.equal(r.status, 200, 'the first call was already authorised and completes');
    assert.equal(calls.length, 1, 'the gate\'s repair call (a second model request) was NOT sent after revocation');
    assert.equal(r.json.evidence.gate.status, 'sanitized', 'the answer was still checked and cleaned, without another model call');
    assert.equal((await ask(call)).status, 428);
  });
});

test('provider failure does not spend or alter consent; the developer gets the provider error, not a crash', () => app({ askFn: async () => { throw Object.assign(new Error('boom: sk-ant-api03-' + 'q'.repeat(40)), { status: 503 }); } }, async ({ call, calls }) => {
  await grant(call, 'session');
  const r = await ask(call);
  assert.equal(r.status, 502);
  assert.doesNotMatch(JSON.stringify(r.json), /qqqqqqqq/, 'the provider error is redacted too');
  assert.equal((await call('consent')).json.status.granted, true, 'a provider failure does not revoke consent');
  assert.equal(calls.length, 1);
}));

test('cancelling the browser request cancels the provider call', () => {
  let sawAbort = false;
  return app({ askFn: ({ signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => { sawAbort = true; reject(Object.assign(new Error('cancelled'), { code: 'cancelled' })); }); }) }, async ({ call, port }) => {
    await grant(call, 'session');
    const data = JSON.stringify({ lens: 'how', messages: [{ role: 'user', content: 'q' }] });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/explain/ask', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } });
    req.on('error', () => {});
    req.end(data);
    await new Promise((r) => setTimeout(r, 150));
    req.destroy();
    for (let i = 0; i < 40 && !sawAbort; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(sawAbort, true);
  });
});

test('a provider on this machine needs no consent; a host-supplied gateway is its own responsibility unless enforcement is requested', async () => {
  await app({ llm: LOCAL }, async ({ call, calls }) => {
    const cfg = (await call('config')).json.readiness.consent;
    assert.deepEqual([cfg.provider.local, cfg.status.required, cfg.status.granted], [true, false, true]);
    assert.equal((await ask(call)).status, 200);
    assert.equal(calls.length, 1);
  });
  await app({ llm: null }, async ({ call, calls }) => { assert.equal((await ask(call)).status, 200, 'host gateway: not enforced by default'); assert.equal(calls.length, 1); });
  await app({ llm: null, consentRequired: true }, async ({ call, calls }) => { assert.equal((await ask(call)).status, 428); assert.equal(calls.length, 0); });
});

test('consent routes need developer access like everything else', () => app({}, async ({ call }) => {
  for (const [p, body] of [['consent'], ['consent/preview', {}], ['consent/grant', { scope: 'session', provider: ID, confirm: true }], ['consent/revoke', {}]]) {
    const r = await call(p, { body, headers: { host: 'attacker.example' } });
    assert.equal(r.status, 403, p);
  }
  assert.equal((await call('consent')).json.status.granted, false, 'and the foreign grant did nothing');
}));

test('summarizePayload counts what is in a request', () => {
  const s = summarizePayload({ system: '<code file="a.js" x>\n</code>\n<doc file="d.md">\n[R1] step · FAILED boom\nsee b.js:12', messages: [{ role: 'user', content: 'q' }] }, 3);
  assert.deepEqual([s.sourceBlocks, s.docSections, s.recordedSteps, s.failedSteps, s.conversationMessages, s.secretsReplaced], [1, 1, 1, 1, 1, 3]);
  assert.deepEqual(s.files.sort(), ['a.js', 'b.js', 'd.md']);
});

// ---------- redaction categories ----------
test('redaction before transmission: passwords, API keys, JWTs, cookies, authorization headers, connection strings, custom fields', () => {
  registerSensitiveNames(['customerPin', 'ssn'], { replace: true });
  try {
    const cases = {
      password: ['const password = "correct-horse-battery";', 'correct-horse'],
      'api key': ['api_key: sk-proj-' + 'A1b2C3d4'.repeat(5), 'A1b2C3d4A1b2'],
      'anthropic key': ['ANTHROPIC_API_KEY=sk-ant-api03-' + 'x9'.repeat(20), 'x9x9x9x9'],
      jwt: ['t = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"', 'eyJzdWIi'],
      cookie: ['Cookie: sessionid=abc123def456; csrftoken=zzz999', 'abc123def456'],
      'set-cookie': ['Set-Cookie: auth=SuperSecretValue123; HttpOnly', 'SuperSecretValue123'],
      'bearer header': ['Authorization: Bearer abcdefghijklmnop12345', 'abcdefghijklmnop12345'],
      'short authorization': ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
      'postgres url': ['DATABASE_URL=postgres://app:Sup3rS3cret@db.prod:5432/x', 'Sup3rS3cret'],
      'mongo url': ['mongodb+srv://u:Passw0rdXYZ@cluster0.mongodb.net/db', 'Passw0rdXYZ'],
      'aws key': ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
      'github token': ['gh' + 'p_' + 'a'.repeat(36), 'aaaaaaaaaa'],
      'private key': ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA'],
      'custom field': ['const customerPin = "4815";', '4815'],
      'custom field in json': ['{"ssn": 123456789, "name": "Ana"}', '123456789'],
      'custom field in env': ['SSN=078-05-1120', '078-05-1120'],
    };
    for (const [name, [input, secret]] of Object.entries(cases)) {
      const out = redact(input);
      assert.equal(out.includes(secret), false, `${name}: "${secret}" survived: ${out}`);
      assert.match(out, /REDACTED/, name);
      assert.equal(redact(out), out, `${name}: idempotent`);
      assert.equal(out.split('\n').length, input.split('\n').length, `${name}: line numbers must not move`);
    }
    for (const fine of ['const total = price * qty;', 'headers.authorization = `Bearer ${token}`', 'function tokenize(s) {}', 'Cookie policy: we use cookies.', 'const url = "https://example.com/a?page=2";']) assert.equal(redact(fine), fine, `ordinary text unchanged: ${fine}`);
  } finally { registerSensitiveNames([], { replace: true }); }
});

// ---------- command line ----------
test('CLI: nothing is sent without consent; project consent, --yes-send and revocation behave', async () => {
  const { assertCliConsent, cmdConsent, setCliSendOnce } = await import('../../cli/commands.js');
  const dir = mkdtempSync(join(tmpdir(), 'eib-cli-consent-'));
  const ext = { provider: 'openai', apiKey: 'k', model: 'm' };
  const saved = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_BASE_URL', 'EXPLAIN_PROVIDER', 'EXPLAIN_BASE_URL']) delete process.env[k];
  process.env.OPENAI_API_KEY = 'sk-test-key-for-cli-consent-test-0000';
  try {
    const out = [];
    const indexPath = join(dir, 'index.json');
    assert.throws(() => assertCliConsent(ext, { dir }), (e) => /Nothing was sent/.test(e.message) && /--yes-send/.test(e.message) && /mikiwame consent grant/.test(e.message) && /api\.openai\.com/.test(e.message));
    assert.equal(assertCliConsent({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' }, { dir }).local, true, 'a local model needs none');
    setCliSendOnce(true);
    assert.doesNotThrow(() => assertCliConsent(ext, { dir }), '--yes-send covers this command');
    setCliSendOnce(false);
    assert.throws(() => assertCliConsent(ext, { dir }), /Nothing was sent/, 'and only that command');
    cmdConsent({ sub: 'status', indexPath, log: (m) => out.push(m) });
    assert.match(out.join('\n'), /NOT granted/);
    assert.throws(() => cmdConsent({ sub: 'grant', indexPath, scope: 'session' }), /only project consent/);
    cmdConsent({ sub: 'grant', indexPath, log: (m) => out.push(m) });
    assert.doesNotThrow(() => assertCliConsent(ext, { dir }));
    cmdConsent({ sub: 'revoke', indexPath, log: (m) => out.push(m) });
    assert.throws(() => assertCliConsent(ext, { dir }), /Nothing was sent/, 'revoked');
    assert.throws(() => cmdConsent({ sub: 'bogus', indexPath }), /Usage/);
  } finally { process.env = saved; }
});
