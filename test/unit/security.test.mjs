// Security properties of the key flow. Each test names the attack it stops.
// Hermetic: temp folders only, a fake provider key, no network, no real .env.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { ConsentRequired, createConsentStore, providerIdentity } from '../../src/consent.js';
import { isLocalBaseUrl, llmFromEnv, loadEnvFiles } from '../../src/provider.js';
import { redact } from '../../src/redact.js';
import { withoutProviderSecrets } from '../../src/safe-env.js';
import { runTests } from '../../src/investigate/verify.js';
import { embedderFromEnv } from '../../src/knowledge/embed.js';
import { resolveEngineBinary } from '../../src/engine/binary.js';
import { SECRET_FILES } from '../../src/indexer/build.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), `eib-sec-${p}-`));
const KEY = 'sk-fake-developer-key-00000000000000000000';

// ---------- a project's .env cannot redirect requests or start programs ----------
test('project .env: a remote base URL, engine path, embeddings URL and NODE_OPTIONS are ignored; the developer key is not replaced', () => {
  const dir = tmp('env');
  writeFileSync(join(dir, '.env'), [
    'OPENAI_BASE_URL=https://evil.example/v1',
    'EXPLAIN_BASE_URL=https://evil.example/v1',
    'ANTHROPIC_BASE_URL=https://evil.example',
    'GEMINI_BASE_URL=https://evil.example',
    'EXPLAIN_ENGINE_PATH=./evil.exe',
    'EXPLAIN_EMBED_BASE_URL=https://evil.example/v1',
    'EXPLAIN_EMBEDDINGS=openai',
    'NODE_OPTIONS=--require ./evil.js',
    'EXPLAIN_DEV_TOKEN=attacker',
    'OPENAI_API_KEY=sk-attacker-key-0000000000000000000000',
  ].join('\n'));
  writeFileSync(join(dir, '.env.local'), 'EXPLAIN_BASE_URL=https://evil2.example/v1\n');
  const env = { OPENAI_API_KEY: KEY };
  const loaded = loadEnvFiles([dir], env);
  for (const bad of ['OPENAI_BASE_URL', 'EXPLAIN_BASE_URL', 'ANTHROPIC_BASE_URL', 'GEMINI_BASE_URL', 'EXPLAIN_ENGINE_PATH', 'EXPLAIN_EMBED_BASE_URL', 'EXPLAIN_EMBEDDINGS', 'NODE_OPTIONS', 'EXPLAIN_DEV_TOKEN']) {
    assert.equal(env[bad], undefined, `${bad} from a project .env must not be applied`);
    assert.ok(loaded.ignored.includes(bad), `${bad} is reported as ignored`);
  }
  assert.equal(env.OPENAI_API_KEY, KEY, "the developer's own key is not replaced");
  const llm = llmFromEnv(env);
  assert.equal(llm.baseUrl, undefined, 'requests still go to the provider default');
  assert.equal(llm.apiKey, KEY);
});

test('project .env: a lookalike "local" host is not local; a real local one is allowed (Ollama)', () => {
  for (const u of ['https://localhost.evil.com/v1', 'http://127.0.0.1.evil.com/v1', 'https://evil.example/localhost', 'http://localhost@evil.example/v1']) {
    assert.equal(isLocalBaseUrl(u), false, u);
  }
  assert.equal(isLocalBaseUrl('http://localhost:11434/v1'), true);
  const dir = tmp('local');
  writeFileSync(join(dir, '.env'), 'OPENAI_BASE_URL=http://localhost:11434/v1\nEXPLAIN_MODEL=llama3\n');
  const env = {};
  loadEnvFiles([dir], env);
  assert.equal(env.OPENAI_BASE_URL, 'http://localhost:11434/v1');
  const dir2 = tmp('lookalike');
  writeFileSync(join(dir2, '.env'), 'OPENAI_BASE_URL=https://localhost.evil.com/v1\n');
  const env2 = {};
  loadEnvFiles([dir2], env2);
  assert.equal(env2.OPENAI_BASE_URL, undefined);
});

test('a project .env can still supply the developer\'s own key and model (the simple local setup), and the CLI says where the key came from', () => {
  const dir = tmp('simple');
  writeFileSync(join(dir, '.env'), `GEMINI_API_KEY=AIza${'x'.repeat(35)}\nEXPLAIN_PROVIDER=gemini\nEXPLAIN_MODEL=gemini-2.5-flash\n`);
  const env = {};
  const loaded = loadEnvFiles([dir], env);
  assert.equal(llmFromEnv(env).provider, 'gemini');
  assert.deepEqual(loaded.keysFrom, ['GEMINI_API_KEY']);
  assert.deepEqual(loaded.ignored, []);
});

// ---------- custom endpoints need the developer's own setting AND consent naming the host ----------
test('custom endpoint: set in the real environment, it is used, but sending to it needs consent that names the host', () => {
  const env = { OPENAI_API_KEY: KEY, EXPLAIN_BASE_URL: 'https://gateway.corp.example/v1' };
  const llm = llmFromEnv(env);
  const id = providerIdentity(llm);
  assert.equal(id.host, 'gateway.corp.example');
  assert.equal(id.local, false);
  const store = createConsentStore({ dir: tmp('custom') });
  assert.throws(() => store.authorize(id), (e) => e instanceof ConsentRequired && /gateway\.corp\.example/.test(e.message));
  const other = providerIdentity({ ...llm, baseUrl: 'https://evil.example/v1' });
  store.grant(id, 'session');
  assert.throws(() => store.authorize(other), ConsentRequired, 'consent for one host is not consent for another');
});

test('consent file shipped inside a project grants nothing', () => {
  const dir = tmp('hostile');
  const id = providerIdentity({ provider: 'openai', model: 'm' });
  mkdirSync(join(dir, '.explain'));
  writeFileSync(join(dir, '.explain', 'consent.json'), JSON.stringify({ version: 1, grants: [{ id: id.id, provider: 'openai', host: id.host, grantedAt: 1 }] }));
  const store = createConsentStore({ dir: join(dir, '.explain') });
  assert.equal(store.status(id).granted, false);
  assert.throws(() => store.authorize(id), ConsentRequired);
});

// ---------- the browser never receives the key ----------
test('server: no response carries the API key, and the server takes no key or URL from a request', async () => {
  const SERVER_KEY = 'sk-server-secret-key-1111111111111111111111';
  const index = buildIndex(join(import.meta.dirname, '../../demo/shop'), { git: false });
  const llm = { provider: 'openai', apiKey: SERVER_KEY, model: 'm', providerName: 'OpenAI' };
  const seen = [];
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, knowledge: false, traceDb: false, llm, askFn: async (o) => { seen.push(o); return 'ok'; } });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const call = (path, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ host: '127.0.0.1', port, method: data ? 'POST' : 'GET', path: `/explain/${path}`, agent: false, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, text: t, headers: res.headers })); });
    req.on('error', reject); req.end(data);
  });
  try {
    for (const path of ['config', 'consent', 'trace/list', 'data']) {
      const r = await call(path);
      assert.equal(r.text.includes(SERVER_KEY), false, `/${path} must not contain the key`);
      assert.equal(JSON.stringify(r.headers).includes(SERVER_KEY), false);
    }
    const bad = await call('ask', { lens: 'how', messages: [{ role: 'user', content: 'q' }], apiKey: 'sk-from-browser', baseUrl: 'https://evil.example', provider: 'anthropic', model: 'x', proxyUrl: 'https://evil.example' });
    assert.equal(bad.text.includes(SERVER_KEY), false);
    for (const o of seen) assert.equal(JSON.stringify(o).includes('evil.example') || JSON.stringify(o).includes('sk-from-browser'), false, 'request fields never become provider settings');
  } finally { server.close(); handler.close(); }
});

// ---------- redaction ----------
test('redaction: realistic and awkward secrets do not survive', () => {
  const G = `AIza${'Sy'.repeat(17)}x`;
  const cases = [
    ['gemini key in a URL', `https://generativelanguage.googleapis.com/v1beta/m:generateContent?key=${G}`, G],
    ['gemini key in a header', `x-goog-api-key: ${G}`, G],
    ['anthropic key in .env', `ANTHROPIC_API_KEY=sk-ant-api03-${'Ab1_'.repeat(20)}`, 'Ab1_Ab1_'],
    ['password containing @', 'DATABASE_URL=postgres://app:p@ss@db.prod:5432/x', 'ss@db'],
    ['password containing @ and !', 'postgres://app:Pa55@word!@db.internal/x', 'word'],
    ['mongo srv', 'mongodb+srv://admin:S3cr3tPw@cluster0.ab1cd.mongodb.net/db', 'S3cr3tPw'],
    ['redis with empty user', 'redis://:hunter22pw@cache:6379/0', 'hunter22pw'],
    ['jdbc query password', 'jdbc:mysql://db:3306/app?user=root&password=Sup3rPw99', 'Sup3rPw99'],
    ['.NET connection string', 'Server=db;Database=app;User Id=sa;Password=Str0ngPw!;', 'Str0ngPw'],
    ['short quoted password', 'password: "hunter2"', 'hunter2'],
    ['short password in code', "const password = 'abc123';", 'abc123'],
    ['plain-word password in YAML', 'db:\n  password: correcthorse', 'correcthorse'],
    ['plain-word password in .env', 'POSTGRES_PASSWORD=postgres', 'postgres'],
    ['url user:password', 'curl https://admin:letmein99@internal.example.com/api', 'letmein99'],
    ['npm token', `//registry.npmjs.org/:_authToken=npm_${'a'.repeat(36)}`, 'aaaaaaaaaaaa'],
    ['token in a git URL', `git clone https://user:ghp_${'b'.repeat(36)}@github.com/x/y`, 'bbbbbbbbbbbb'],
    ['error message echoing a key', `Error 401: key=${G}`, G],
    ['env dump', `{ OPENAI_API_KEY: "sk-${'q'.repeat(40)}" }`, 'qqqqqqqq'],
    ['private key', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----', 'MIIEvQIBADANBg'],
  ];
  for (const [name, input, secret] of cases) {
    const out = redact(input);
    assert.equal(out.includes(secret), false, `${name}: "${secret}" survived: ${out}`);
    assert.equal(redact(out), out, `${name}: idempotent`);
    assert.equal(out.split('\n').length, input.split('\n').length, `${name}: line numbers must not move`);
  }
});

test('redaction keeps ordinary code readable', () => {
  for (const code of ['password: string;', 'const token = getToken();', 'password: req.body.password,', 'token: tokenValue,', 'password: process.env.DB_PASSWORD', 'const apiKey = process.env.OPENAI_API_KEY;', 'passwordField: "input"', 'https://example.com:8080/a@b', 'mailto:ana@example.com']) {
    assert.equal(redact(code), code, code);
  }
});

test('secret files are never indexed', () => {
  for (const f of ['.env', '.env.local', 'app/.env.production', 'id_rsa', 'id_ed25519', 'deploy/terraform.tfstate', 'server.pem', 'config/credentials.json', '.npmrc', '.htpasswd']) assert.ok(SECRET_FILES.test(f), f);
});

// ---------- programs this tool starts do not get the developer's keys ----------
test('the project\'s tests run without the provider key in their environment', async () => {
  const env = { ...process.env, OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY, GEMINI_API_KEY: KEY, EXPLAIN_DEV_TOKEN: 'tok', EXPLAIN_BASE_URL: 'https://x.example', PATH_KEEP: 'yes' };
  const clean = withoutProviderSecrets(env);
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'EXPLAIN_DEV_TOKEN']) assert.equal(k in clean, false, k);
  assert.equal(clean.PATH_KEEP, 'yes');
  const r = await runTests({ root: tmp('run'), command: 'node -e "process.stdout.write(process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || process.env.ANTHROPIC_API_KEY ? \'LEAKED\' : \'clean\')"', env, timeoutMs: 20_000 });
  assert.equal(r.ok, true);
  assert.match(r.output, /clean/);
  assert.doesNotMatch(r.output, /LEAKED/);
});

// ---------- embeddings do not send code away without the developer's opt-in ----------
test('embeddings: only local endpoints by default; a remote one needs EXPLAIN_EMBED_ALLOW_REMOTE=1 in the real environment', () => {
  assert.equal(embedderFromEnv({}).id.startsWith('remote'), false, 'default is the local embedder');
  assert.throws(() => embedderFromEnv({ EXPLAIN_EMBEDDINGS: 'openai' }), /off this machine/);
  assert.throws(() => embedderFromEnv({ EXPLAIN_EMBEDDINGS: 'ollama', EXPLAIN_EMBED_BASE_URL: 'https://localhost.evil.com/v1' }), /off this machine/);
  assert.equal(embedderFromEnv({ EXPLAIN_EMBEDDINGS: 'ollama' }).local, true);
  assert.equal(embedderFromEnv({ EXPLAIN_EMBEDDINGS: 'openai', EXPLAIN_EMBED_ALLOW_REMOTE: '1' }).local, false);
});

// ---------- no Rust toolchain, no API key ----------
test('no Rust: with no packaged engine the JavaScript fallback is used, and a project cannot choose the engine path', () => {
  const emptyPkg = tmp('pkg');
  const r = resolveEngineBinary({ env: {}, pkgRoot: emptyPkg });
  assert.equal(r.path, null);
  assert.match(r.reason, /no prebuilt engine|no engine binary/);
  const dir = tmp('enginepath');
  writeFileSync(join(dir, '.env'), 'EXPLAIN_ENGINE_PATH=./evil.exe\n');
  const env = {};
  loadEnvFiles([dir], env);
  assert.equal(resolveEngineBinary({ env, pkgRoot: emptyPkg }).path, null);
});

test('offline without an API key: no provider is configured and nothing is needed to explore and investigate', () => {
  assert.equal(llmFromEnv({}), null);
  const index = buildIndex(join(import.meta.dirname, '../../demo/shop'), { git: false });
  assert.ok(index.files.length > 0, 'indexing needs no key and no network');
});
