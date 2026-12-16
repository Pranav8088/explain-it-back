// The tracepoint planner: where to watch a running app, decided from the code (Rust engine `plan.tracepoints`, with an
// honest JavaScript fallback). Real engine process on a temp project, on the login fixture, and on a C# project with DI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EngineClient } from '../../src/engine/client.js';
import { paramsFromBody, parseRoute, planTracepoints, planWithJs, resolveRoute } from '../../src/engine/plan.js';
import { buildIndex } from '../../src/indexer/build.js';
import { choosePoints, watchProcess } from '../../src/investigate/debug-session.js';
import { createTraceStore } from '../../src/trace/store.js';
import { ensureEngineBinary, SKIP_ENGINE } from '../helpers/engine.mjs';

// A binary built before `plan.tracepoints` existed (an old packaged engine) cannot run these: skip with the reason, do not fail.
const hasPlan = () => {
  try {
    const r = spawnSync(ensureEngineBinary(), [], { input: `${JSON.stringify({ v: 1, id: 1, method: 'hello', params: {} })}\n`, timeout: 10_000, encoding: 'utf8' });
    return JSON.parse(r.stdout.split('\n')[0]).result.capabilities.includes('plan.tracepoints');
  } catch { return false; }
};
const skip = SKIP_ENGINE || (hasPlan() ? false : 'the engine binary predates plan.tracepoints (rebuild it: npm run engine:build)');
const LOGIN = join(import.meta.dirname, '..', 'fixtures', 'login-app');
const mk = () => new EngineClient({ binary: ensureEngineBinary() });

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'eib-plan-'));
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
  return { root, paths: Object.keys(files), done: () => rmSync(root, { recursive: true, force: true }) };
}

const TINY = {
  'src/handler.js': "import { price } from './pricing.js';\nexport function checkout(req, res) {\n  const total = price(req.body.items, req.body.coupon);\n  res.json({ total });\n}\n",
  'src/pricing.js': "import { loadItems } from './db/itemRepository.js';\nexport function price(items, coupon, apiKey) {\n  const rows = loadItems(items);\n  return rows.length;\n}\n",
  'src/db/itemRepository.js': "export function loadItems(ids) {\n  return ids.map((id) => ({ id }));\n}\n",
  'node_modules/lib/index.js': 'export function price() {}\n',
  'src/handler.test.js': 'export function price() {}\n',
};

test('engine: a tiny project is planned from the entry; parameter captures, no secrets, project files only', { skip }, async () => {
  const p = project(TINY); const c = mk();
  try {
    const plan = await planTracepoints({ root: p.root, paths: p.paths, entry: { file: 'src/handler.js', fn: 'checkout' }, client: c });
    assert.equal(plan.via, 'rust');
    assert.deepEqual(plan.chain.map((x) => x.fn), ['checkout', 'price', 'loadItems']);
    assert.deepEqual(plan.chain.map((x) => x.depth), [0, 1, 2]);
    assert.ok(plan.chain.every((x) => !/node_modules|\.test\./.test(x.file)));
    const by = Object.fromEntries(plan.points.map((x) => [x.name, x]));
    assert.deepEqual([by.checkout.role, by.checkout.line, by.checkout.capture], ['entry', 3, ['req']]);
    assert.deepEqual(by.price.capture, ['items', 'coupon'], 'apiKey looks secret: not a shape capture');
    assert.deepEqual(by.price.typeOnly, ['apiKey'], 'it is still watched, by type only');
    assert.equal(by.loadItems.role, 'data');
    assert.equal(plan.points[0].name, 'checkout', 'the entry ranks first');
    assert.ok(plan.points.every((x) => x.reason.length > 8));
    const shallow = await planTracepoints({ root: p.root, paths: p.paths, entry: { file: 'src/handler.js', line: 3 }, maxDepth: 1, maxPoints: 2, client: c });
    assert.deepEqual(shallow.chain.map((x) => x.fn), ['checkout', 'price']);
    assert.equal(shallow.points.length, 2);
    assert.ok(shallow.notes.some((n) => /stopped at depth 1/.test(n)));
  } finally { await c.stop(); p.done(); }
});

test('engine: POST /api/login on the login fixture yields middleware, controller, service and data points', { skip }, async () => {
  const index = buildIndex(LOGIN, { git: false });
  const entry = resolveRoute(index, 'POST /api/login', { root: LOGIN });
  assert.equal(entry.fn, 'loginController');
  assert.deepEqual(entry.middleware.map((m) => m.fn), ['rateLimit', 'validateLogin']);
  const c = mk();
  try {
    const plan = await planTracepoints({ root: LOGIN, paths: index.files.map((f) => f.path), entry, client: c });
    assert.equal(plan.via, 'rust');
    const fns = plan.chain.map((x) => x.fn);
    for (const want of ['rateLimit', 'validateLogin', 'loginController', 'authenticate', 'findUserByEmail']) assert.ok(fns.includes(want), `${want} in ${fns}`);
    const by = Object.fromEntries(plan.points.map((x) => [x.name, x]));
    assert.equal(plan.points[0].name, 'loginController');
    assert.deepEqual(by.loginController.capture, ['req']);
    assert.deepEqual(by.rateLimit.capture, ['req']);
    assert.equal(by.rateLimit.role, 'middleware');
    assert.equal(by.authenticate.role, 'service');
    assert.equal(by.findUserByEmail.role, 'data');
    assert.deepEqual(by.authenticate.capture, [], 'email and password are not shape captures');
    assert.deepEqual(by.authenticate.typeOnly, ['email', 'password'], 'they are watched by type only');
    assert.ok(plan.points.every((x) => x.capture.every((n) => !/pass|email|token|secret/i.test(n))));
    assert.ok(plan.skipped.some((s) => /createHash|timingSafeEqual|external library/.test(`${s.fn} ${s.why}`)), JSON.stringify(plan.skipped));
  } finally { await c.stop(); }
});

const CS = {
  'Api/Controllers/AuthController.cs': 'using Microsoft.AspNetCore.Mvc;\npublic class AuthController : ControllerBase\n{\n    private readonly ITokenService _tokenService;\n    private readonly ILogger<AuthController> _logger;\n    public AuthController(ITokenService tokenService, ILogger<AuthController> logger) { _tokenService = tokenService; _logger = logger; }\n    [HttpPost("login")]\n    public IActionResult Login(LoginDto dto)\n    {\n        _logger.LogInformation("login");\n        var token = _tokenService.GenerateToken(dto.Name);\n        return Ok(token);\n    }\n}\npublic record LoginDto(string Name, string Password);\n',
  'Application/ITokenService.cs': 'public interface ITokenService { string GenerateToken(string name); }\n',
  'Infrastructure/JwtTokenService.cs': 'public class JwtTokenService : ITokenService\n{\n    private readonly IUserRepository _users;\n    public JwtTokenService(IUserRepository users) { _users = users; }\n    public string GenerateToken(string name)\n    {\n        var u = _users.FindByName(name);\n        return u;\n    }\n}\npublic interface IUserRepository { string FindByName(string name); }\npublic class UserRepository : IUserRepository { public string FindByName(string name) { return name; } }\n',
  'Api/Program.cs': 'services.AddScoped<ITokenService, JwtTokenService>();\nservices.AddScoped<IUserRepository, UserRepository>();\n',
  'Api/obj/Debug/Generated.cs': 'public class Generated { }\n',
};

test('engine: C# controller reaches the DI-registered implementation and its repository', { skip }, async () => {
  const p = project(CS); const c = mk();
  try {
    const plan = await planTracepoints({ root: p.root, paths: p.paths, entry: { file: 'Api/Controllers/AuthController.cs', fn: 'AuthController.Login' }, client: c });
    assert.equal(plan.via, 'rust');
    assert.deepEqual(plan.chain.map((x) => [x.fn, x.via]), [['AuthController.Login', 'entry'], ['JwtTokenService.GenerateToken', 'di'], ['UserRepository.FindByName', 'di']]);
    const login = plan.points.find((x) => x.name === 'AuthController.Login');
    assert.deepEqual([login.role, login.line, login.capture], ['entry', 10, ['dto']]);
    assert.equal(plan.points.find((x) => x.name === 'UserRepository.FindByName').role, 'data');
    assert.ok(plan.skipped.some((s) => s.fn === '_logger.LogInformation' && /external library/.test(s.why)));
  } finally { await c.stop(); p.done(); }
});

test('engine: an unknown entry is reported, not guessed; bad params are rejected', { skip }, async () => {
  const p = project(TINY); const c = mk();
  try {
    const plan = await planTracepoints({ root: p.root, paths: p.paths, entry: { file: 'src/handler.js', fn: 'nope' }, client: c });
    assert.deepEqual([plan.chain.length, plan.points.length], [0, 0]);
    assert.match(plan.notes[0], /not found/);
    await assert.rejects(c.request('plan.tracepoints', { root: p.root, paths: p.paths }), /entry/);
    const outside = await c.request('plan.tracepoints', { root: p.root, paths: ['../x.js'], entry: { file: '../x.js', line: 1 } });
    assert.equal(outside.chain.length, 0, 'a path that leaves the root is never read');
  } finally { await c.stop(); p.done(); }
});

test('protocol: plan.tracepoints is advertised and answers over the raw NDJSON wire', { skip }, async () => {
  const p = project(TINY);
  const child = spawn(ensureEngineBinary(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = []; let buf = '';
  child.stdout.setEncoding('utf8');
  const waiting = [];
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); lines.push(m); waiting.splice(0).forEach((w) => w()); } });
  const reply = async (id) => { for (let n = 0; n < 100; n++) { const m = lines.find((x) => x.id === id); if (m) return m; await new Promise((r) => { waiting.push(r); setTimeout(r, 100); }); } throw new Error('no reply'); };
  try {
    child.stdin.write(`${JSON.stringify({ v: 1, id: 1, method: 'hello', params: {} })}\n`);
    assert.ok((await reply(1)).result.capabilities.includes('plan.tracepoints'));
    child.stdin.write(`${JSON.stringify({ v: 1, id: 2, method: 'plan.tracepoints', params: { root: p.root, paths: p.paths, entry: { file: 'src/handler.js', fn: 'checkout' }, maxDepth: 99, maxPoints: 99 } })}\n`);
    const r = await reply(2);
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.result).sort(), ['chain', 'notes', 'points', 'skipped', 'stats']);
    assert.deepEqual(Object.keys(r.result.chain[0]).sort(), ['depth', 'endLine', 'file', 'fn', 'line', 'via']);
    assert.ok(r.result.points.length <= 8);
    child.stdin.write(`${JSON.stringify({ v: 1, id: 3, method: 'plan.tracepoints', params: { root: p.root, paths: p.paths } })}\n`);
    const bad = await reply(3);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'invalid_params');
  } finally { child.stdin.end(); setTimeout(() => child.kill(), 3000).unref(); p.done(); }
});

test('fallback: without the engine the JavaScript planner gives the same shape and says via js', async () => {
  const index = buildIndex(LOGIN, { git: false });
  const entry = resolveRoute(index, 'POST /api/login', { root: LOGIN });
  const plan = await planTracepoints({ root: LOGIN, index, entry, client: null });
  assert.equal(plan.via, 'js');
  assert.ok(plan.fallbackReason);
  assert.deepEqual(Object.keys(plan).sort(), ['chain', 'fallbackReason', 'notes', 'points', 'skipped', 'stats', 'via']);
  const names = plan.points.map((p) => p.name);
  for (const want of ['loginController', 'authenticate', 'findUserByEmail']) assert.ok(names.includes(want), `${want} in ${names}`);
  assert.equal(plan.points[0].name, 'loginController');
  assert.deepEqual(plan.points[0].capture, ['req']);
  assert.ok(plan.points.every((p) => p.capture.every((n) => !/pass|email/i.test(n))));
  assert.match(plan.notes[0], /less exact/);
  assert.deepEqual(paramsFromBody('export async function f(a, { b, c: d }, e = 1) {\n  return 1;\n}', 'f'), ['a', 'b', 'd', 'e']);
  assert.deepEqual(paramsFromBody('public IActionResult Login(LoginDto dto, int n)\n{', 'Login'), ['dto', 'n']);
  assert.match(planWithJs({ index: { symbols: [], calls: [] }, entry: { file: 'a.js', fn: 'x' } }).notes.join(' '), /not found/);
});

test('routes resolve through the index; a bad route is a plain error', () => {
  const index = buildIndex(LOGIN, { git: false });
  assert.equal(resolveRoute(index, 'POST /api/nothing', { root: LOGIN }), null);
  assert.equal(resolveRoute(index, 'GET /api/login', { root: LOGIN }), null);
  assert.deepEqual(parseRoute('post /api/login'), { method: 'POST', path: '/api/login' });
  assert.throws(() => parseRoute('login please'), /such as "POST \/api\/login"/);
});

test('debug session picks manual points first, then the plan, then the failing-trace pick', async () => {
  const store = createTraceStore();
  const T0 = 1_800_000_000_000;
  store.addBatch([
    { type: 'span', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentId: null, kind: 'function', source: 'node', name: 'root', t0: T0, durMs: 50, outcome: 'error', file: 'src/failing.js', line: 9, fn: 'broken', error: { name: 'Error', message: 'x' } },
  ]);
  const planned = { points: [{ file: 'src/planned.js', line: 4, name: 'planned', capture: ['req'], reason: 'r', role: 'entry', depth: 0 }], notes: [], via: 'rust' };
  const calls = [];
  const planner = async (a) => { calls.push(a); return planned; };
  const manual = [{ file: 'src/manual.js', line: 1, capture: [] }];
  const entry = { file: 'src/planned.js', fn: 'planned' };

  const m = await choosePoints({ points: manual, store, entry, planner });
  assert.deepEqual([m.source, m.points[0].file, calls.length], ['manual', 'src/manual.js', 0], 'manual points always win and the planner is not even asked');

  const p = await choosePoints({ points: [], store, entry, planner });
  assert.deepEqual([p.source, p.points[0].file, p.points[0].capture], ['plan', 'src/planned.js', ['req']]);
  assert.equal(calls.length, 1);

  const r = await choosePoints({ points: [], store, route: 'POST /api/login', index: buildIndex(LOGIN, { git: false }), root: LOGIN, planner });
  assert.equal(r.source, 'plan');
  assert.equal(calls.at(-1).entry.fn, 'loginController', 'a route is resolved through the index before planning');

  const empty = async () => ({ points: [], notes: ['nothing here'] });
  const f1 = await choosePoints({ points: [], store, entry, planner: empty });
  assert.equal(f1.source, 'trace', 'an empty plan falls through to the failing recording');
  assert.match(f1.notes.join(' '), /nothing here/);
  const boom = async () => { throw new Error('engine exploded'); };
  const f2 = await choosePoints({ points: undefined, store, entry, planner: boom });
  assert.equal(f2.source, 'trace');
  assert.match(f2.notes.join(' '), /engine exploded/);
  const f3 = await choosePoints({ store, route: 'POST /nope', index: buildIndex(LOGIN, { git: false }), root: LOGIN, planner });
  assert.equal(f3.source, 'trace');
  assert.match(f3.notes.join(' '), /was not found in the index/);
  const none = await choosePoints({ store: createTraceStore(), planner });
  assert.deepEqual([none.source, none.points], ['none', []]);

  const fake = { async request(_m, params) { return { hits: 0, dropped: 0, points: params.points.map((q) => ({ file: q.file, line: q.line, resolved: true })) }; } };
  const w = await watchProcess({ client: fake, store, port: 9229, entry, planner, durationMs: 1000 });
  assert.equal(w.pointsSource, 'plan');
  assert.equal(w.points[0].file, 'src/planned.js');
});
