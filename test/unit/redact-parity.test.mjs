// Redaction runs in the Rust engine on the server and in JavaScript in the browser (the widget cannot call Rust), so the two
// MUST be the same function. This test runs a large corpus through the real engine and through the JavaScript reference
// (src/redact.js, src/trace/redact.js, src/trace/net.js) and requires byte-identical output and equal redaction counts.
// Skipped (loudly) when no engine binary with the redact.* methods exists: build it with `npm run engine:build`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isSecretName, redactPrompt, redactSecrets, registerSensitiveNames } from '../../src/redact.js';
import { isSensitiveKey, scrub } from '../../src/trace/redact.js';
import { cleanNet } from '../../src/trace/net.js';
import { getEngineClient } from '../../src/engine/index.js';
import { cleanNetsViaEngine, keyFlagsViaEngine, redactPromptViaEngine, redactTextsViaEngine } from '../../src/engine/redact.js';

const ROOT = join(import.meta.dirname, '../..');

// ---- deterministic generators -------------------------------------------------------------------------------------
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const R = rng(20260101);
const pick = (a) => a[Math.floor(R() * a.length)];
const chars = (set, n) => Array.from({ length: n }, () => set[Math.floor(R() * set.length)]).join('');
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const alnum = (n) => chars(ALNUM, n);
const hex = (n) => chars('0123456789abcdef', n);
const b64u = (n) => chars(`${ALNUM}-_`, n);
const upper = (n) => chars('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', n);

// Every planted secret that must disappear carries PLANTED, so a leak is detectable in any output.
const SECRETS = [
  () => `sk-ant-api03-${b64u(40)}PLANTED`,
  () => `sk-${alnum(30)}PLANTED`,
  () => `sk-proj-${b64u(36)}PLANTED`,
  () => `sk_live_${alnum(24)}PLANTED`,
  () => `rk_test_${alnum(20)}PLANTED`,
  () => `AKIA${upper(16)}`,
  () => `ASIA${upper(16)}`,
  () => `ghp_${alnum(36)}`,
  () => `github_pat_${alnum(22)}_${alnum(40)}`,
  () => `glpat-${b64u(22)}`,
  () => `xoxb-${chars('0123456789', 11)}-${alnum(24)}`,
  () => `AIza${b64u(35)}`,
  () => `AQ.${b64u(40)}`,
  () => `npm_${alnum(36)}`,
  () => `pypi-${b64u(70)}`,
  () => `hf_${alnum(34)}`,
  () => `https://hooks.slack.com/services/T${upper(8)}/B${upper(8)}/${alnum(24)}`,
  () => `SG.${b64u(22)}.${b64u(43)}`,
  () => `eyJ${b64u(20)}.eyJ${b64u(40)}.${b64u(43)}`,
  () => `Bearer ${b64u(40)}`,
  () => `Basic ${alnum(24)}==`,
  () => `Token ${alnum(32)}`,
  () => `AccountKey=${alnum(44)}==`,
  () => `postgres://admin:${alnum(10)}PLANTED@db.internal:5432/prod`,
  () => `mongodb+srv://svc:${alnum(12)}@cluster0.mongodb.net/db?retryWrites=true`,
  () => `redis://:${alnum(14)}@cache:6379`,
  () => `amqp://user:p@ss${alnum(6)}@mq.host:5672/vhost`,
  () => `Authorization: Bearer ${b64u(36)}`,
  () => `Authorization: Basic ${alnum(20)}`,
  () => `X-Api-Key: ${alnum(24)}`,
  () => `Cookie: sid=${alnum(20)}; theme=dark; csrf=${hex(16)}`,
  () => `Set-Cookie: session=${alnum(24)}; Path=/; HttpOnly; Secure`,
  () => `headers["cookie"] = "sid=${alnum(18)}; a=b"`,
  () => `{"set-cookie": "token=${alnum(16)}"}`,
  () => `https://api.example.com/v1/x?sig=${b64u(32)}&page=2`,
  () => `https://s.example.com/f?X-Amz-Signature=${hex(40)}`,
  () => `?access_token=${alnum(30)}`,
  () => `PASSWORD=${alnum(12)}PLANTED`,
  () => `export API_KEY=${alnum(32)}`,
  () => `password: ${pick(['p0stgres', 'hunter2x', 'Tr0ub4dor', 'letmein99'])}PLANTED`,
  () => `"apiKey": "${alnum(28)}"`,
  () => `const password = '${alnum(14)}PLANTED';`,
  () => `client_secret => '${alnum(20)}'`,
  () => `db.password = "${alnum(9)}"`,
  () => `secret_key: '${alnum(16)}'`,
  () => `curl -d "password=${alnum(10)}&user=ana"`,
  () => `user=ana password=${alnum(12)} host=db`,
  () => `dsn="${alnum(20)}"`,
  () => `MASTER_KEY = ${alnum(20)}`,
  () => `  token: ${alnum(24)}   `,
  () => `PRIVATE_KEY="${alnum(30)}"`,
  () => `${chars(`${ALNUM}+/`, 76)}==`,
  () => `+${chars(`${ALNUM}+/`, 70)}`,
  () => `-----BEGIN RSA PRIVATE KEY-----\n${b64u(64)}\n${b64u(64)}\n-----END RSA PRIVATE KEY-----`,
  () => `-----BEGIN EC PRIVATE KEY-----\r\n${b64u(60)}\r\n-----END EC PRIVATE KEY-----`,
  () => `-----BEGIN OPENSSH PRIVATE KEY-----\\n${b64u(70)}\\n-----END OPENSSH PRIVATE KEY-----`,
  () => `-----BEGIN PRIVATE KEY-----\n${b64u(64)}\n`,
  () => `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${b64u(64)}\n-----END ENCRYPTED PRIVATE KEY-----`,
  () => `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${b64u(64)}\n-----END PGP PRIVATE KEY BLOCK-----`,
];
const NEUTRAL = [
  'const tokenizer = new Tokenizer();', 'let tokens = [];', 'function getToken() { return token; }', 'password: process.env.DB_PASSWORD',
  'token: ${TOKEN}', 'password = "changeme"', 'password: string;', 'password=<your-password>', 'api_key: your_api_key_here',
  'const passwordField = "pwd";', 'TOKEN_HEADER = "X-Auth"', 'secret: null', 'apiKey: config.apiKey', "headers['content-type'] = 'application/json'",
  'The quick brown fox', '    return res.status(401).json({ error: "bad credentials" });', 'import { redact } from "./redact.js";', '// see https://example.com/docs/auth',
  'SELECT * FROM users WHERE id = 42', 'x = 1234567890', 'ratio 3.14159 and 2.71828', 'at 2024-01-02T03:04:05Z', 'v1.2.3-beta.4', 'ok',
  '{"name":"ana","age":31,"tags":["a","b"]}', 'git commit -m "fix: token refresh"', 'Bearer', 'Bearer short', 'sk-short', 'AKIA123', 'eyJ.eyJ.x',
  'const user = "ana"; const host = "db";', 'return fetch(`/api/users/${id}/token`)', 'if (!password) throw new Error("password required")', 'config.password = null;',
];
const PII = ['ana.k+test@mail.example.com', 'bob@x.io', 'jane_doe@sub.domain.example.org', 'a@b', '@handle', 'x@y.z.', 'user@@host.com', 'card 4111 1111 1111 1111', 'card 4111-1111-1111-1111', 'acct 1234567890123', 'call +1 (555) 123-4567', 'tel 020 7946 0958', '+44 20 7946 0958', 'ssn 123-45-6789', 'order 100200300', 'ts 1700000000000', 'ver 12.34.56', 'ip 192.168.100.200', 'iban DE89 3704 0044 0532 0130 00', 'a.b@c-d.e-f.gh', '-@-.-', 'é@é.é', 'x@y..z', 'x@.y.z', '1.2@3.4', 'a@b.c.d.e.f.g'];
const NOISE = ['', ' ', '\t', '\n', '\r\n', 'foo ', ' bar ', '// ', '# ', '  ', '"', "'", '`', '(', ')', ',', ';', '{ ', ' }', '\u00a0', 'é', '日本語 ', '😀', ' 😀 ', '\u2028', '\ufeff', '\\n ', '\\"', '=', ':', '/', '@'];
const UNICODE = ['日本語のテキスト', 'Привет, мир', 'مرحبا بالعالم', '😀😃😄😁', 'e\u0301 combining', 'Ünïcödé', '\u200b zero width', 'a\u2028b\u2029c', 'tab\there', '\u00a0nbsp\u00a0', '\ufeffbom', '𝒳𝒴𝒵 astral'];

const rel = (f) => relative(ROOT, f).replace(/\\/g, '/');
function walkFiles(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) { if (e !== 'node_modules') walkFiles(f, out); } else if (/\.(js|mjs|md|json)$/.test(e)) out.push(f);
  }
  return out;
}

// ---- the text corpus -----------------------------------------------------------------------------------------------
function textCorpus() {
  const cases = [];
  const add = (t) => cases.push(t);
  for (const g of SECRETS) { add(g()); add(`key = ${g()}\nnext line`); add(`prefix ${g()} suffix`); add(`"${g()}"`); add(`line1\r\nline2 ${g()}\r\nline3`); add(`${g()}\n${g()}`); }
  for (const n of NEUTRAL) add(n);
  for (const n of NEUTRAL) add(`${n}\n${n}\r\n  ${n}`);
  for (const p of PII) { add(p); add(`contact: ${p}; done`); }
  for (const x of UNICODE) { add(x); add(`${x} password=${alnum(10)} ${x}`); add(`${x}\n${SECRETS[1]()}\n${x}`); }
  // Shapes next to every kind of noise, so separators and boundaries are exercised.
  for (let i = 0; i < 700; i++) {
    const parts = [];
    const n = 1 + Math.floor(R() * 4);
    for (let j = 0; j < n; j++) {
      const r = R();
      parts.push(pick(NOISE));
      parts.push(r < 0.5 ? pick(SECRETS)() : r < 0.75 ? pick(NEUTRAL) : r < 0.9 ? pick(PII) : pick(UNICODE));
    }
    add(parts.join(pick(['', ' ', '\n', '\r\n'])));
  }
  // Key/value forms over many key names and value shapes.
  const keys = ['password', 'Password', 'PASSWORD', 'passwd', 'pwd', 'passphrase', 'secret', 'client_secret', 'clientSecret', 'api_key', 'apiKey', 'API-KEY', 'access_key', 'private_key', 'signing_key', 'auth_key', 'master_key', 'account_key', 'token', 'authToken', 'dbPassword', 'credentials', 'dsn', 'tokenizer', 'tokens', 'passwordField', 'tokenUrl', 'username', 'name', 'id', 'description', 'customer_pin', 'ssn'];
  const values = ['hunter2hunter2', 'postgres', 'x', 'abc', 'abcd', 'Tr0ub4dor&3', 'a b c', '${SECRET}', '{{ secret }}', '<%= pw %>', 'process.env.PW', 'req.body.password', 'getToken()', 'changeme', 'your_key_here', 'null', 'true', '[REDACTED]', 'https://x.test/y', 'A_B_C', 'abc123;', '12345678', 'ünïcode-pässword', '😀secret😀', 'a'.repeat(300), 'b'.repeat(600)];
  const forms = [(k, v) => `${k}=${v}`, (k, v) => `${k} = "${v}"`, (k, v) => `${k}: '${v}'`, (k, v) => `"${k}": "${v}"`, (k, v) => `${k}: ${v}`, (k, v) => `export ${k}=${v}`, (k, v) => `  ${k} => \`${v}\`;`, (k, v) => `${k}:= "${v}"`, (k, v) => `foo ${k}=${v} bar=baz`, (k, v) => `?${k}=${v}&z=1`, (k, v) => `{ ${k}: "${v}", other: 1 }`, (k, v) => `${k}='${v}'\n${k}="${v}"`];
  for (let i = 0; i < 900; i++) add(pick(forms)(pick(keys), pick(values)));
  // Hostile and large inputs: long runs, many separators, near-misses.
  add('a'.repeat(50000)); add('A1'.repeat(30000)); add('='.repeat(20000)); add('"'.repeat(5000)); add('@'.repeat(5000)); add('a@'.repeat(3000));
  add(`${'x'.repeat(9000)}@${'y'.repeat(9000)}.com`); add('0123456789'.repeat(500)); add(`password=${'z'.repeat(20000)}`); add('-----BEGIN RSA PRIVATE KEY-----\n'.repeat(50));
  add(`Cookie: ${'a=b; '.repeat(1500)}`); add('sk-'.repeat(2000)); add(`Bearer ${'A'.repeat(3000)}`); add(`${'eyJ'.repeat(500)}.${'eyJ'.repeat(500)}.${'x'.repeat(40)}`);
  add('k=v '.repeat(5000)); add(`${alnum(4000)}\n${alnum(4100)}\n${chars(`${ALNUM}+/`, 200)}=\n`); add('\r\n'.repeat(3000)); add(`${'\u2028'.repeat(100)}password=abcdefgh`);
  add(''); add(' '); add('\n'); add('\0\u0001\u0002'); add('password=\u0000secret1');
  return cases;
}

// ---- headers, bodies, URLs ----------------------------------------------------------------------------------------
function netCorpus() {
  const nets = [];
  const hnames = ['Authorization', 'authorization', 'Cookie', 'Set-Cookie', 'X-Api-Key', 'x-auth-token', 'X-Request-Id', 'Content-Type', 'content-type', 'Accept', 'User-Agent', 'X-Custom-Token', 'X-Session-Id', 'X-Signature', 'Referer', 'traceparent', 'Traceparent', 'X-Email', 'X-Forwarded-For', 'Cache-Control', 'api-key', 'x-secret-thing', '__proto__', 'constructor', '123', '7', 'a b c', 'Ünï', 'x-ok', 'ETag', 'Content-Length', 'X-Password-Hint', 'X-Credential-Id', 'x-jwt'];
  const hvals = [() => `Bearer ${b64u(30)}`, () => alnum(12), () => 'application/json', () => 'text/html; charset=utf-8', () => 'application/x-www-form-urlencoded', () => `ana${Math.floor(R() * 99)}@mail.example.com`, () => `sk-${alnum(30)}`, () => '+1 555 123 4567', () => 'x'.repeat(250), () => 'é😀日本', () => '', () => String(Math.floor(R() * 1e6)), () => `eyJ${b64u(12)}.eyJ${b64u(12)}.${b64u(12)}`];
  const headers = () => { const h = {}; const n = Math.floor(R() * 8); for (let i = 0; i < n; i++) h[pick(hnames)] = pick(hvals)(); return h; };
  const manyHeaders = () => Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`x-h-${i}`, `v${i}`]));
  const nested = (d) => (d === 0 ? { password: alnum(8), token: alnum(10), user: `bob${Math.floor(R() * 9)}@x.io`, note: `sk-${alnum(24)}` } : { level: d, child: nested(d - 1), list: [nested(0), 1, 'two'], authorization: 'Bearer abc' });
  const bodies = [];
  for (const d of [0, 1, 3, 5, 6, 7, 9]) bodies.push([JSON.stringify(nested(d)), 'application/json']);
  bodies.push(
    [JSON.stringify({ a: 1, b: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], c: { d: null, e: true, f: false, g: 1.5, h: -0, i: 1e21, j: 1e-7, k: 123456789012345678901234567890, l: 0.1 } }), 'application/json'],
    [JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]))), 'application/json'],
    ['{"b":1,"2":"x","a":2,"1":"y","10":3,"01":4}', 'application/json'],
    ['{"a":1,"a":2,"b":{"c":1,"c":[1,{"d":2}]}}', 'application/json'],
    ['{"__proto__":{"x":1},"constructor":1,"toString":"t","k":2}', 'application/json'],
    ['{"email":"ana@x.com","phone":"+1 555 123 4567","card":"4111111111111111","address":"1 Main St","firstName":"Ana","ssn":"1","dob":"2000-01-01","cvv":123,"iban":null}', 'application/json'],
    ['{"user":{"password":null,"token":0,"jwt":false,"session":[1,2],"cookie":{"a":1}}}', 'application/json'],
    [`{"long":"${'a'.repeat(299)}😀tail","long2":"${'b'.repeat(300)}","u":"é😀\\u0000\\n\\t\\"q\\"\\\\ \\u2028 \\ud83d"}`, 'application/json'],
    ['{"a":1,', 'application/json'], ['{"a":', 'application/json'], ['[1,2,', ''], ['{"a":1}x', 'application/json'], ['{a:1}', 'application/json'], ["{'a':1}", ''],
    ['"just a string"', 'application/json'], ['12345', 'application/json'], ['null', 'application/json'], ['true', 'application/json'], ['[]', 'application/json'], ['{}', 'application/json'], ['[[],{}]', 'application/json'],
    ['  \n {"a" : [ 1 , 2 ] } \n', ''], ['\ufeff{"a":1}', 'application/json'], ['{"a":01}', 'application/json'], ['{"a":1.}', 'application/json'], ['{"a":-}', 'application/json'], ['{"a":"\\x"}', 'application/json'],
    [`[${'['.repeat(50)}${']'.repeat(50)}]`, ''],
    ['email=ana%40x.com&password=hunter22&q=hello+world&token=abc&n=1&n=2&empty=&=novalue&%zz=%41', 'application/x-www-form-urlencoded'],
    ['?a=1&b=2', 'application/x-www-form-urlencoded; charset=utf-8'], ['a=1&a=2&a=3', 'application/x-www-form-urlencoded'], ['__proto__=x&b=1', 'application/x-www-form-urlencoded'],
    [Array.from({ length: 60 }, (_, i) => `k${i}=v${i}`).join('&'), 'application/x-www-form-urlencoded'], ['q=%F0%9F%98%80&r=%E3%81%82%E3%81&s=%FF', 'application/x-www-form-urlencoded'], [`a=${'x'.repeat(500)}`, 'application/x-www-form-urlencoded'],
    ['<!DOCTYPE html><html><body>hi</body></html>', 'text/html'], ['<html><head></head></html>', ''], ['  <!doctype HTML>\n<p>x</p>', ''], ['<p>fragment</p>', 'text/html'], ['plain text with password=hunter2hunter2 and ana@x.com', 'text/plain'],
    [`line1\nline2 ${'x'.repeat(5000)}`, 'text/plain'], [`${'y'.repeat(3990)}😀😀😀😀😀😀😀😀`, 'text/plain'], [`${'z'.repeat(3999)}😀rest`, ''], ['<xml><token>abc</token></xml>', 'application/xml'], ['query { me { id } }', 'application/graphql'],
    ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789', ''], ['', 'application/json'], ['x', null], ['{"a":1}', undefined], ['{"a":1}', 'APPLICATION/JSON'], ['k=v', 'APPLICATION/X-WWW-FORM-URLENCODED'],
  );
  const urls = [
    '/api/users/42', '/api/users/42/orders/7?page=2&sort=asc', '/users/jane@x.com/reset', '/users/jane%40x.com/reset', '/v1/charges/ch_3Nx92kd8abc', '/auth/verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345678', '/x/550e8400-e29b-41d4-a716-446655440000/y',
    '/files/0123456789abcdef0123/download', '/a/b/c/d/e/f/g', '/', '', '/api/health', '/login?next=%2Fhome&token=abcdef0123456789abcdef0123', '/search?q=hello+world&api_key=SECRET123', '/s?email=ana%40x.com&password=hunter2&session=abc', '/p?card=4111111111111111&phone=%2B1%20555%20123%204567',
    '/?a=1&a=2&b', '/?=x&&&k=', `/?q=${'v'.repeat(200)}`, `/?${Array.from({ length: 20 }, (_, i) => `p${i}=v${i}`).join('&')}`, '/?k=%F0%9F%98%80', '/?k=%ZZ', `/?k=${'a'.repeat(59)}%F0%9F%98%80`, `/?k=${'é'.repeat(70)}`, `/?${'k'.repeat(60)}=1`,
    'https://api.stripe.com/v1/charges/ch_3Nx92kd8abc', 'http://localhost/ok', 'http://localhost:3000/ok', 'https://LOCALHOST/Upper/Path', 'http://example.com:80/x', 'https://example.com:443/x', 'https://example.com:8443/x?y=1', 'http://user:pw@example.com/p', 'http://a.b.c.d.example.com/x', 'https://example.com./x',
    'http://localhost./x', 'http://[::1]:3000/x', 'http://127.0.0.1:8080/x', 'http://0x7f.1/x', 'http://münchen.de/x', 'http://xn--mnchen-3ya.de/x', 'http://exa mple.com/', 'http://:80/', 'http:///x', 'http://example.com:99999/x', 'http://example.com:abc/x',
    'http:foo', 'https:foo', 'HTTP://EXAMPLE.COM/A', '//cdn.example.com/lib.js', '//localhost/a', '\\\\evil.com\\x', '/\\evil.com/x', 'a/b/c', './a/../b', '../../x', '/a/./b/../c//d/..', '/a/%2e%2E/b', '/a/%2e/b', '/%E3%81%82/%F0%9F%98%80', '/あ/😀', '/a b/c%20d', '/a{b}/c`d"e<f>g', '/a|b^c~d',
    '?only=query', '#frag', '/x#frag', '/x?y=1#frag?z=2', '  /padded  ', '/tab\there', '/new\nline',
    'mailto:ana@x.com', 'javascript:alert(1)', 'data:text/plain;base64,AAAA', 'ws://localhost/socket', 'ftp://example.com/f', 'file:///etc/passwd', 'blob:http://localhost/uuid', 'chrome-extension://abc/x', 'about:blank', 'localhost:3000/x', 'c:\\windows\\x', '1abc:x', '://nope', 'x:', ':',
    `/${'a'.repeat(350)}`, `/${'a'.repeat(30)}/${'1a'.repeat(15)}`, `/id_${alnum(12)}`, `/ABC_${alnum(10)}`, `/${hex(40)}`, `/${hex(16)}`, `/${'abc'.repeat(15)}`, `/${b64u(25)}`, '/v2.0/users/me', '/api/v1.2/tokens', '/user-profile_page.html', '/a:b/c;d/e,f', '/%/x', '/%E2%82/x', '/%C0%AF/x', '/%ED%A0%80/x',
    `http://host/${'p'.repeat(500)}`, `http://${'h'.repeat(150)}.example.com/x`,
  ];
  for (const u of urls) nets.push({ url: u, method: 'get', status: 200 });
  for (const [b, t] of bodies) { nets.push({ url: '/api/x', method: 'POST', reqBody: b, reqType: t, resBody: b, resType: t, status: 201 }); nets.push({ url: '/y', reqHeaders: { 'content-type': t || 'text/plain' }, reqBody: b }); }
  for (let i = 0; i < 80; i++) {
    nets.push({
      url: pick(urls), method: pick(['get', 'POST', 'patch', ' ', 'ß', 'get/1', 'ﬁnd', '😀', 'delete-me', 'x'.repeat(30)]), status: pick([200, 404, 0, 999, 1000, -1, 1.5, '200', null, 500]),
      statusText: pick(['OK', 'Not Found', 'bad ana@x.com', '', 'é😀', 'x'.repeat(100)]), reqHeaders: headers(), resHeaders: headers(), reqBody: pick(bodies)[0], resBody: pick(bodies)[0],
      reqType: pick(['application/json', 'text/plain', '', null, 0, 'application/x-www-form-urlencoded']), error: pick([undefined, `Boom sk-${alnum(30)}`, 'fetch failed', '', 0, 'e'.repeat(300)]),
    });
  }
  nets.push({ reqHeaders: manyHeaders() }, { resHeaders: { A: '1', a: '2', 'A ': '3', Ä: 'x' } }, { reqHeaders: {} }, { reqBody: '' }, {}, { status: 200 }, { error: 'x' }, { url: 12, method: 5, status: 'x' }, null, 'str', 7, [], { reqHeaders: [['a', 'b']] }, { reqHeaders: { a: null, b: undefined, c: 5, d: ['x', 'y'], e: { z: 1 } } });
  return nets;
}

function keyCorpus() {
  const words = ['password', 'pass', 'pwd', 'passwd', 'passphrase', 'token', 'tokens', 'tokenizer', 'api', 'key', 'keys', 'secret', 'secrets', 'client', 'access', 'private', 'auth', 'master', 'account', 'signing', 'encryption', 'header', 'url', 'id', 'user', 'name', 'type', 'cookie', 'session', 'jwt', 'bearer', 'credential', 'credentials', 'dsn', 'ssn', 'email', 'e-mail', 'phone', 'card', 'cardNumber', 'cvv', 'iban', 'address', 'first_name', 'lastname', 'birthday', 'authorization', 'apikey', 'env', 'var', 'path', 'x', 'Z', '2fa', 'Ünï', 'İstanbul', 'ſecret', 'Kelvin'];
  const joins = ['', '_', '-', '.', ' ', '__'];
  const out = new Set(words);
  while (out.size < 3500) {
    const n = 1 + Math.floor(R() * 3);
    const w = Array.from({ length: n }, () => pick(words));
    const j = pick(joins);
    const style = pick(['as', 'camel', 'UPPER', 'Pascal']);
    out.add(style === 'camel' ? w.map((x, i) => (i ? x[0].toUpperCase() + x.slice(1) : x)).join('') : style === 'UPPER' ? w.join(j).toUpperCase() : style === 'Pascal' ? w.map((x) => x[0].toUpperCase() + x.slice(1)).join('') : w.join(j));
  }
  ['', ' ', '___', 'aB', 'aBC', 'aBcD', 'a1B', 'tOKEN', 'apiKEY', 'API_KEY_2', 'customer_pin', 'customerPin', 'CUSTOMERPIN', 'x'.repeat(500)].forEach((k) => out.add(k));
  return [...out];
}

// ---- engine -------------------------------------------------------------------------------------------------------
// The packaged binary may predate redact.*: in a development checkout the local release build is used when the packaged one lacks it.
const DEV = join(ROOT, 'engine', 'target', 'release', process.platform === 'win32' ? 'explain-engine.exe' : 'explain-engine');
const WANT = ['redact.text', 'redact.net', 'redact.keys'];
const engine = async () => {
  for (const env of [process.env, { ...process.env, EXPLAIN_ENGINE_PATH: DEV }]) {
    const client = getEngineClient({ env });
    if (!client) continue;
    try { const info = await client.start(); if (WANT.every((m) => info.capabilities.includes(m))) return client; } catch { /* try the next binary */ }
  }
  return null;
};
// A string cut inside a surrogate pair is a lone surrogate in JavaScript and U+FFFD after the trip through UTF-8: compared well-formed.
const wf = (s) => (typeof s === 'string' ? s.toWellFormed() : s);
const wfDeep = (v) => { if (typeof v === 'string') return v.toWellFormed(); if (Array.isArray(v)) return v.map(wfDeep); if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wfDeep(x)])); return v; };
const show = (s) => JSON.stringify(typeof s === 'string' && s.length > 200 ? `${s.slice(0, 200)}...(${s.length})` : s);

function expectSame(label, items, jsOf, rustOf) {
  const bad = [];
  items.forEach((x, i) => {
    const a = jsOf(x, i); const b = rustOf(x, i);
    try { assert.deepEqual(b, a); } catch { bad.push({ i, input: show(x), js: show(a), rust: show(b) }); }
  });
  assert.equal(bad.length, 0, `${label}: ${bad.length} of ${items.length} differ. First: ${JSON.stringify(bad.slice(0, 3), null, 1)}`);
}

test('text redaction: the engine and JavaScript give identical output and counts', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.* (npm run engine:build)');
  const corpus = textCorpus();
  assert.ok(corpus.length >= 300);
  const js = corpus.map((c) => redactSecrets(c));
  const r = await redactTextsViaEngine(corpus, { client });
  assert.equal(r.via, 'rust');
  expectSame('redactSecrets', corpus, (_, i) => ({ text: wf(js[i].text), count: js[i].count }), (_, i) => ({ text: r.texts[i], count: r.counts[i] }));
  const s = await redactTextsViaEngine(corpus, { client, mode: 'scrub' });
  assert.equal(s.via, 'rust');
  expectSame('scrub', corpus, (c, i) => ({ text: wf(scrub(c)), count: js[i].count }), (_, i) => ({ text: s.texts[i], count: s.counts[i] }));
  const changed = js.filter((x, i) => x.text !== corpus[i]).length;
  t.diagnostic(`${corpus.length} texts, ${changed} redacted, ${js.reduce((a, x) => a + x.count, 0)} secrets removed; engine and JavaScript identical`);
  assert.ok(changed > 300, 'the corpus must actually contain secrets');
  // Security: no planted secret survives in the engine's output NOR in JavaScript's, wherever it sits in the corpus
  // (alone, mid-line, in a log sentence, after other text).
  const planted = corpus.filter((c) => /PLANTED/.test(c));
  assert.ok(planted.length > 50, `${planted.length} planted cases`);
  const pr = await redactTextsViaEngine(planted, { client });
  assert.equal(pr.via, 'rust');
  const jsLeaks = planted.map((c) => redactSecrets(c).text).filter((x) => /PLANTED/.test(x));
  const leaks = pr.texts.filter((x) => /PLANTED/.test(x));
  assert.equal(jsLeaks.length, 0, `planted text survived in ${jsLeaks.length} JavaScript outputs: ${show(jsLeaks[0])}`);
  assert.equal(leaks.length, 0, `planted text survived in ${leaks.length} engine outputs: ${show(leaks[0])}`);
});

test('personal data (emails, card and phone digit runs) is scrubbed identically', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const corpus = PII.flatMap((p) => [p, `x${p}y`, `${p}\n${p}`, `${p} ${p}`, `<${p}>`, `"${p}",`]);
  const s = await redactTextsViaEngine(corpus, { client, mode: 'scrub' });
  assert.equal(s.via, 'rust');
  expectSame('scrubPII', corpus, (c) => wf(scrub(c)), (_, i) => s.texts[i]);
  assert.ok(s.texts.some((x) => x.includes('[email]')) && s.texts.some((x) => x.includes('[number]')));
});

test('real repository files are no-secret negatives: engine output equals JavaScript, unchanged where JavaScript leaves them', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const files = [...walkFiles(join(ROOT, 'src')), join(ROOT, 'README.md'), ...walkFiles(join(ROOT, 'cli')), ...walkFiles(join(ROOT, 'server'))];
  const texts = files.map((f) => readFileSync(f, 'utf8'));
  const js = texts.map((x) => redactSecrets(x));
  const r = await redactTextsViaEngine(texts, { client });
  assert.equal(r.via, 'rust');
  let clean = 0;
  files.forEach((f, i) => {
    assert.equal(r.texts[i], wf(js[i].text), `${rel(f)}: output differs`);
    assert.equal(r.counts[i], js[i].count, `${rel(f)}: count differs`);
    if (js[i].count === 0) { assert.equal(r.texts[i], texts[i], `${rel(f)}: changed although nothing is secret`); clean++; }
  });
  t.diagnostic(`${files.length} files: ${clean} hold nothing to redact and came back byte-identical; ${files.length - clean} hold secret-shaped text (tests, patterns) and were redacted identically`);
  assert.ok(clean >= files.length * 0.8, 'most repository files hold no secrets');
});

test('names: isSecretName and isSensitiveKey agree over thousands of names, with and without declared names', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const names = keyCorpus();
  assert.ok(names.length >= 3000);
  try {
    for (const declared of [[], ['customer_pin', 'ssn', 'x']]) {
      registerSensitiveNames(declared, { replace: true });
      const r = await keyFlagsViaEngine(names, { client });
      assert.ok(r, 'the engine answered');
      expectSame(`isSecretName(declared=${declared.length})`, names, (n) => isSecretName(n), (_, i) => r.secret[i]);
      expectSame(`isSensitiveKey(declared=${declared.length})`, names, (n) => isSensitiveKey(n), (_, i) => r.sensitive[i]);
      if (declared.length) {
        const c = textCorpus().slice(0, 400).concat(['customer_pin: 12', '{"customerPin": 4242}', 'SSN="123456"', 'x = "ab"', 'ssn: 123-45-6789']);
        const jsr = c.map((x) => redactSecrets(x));
        const rr = await redactTextsViaEngine(c, { client });
        assert.equal(rr.via, 'rust');
        expectSame('declared names in text', c, (_, i) => ({ text: wf(jsr[i].text), count: jsr[i].count }), (_, i) => ({ text: rr.texts[i], count: rr.counts[i] }));
        assert.ok(rr.texts[400].includes('[REDACTED]') && rr.texts[401].includes('[REDACTED]'), 'declared names were applied');
      }
    }
  } finally { registerSensitiveNames([], { replace: true }); }
});

test('network captures: headers, bodies and URLs are cleaned identically (including key order)', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const nets = netCorpus();
  assert.ok(nets.length >= 300, `${nets.length} captures`);
  const same = (a) => JSON.stringify(wfDeep(a ?? null));
  let full = 0;
  for (const origin of ['http://localhost', 'http://localhost:3000', 'https://app.test']) {
    const r = await cleanNetsViaEngine(nets, { client, origin });
    expectSame(`cleanNet(${origin})`, nets, (n) => { try { return same(cleanNet(n, origin)); } catch (e) { return `throws ${e.name}`; } }, (_, i) => same(r.nets[i]));
    if (r.via !== 'js') full++;
  }
  t.diagnostic(`${nets.length} captures x 3 origins identical; the engine answered (the rest of each batch, if any, was declined to JavaScript on purpose)`);
  assert.equal(full, 3);
});

test('URLs outside the subset the engine parses are declined to JavaScript, never guessed', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const plain = await client.request('redact.net', { nets: ['/api/users/42?token=abcdef0123456789', 'https://api.stripe.com/v1/charges/ch_3Nx92kd8abc', '//cdn.test/x.js', 'a/b', 'http://example.com:8080/p?q=1', 'mailto:a@b.c'].map((url) => ({ url })), origin: 'http://localhost' });
  assert.equal(plain.nets.filter((n) => n && n.decline).length, 0);
  const odd = await client.request('redact.net', { nets: ['http://münchen.de/x', 'http://[::1]/', 'http://0x7f.1/', 'http:foo'].map((url) => ({ url })) });
  assert.ok(odd.nets.every((n) => n && n.decline), 'IDNA hosts, IP literals and scheme-without-slashes forms go to the reference');
});

test('prompts: one batch redacts system and messages exactly like redactPrompt, with the same count', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const requests = [
    { system: `You are helpful. key=sk-ant-${alnum(30)}PLANTED`, messages: [{ role: 'user', content: `password=${alnum(10)}PLANTED\nand ana@x.com` }, { role: 'assistant', content: 'ok' }, { role: 'user', content: [{ type: 'text', text: 'blocks stay as they are' }] }], maxTokens: 5 },
    { system: undefined, messages: [{ role: 'user', content: 'hi' }] }, { system: 'only system' }, { messages: [] }, { system: '', messages: [null, { role: 'user' }, { role: 'user', content: '' }] }, { system: 5, messages: 'x' },
  ];
  for (const req of requests) {
    const js = redactPrompt(req);
    const r = await redactPromptViaEngine(req, { client });
    assert.deepEqual(JSON.parse(JSON.stringify(r.request)), JSON.parse(JSON.stringify(js)));
    assert.deepEqual(Object.keys(r.request), Object.keys(js));
  }
  const first = await redactPromptViaEngine(requests[0], { client });
  assert.equal(first.via, 'rust');
  assert.equal(first.count, redactSecrets(requests[0].system).count + redactSecrets(requests[0].messages[0].content).count);
  assert.ok(!JSON.stringify(first.request).includes('PLANTED'));
});

test('fallback: with no engine, a failing engine or text the engine cannot carry, JavaScript gives the same answer', async () => {
  const corpus = textCorpus().slice(0, 200);
  const js = corpus.map((c) => redactSecrets(c));
  const none = await redactTextsViaEngine(corpus, { client: null });
  assert.equal(none.via, 'js');
  assert.deepEqual(none.texts, js.map((x) => x.text));
  const broken = { start: async () => { throw new Error('down'); }, request: async () => { throw new Error('down'); } };
  assert.equal((await redactTextsViaEngine(corpus, { client: broken })).via, 'js');
  const lying = { start: async () => ({ capabilities: ['redact.text'] }), request: async () => ({ texts: ['x'], counts: [0] }) };
  assert.equal((await redactTextsViaEngine(corpus, { client: lying })).via, 'js'); // a reply of the wrong shape is never used
  const lone = ['ok password=hunter2hunter2', `broken \ud83d surrogate sk-${alnum(30)}`];
  const lr = await redactTextsViaEngine(lone, { client: lying });
  assert.equal(lr.via, 'js');
  assert.ok(!lr.texts[1].includes('sk-'));
  const stale = { start: async () => ({ capabilities: ['hello'] }), request: async () => { throw new Error('must not be called'); } };
  assert.equal((await redactTextsViaEngine(corpus, { client: stale })).via, 'js');
  assert.equal((await cleanNetsViaEngine([{ url: '/a/1' }], { client: null })).via, 'js');
});

test('the engine never writes an input to stderr, and answers with redacted text only', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const child = spawn(client.binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const send = (m) => child.stdin.write(`${JSON.stringify({ v: 1, ...m })}\n`);
  send({ id: 1, method: 'hello', params: { protocols: [1] } });
  send({ id: 2, method: 'redact.text', params: { texts: [`token=sk-ant-${alnum(30)}PLANTED`, 'password=hunter2hunter2PLANTED', '-----BEGIN PRIVATE KEY-----\nPLANTEDbody\n'] } });
  send({ id: 3, method: 'redact.text', params: { texts: ['password=PLANTEDvalue1', 5] } }); // an error must not echo the input either
  send({ id: 4, method: 'redact.net', params: { nets: [{ url: `/x?token=${alnum(30)}PLANTED`, reqBody: '{"password":"PLANTED1234"}', reqType: 'application/json' }] } });
  send({ id: 5, method: 'shutdown', params: {} });
  child.stdin.end();
  await new Promise((r) => child.on('close', r));
  assert.ok(/"id":2,"ok":true/.test(out.replace(/\s/g, '')) || /"ok":true/.test(out), 'the engine answered');
  assert.equal(err, '', 'stderr stays empty');
  assert.ok(!/PLANTED/.test(out), 'no planted text in any response');
});

test('speed: engine vs JavaScript on a 5 MB mixed corpus (identical output required)', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const base = [...textCorpus().filter((x) => x.length < 3000), ...walkFiles(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf8'))];
  const chunks = [];
  let size = 0;
  for (let i = 0; size < 5 * 1024 * 1024; i++) { const c = base[i % base.length]; chunks.push(c); size += c.length; }
  const batches = [];
  for (let i = 0; i < chunks.length; i += 500) batches.push(chunks.slice(i, i + 500));
  await redactTextsViaEngine(chunks.slice(0, 50), { client }); // warm both sides
  chunks.slice(0, 50).forEach((c) => redactSecrets(c));
  let t0 = performance.now();
  const js = chunks.map((c) => redactSecrets(c));
  const jsMs = performance.now() - t0;
  t0 = performance.now();
  const outs = [];
  for (const b of batches) outs.push(await redactTextsViaEngine(b, { client }));
  const rustMs = performance.now() - t0;
  const flat = outs.flatMap((o) => o.texts); const counts = outs.flatMap((o) => o.counts);
  assert.ok(outs.every((o) => o.via === 'rust'));
  assert.equal(flat.length, chunks.length);
  let diff = 0;
  for (let i = 0; i < chunks.length; i++) if (flat[i] !== wf(js[i].text) || counts[i] !== js[i].count) diff++;
  assert.equal(diff, 0, `${diff} chunks differ`);
  const line = `${(size / 1048576).toFixed(1)} MB in ${chunks.length} texts: JavaScript ${jsMs.toFixed(0)} ms, Rust engine ${rustMs.toFixed(0)} ms including process round trips (${(jsMs / rustMs).toFixed(2)}x)`;
  t.diagnostic(line);
  console.log(`# redaction speed, ${line}`);
});

test('ordinary prose and code that merely mention secret words are left unchanged', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with redact.*');
  const prose = [
    'password: required', 'the password: missing or wrong', 'token: the user token', 'Enter your password: then press enter', 'secret = null', 'login failed, password: invalid',
    'token: string;', 'const x = { password: string, token: number }', 'password: process.env.DB_PASSWORD', 'apiKey: config.apiKey', 'token = getToken()', 'if (password == confirmPassword) {',
    'the token: abc', 'secret: 123', 'Reset your password = see docs', 'Invalid token: expired', 'password: <your-password>', 'password: ${PASSWORD}', 'maxTokens: 1024', 'tokens: 12345678', 'passwordField: usernameInput',
    'Error: password mismatch', 'token: [REDACTED]', 'Use a strong password: at least 12 chars.',
  ];
  const r = await redactTextsViaEngine(prose, { client });
  assert.equal(r.via, 'rust');
  prose.forEach((p, i) => { assert.equal(redactSecrets(p).text, p, `JavaScript changed: ${p}`); assert.equal(r.texts[i], p, `engine changed: ${p}`); assert.equal(r.counts[i], 0); });
  // a secret right after a JSON-style escape that was never unescaped ("\\nsk-ant-...") is still found
  const escaped = [`log\\nsk-ant-api03-${alnum(40)}PLANTED`, `x\\tAKIA${upper(16)}`, `a\\rBearer ${b64u(30)}`, `{"m":"boom\\nghp_${alnum(36)}"}`];
  const e = await redactTextsViaEngine(escaped, { client });
  escaped.forEach((p, i) => { assert.ok(!/PLANTED|sk-ant|AKIA|ghp_|Bearer [A-Za-z0-9]/.test(e.texts[i]), `engine kept: ${p}`); assert.equal(e.texts[i], redactSecrets(p).text); });
  // and the leak this rule closes: a secret-named key with a literal value in the middle of a line
  const leaks = ['login failed for ana, password: Tr0ub4dor3', 'key = password: hunter22x', 'conn error token=abc123def456 retry', 'x secret: Zx9Qw7Lk2 y', 'ERR api_key = k9f3j2h5g1'];
  const l = await redactTextsViaEngine(leaks, { client });
  leaks.forEach((p, i) => { assert.ok(l.texts[i].includes('[REDACTED]') && l.counts[i] >= 1, `engine kept: ${p}`); assert.ok(redactSecrets(p).text.includes('[REDACTED]'), `JavaScript kept: ${p}`); assert.equal(l.texts[i], redactSecrets(p).text); });
});
