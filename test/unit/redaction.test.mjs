// Secrets never reach an AI provider. These tests look at the bytes a (fake) provider actually receives,
// on every path that sends content: server retrieval, docs, git history, graph labels, bug hunting (code and
// diffs), single-file explanations (and their imports), stdin, the widget's direct mode, and --dry-run output.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REDACTED, redactSecrets } from '../../src/redact.js';
import { ask } from '../../src/llm.js';
import { buildSystemPrompt } from '../../src/context.js';
import { buildIndex } from '../../src/indexer/build.js';
import { mergeGraph } from '../../src/indexer/graphify.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { cmdAsk, cmdBugs } from '../../cli/commands.js';

const CLI = join(import.meta.dirname, '../../cli/explain.js');
// Every planted secret contains "PLANTED"; the test fails if that word reaches the provider.
const LEAK = /PLANTED/;

const S = {
  pemBody1: 'MIIEpAIBAAKCAQEAPLANTEDpemBODYline1abcdefghijklmnopqrstuvwxyz0123456789AB',
  pemBody2: 'PLANTEDpemBODYline2abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP',
  dsn: 'postgres://admin:PLANTEDdsnPw9@db.internal:5432/prod',
  bearer: 'Bearer PLANTEDbearer0123456789abcdef',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJQTEFOVEVEIn0.PLANTEDjwtSIGNATURE0123',
  aws: 'AKIAPLANTEDAWS123456', // AKIA + 16, the real shape
  awsSecret: 'wJalrXUtnFEMI/K7MDENG/PLANTEDawsSecretKey',
  openai: 'sk-proj-PLANTEDopenai0123456789abcdef',
  anthropic: 'sk-ant-api03-PLANTEDanthropic0123456789',
  github: 'ghp_PLANTEDgithub0123456789abcdefghijklmn',
  stripe: 'sk_live_PLANTEDstripe0123456789',
  password: 'PLANTEDpassw0rd!',
  azure: 'PLANTEDazureKey0123456789abcdefghijklmnopqrst==',
};
const pem = `-----BEGIN RSA PRIVATE KEY-----\n${S.pemBody1}\n${S.pemBody2}\n-----END RSA PRIVATE KEY-----`;

// ---------- the redactor itself ----------

test('redactSecrets removes every common credential shape and keeps line numbers', () => {
  const samples = [
    pem,
    `"private_key": "-----BEGIN PRIVATE KEY-----\\n${S.pemBody1}\\n-----END PRIVATE KEY-----\\n"`,
    `const db = pg('${S.dsn}');`,
    `headers: { Authorization: '${S.bearer}' }`,
    `const session = '${S.jwt}';`,
    `AWS_ACCESS_KEY_ID=${S.aws}`,
    `aws_secret_access_key = ${S.awsSecret}`,
    `new OpenAI({ apiKey: '${S.openai}' })`,
    `ANTHROPIC_API_KEY=${S.anthropic}`,
    `GITHUB_TOKEN: ${S.github}`,
    `stripe.setKey("${S.stripe}")`,
    `const dbPassword = "${S.password}";`,
    `  password: ${S.password}`,
    `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=${S.azure};`,
    `https://bucket.s3.amazonaws.com/f?X-Amz-Signature=PLANTEDsig0123456789abcdef`,
    `+${S.pemBody1}`, // a key body line seen in a diff without its BEGIN line
  ];
  for (const s of samples) {
    const { text, count } = redactSecrets(s);
    assert.doesNotMatch(text, LEAK, s);
    assert.ok(count > 0, s);
    assert.equal(text.split('\n').length, s.split('\n').length, `line count kept: ${s}`);
    assert.equal(redactSecrets(text).text, text, 'idempotent');
  }
});

test('redactSecrets leaves ordinary code alone (explanations must stay accurate)', () => {
  for (const code of [
    'const token = generateToken(user);', 'tokenizer = "bert-base-uncased"', 'const password = req.body.password;',
    "const url = 'https://example.com/path?page=2'", "fetch('/api/subscribe')", 'headers.authorization = `Bearer ${token}`',
    'password: string;', 'const passwordInput = document.getElementById("password-field")', 'API_KEY=process.env.API_KEY',
    'max_tokens: 1800,', 'secret: process.env.SESSION_SECRET,', "const label = 'Forgot your password?'",
    'export const TOKEN_HEADER = "x-explain-dev-token";', "password: '********'", 'const apiKey = getApiKey(config);',
    '<input type="password" name="password">', 'def check_password(raw, hashed):', 'if (tokens.length > 8) split();',
  ]) assert.equal(redactSecrets(code).text, code, code);
});

test('redactSecrets stays fast on hostile input', () => {
  const t = Date.now();
  for (const s of ['a'.repeat(400_000), 'x_token_'.repeat(50_000), `k=${'a1'.repeat(200_000)}`, `-----BEGIN PRIVATE KEY-----${'A'.repeat(400_000)}`, `password = "${'x'.repeat(400_000)}`]) redactSecrets(s);
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t}ms`);
});

// ---------- a fake OpenAI-compatible provider that records what it receives ----------

async function fakeProvider() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      bodies.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'fake answer' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { bodies, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

function repo(files, { commitMessage } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'eib-redact-'));
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
  if (commitMessage) {
    const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'pipe' });
    g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', commitMessage);
  }
  return d;
}

function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, EXPLAIN_NO_DOTENV: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(input ?? '');
  });
}

// ---------- server: retrieval, docs, history, graph, old indexes, user messages ----------

test('server -> provider: code, docs, git history, graph labels and user messages arrive redacted', async () => {
  const d = repo({
    'server/db.js': `export function connect() {\n  return pg('${S.dsn}');\n}\n`,
    'server/pay.js': `import { connect } from './db.js';\nexport function charge() {\n  const stripeKey = '${S.stripe}';\n  return connect();\n}\n`,
    'docs/ops.md': `# Operations\n\nDeploy with token ${S.github} and the AWS key ${S.aws}.\n`,
  }, { commitMessage: `rotate the key ${S.openai} for connect` });
  const index = buildIndex(d);
  mergeGraph(index, {
    nodes: [
      { id: 'c', label: 'connect()', file_type: 'code', source_file: 'server/db.js', source_location: 'L1' },
      { id: 'why', label: `Uses ${S.jwt} for the read replica`, file_type: 'rationale', source_file: 'server/db.js', source_location: 'L1' },
      { id: 'cfg', label: `config ${S.anthropic}`, file_type: 'code', source_file: 'cfg.txt', source_location: 'L1' },
    ],
    links: [{ source: 'why', target: 'c', relation: 'rationale_for' }, { source: 'c', target: 'cfg', relation: 'references', confidence: 'INFERRED' }],
  });
  // An index written by an older version (no index-time redaction) must still not leak: the egress gate catches it.
  index.symbols.find((s) => s.name === 'connect').body += `\n// legacy: const apiKey = "${S.password}";`;

  const provider = await fakeProvider();
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, llm: { provider: 'openai', baseUrl: provider.baseUrl, apiKey: 'test-key', model: 'm' } });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/explain/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const dev = await post({ mode: 'dev', lens: 'why', messages: [{ role: 'user', content: `why does connect work this way? my header is ${S.bearer}` }] });
    assert.equal(dev.status, 200);
    const user = await post({ mode: 'user', messages: [{ role: 'user', content: 'how do I deploy?' }], page: { url: 'http://x/', title: 'App', text: `Your session ${S.jwt}` } });
    assert.equal(user.status, 200);
    assert.equal(provider.bodies.length, 2);
    const [devBody] = provider.bodies;
    assert.match(devBody, /connect/, 'the code itself is still there');
    assert.match(devBody, /\[REDACTED\]/);
    for (const body of provider.bodies) assert.doesNotMatch(body, LEAK);
  } finally {
    server.close();
    provider.close();
  }
});

test('a custom askFn (gateway, test double) only ever receives redacted prompts', async () => {
  const seen = [];
  const index = buildIndex(repo({ 'a.js': 'export function a() { return 1; }\n' }), { git: false });
  const handler = createExplainHandler({ index, dev: 'open', perMinute: 0, askFn: async (r) => { seen.push(JSON.stringify(r)); return 'ok'; } });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/explain/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: `debug: ${S.dsn}` }] }) });
    assert.equal(seen.length, 1);
    assert.doesNotMatch(seen[0], LEAK);
  } finally { server.close(); }
});

// ---------- bug hunting: code windows and raw diffs ----------

test('mikiwame bugs: new files, changed lines and raw diffs reach the model redacted', async () => {
  const d = repo({
    'svc.js': 'export function pay(x) {\n  return x;\n}\n',
    'keys.js': `export const KEY = \`${pem}\`;\n`,
  }, { commitMessage: 'init' });
  writeFileSync(join(d, 'svc.js'), `export function pay(x) {\n  const apiKey = "${S.stripe}";\n  const db = '${S.dsn}';\n  return x;\n}\n`);
  // Change only a key body line: the diff hunk shows key material without the BEGIN line.
  writeFileSync(join(d, 'keys.js'), readFileSync(join(d, 'keys.js'), 'utf8').replace(S.pemBody2, S.pemBody2.replace('line2', 'LINE2')));
  writeFileSync(join(d, 'new-config.js'), `export const cfg = {\n  token: '${S.github}',\n  dsn: '${S.dsn}',\n};\nexport function load() { return cfg; }\n`);

  const dry = await cmdBugs({ root: d, dryRun: true });
  assert.match(dry, /<diff>/);
  assert.match(dry, /\[REDACTED\]/);
  assert.doesNotMatch(dry, LEAK, '--dry-run shows exactly what would be sent');

  const sent = [];
  await cmdBugs({ root: d, askFn: async (r) => { sent.push(JSON.stringify(r)); return 'No bugs found in the code shown.'; } });
  assert.ok(sent.length >= 1);
  for (const s of sent) assert.doesNotMatch(s, LEAK);
});

// ---------- CLI: single file + imports, stdin, ask --dry-run ----------

test('explain <file>: the file and its imports reach a local OpenAI-compatible model redacted (and OPENAI_BASE_URL is honoured)', async () => {
  const d = repo({
    'main.js': `import { KEY } from './keys.js';\nexport const stripe = '${S.stripe}';\nexport function go() { return KEY; }\n`,
    'keys.js': `export const KEY = \`${pem}\`;\nexport const db = '${S.dsn}';\n`,
  });
  const provider = await fakeProvider();
  try {
    const r = await runCli([join(d, 'main.js')], { env: { OPENAI_BASE_URL: provider.baseUrl } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /fake answer/);
    assert.equal(provider.bodies.length, 1, 'the local model was called (no API key needed)');
    assert.match(provider.bodies[0], /keys\.js/, 'the imported file was included');
    assert.doesNotMatch(provider.bodies[0], LEAK);

    const stdin = await runCli(['--stdin'], { env: { OPENAI_BASE_URL: provider.baseUrl }, input: `Error: connect failed for ${S.dsn}\n  at auth (${S.bearer})` });
    assert.equal(stdin.code, 0, stdin.err);
    assert.doesNotMatch(provider.bodies[1], LEAK);

    const dry = await runCli([join(d, 'main.js'), '--dry-run']);
    assert.match(dry.out, /<imported_file/);
    assert.doesNotMatch(dry.out, LEAK);
  } finally { provider.close(); }
});

test('mikiwame ask --dry-run never prints secrets, even from an index built without redaction', async () => {
  const d = repo({ 'a.js': 'export function login() {\n  return 1;\n}\n' });
  const index = buildIndex(d, { git: false });
  index.symbols[0].body += `\n  const password = "${S.password}"; // ${S.openai}`;
  const ixPath = join(d, 'ix.json');
  writeFileSync(ixPath, JSON.stringify(index));
  const out = await cmdAsk({ question: 'how does login work?', indexPath: ixPath, dryRun: true });
  assert.match(out, /login/);
  assert.doesNotMatch(out, LEAK);
});

// ---------- widget direct mode (browser -> provider) ----------

test('widget direct mode: page content is redacted before it is sent from the browser', async () => {
  const ctx = { title: 'Account', url: `https://app.example/cb?access_token=PLANTEDurlToken0123456789`, headings: ['Keys'], controls: [], text: `Your API key: ${S.openai}. Session ${S.jwt}` };
  for (const options of [{ provider: 'anthropic', apiKey: 'k', browser: true }, { provider: 'openai', apiKey: 'k' }, { proxyUrl: 'https://proxy.example/ask' }]) {
    let body = '';
    const fetchImpl = async (url, init) => { body = init.body; return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'x' }], choices: [{ message: { content: 'x' } }], text: 'x' }) }; };
    await ask({ ...options, system: buildSystemPrompt(ctx), messages: [{ role: 'user', content: `is ${S.github} valid?` }], fetchImpl });
    assert.ok(body.includes(REDACTED), JSON.stringify(options));
    assert.doesNotMatch(body, LEAK, JSON.stringify(options));
  }
});

test('redactSecrets: cookies in code, passwordless-user DSNs and webhook URLs (found by the release review)', () => {
  for (const s of [
    'headers["cookie"] = "sid=PLANTEDcookie123456789"',
    '{"set-cookie": "sid=PLANTEDcookie123456789; Path=/"}',
    'redis://:PLANTEDpw12345@cache.internal:6379/0',
    'https://hooks.slack.com/services/T000AAA/B000BBB/PLANTEDwebhook0123456789',
    'Cookie: session=PLANTEDcookie123456789; theme=dark',
    'mongodb+srv://app:PLANTEDpw12345@cluster0.example.net/db',
  ]) assert.doesNotMatch(redactSecrets(s).text, /PLANTED/, s);
  for (const ok of ['const cookie = `${name}=1`', 'cookie: parseCookie(req)', 'http://localhost:3000/x', 'cookie = req.headers.cookie']) assert.equal(redactSecrets(ok).text, ok, ok);
});
