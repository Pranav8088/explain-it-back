// The Node client against the real engine: timeouts, cancellation, crash recovery, compatibility, fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineClient, EngineError, runWithFallback, versionAtLeast } from '../../src/engine/index.js';
import { exeName, platformDir, resolveEngineBinary } from '../../src/engine/binary.js';
import { ensureEngineBinary, SKIP_ENGINE } from '../helpers/engine.mjs';

const skip = SKIP_ENGINE;
const mk = (o = {}) => new EngineClient({ binary: ensureEngineBinary(), env: { EXPLAIN_ENGINE_DIAGNOSTICS: '1' }, ...o });
const until = async (fn, ms = 5000) => { for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 20))) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('condition not met in time'); } };

test('start performs the handshake once, even for concurrent callers', { skip }, async () => {
  const c = mk();
  try {
    const [a, b] = await Promise.all([c.start(), c.start()]);
    assert.equal(a.pid, b.pid);
    assert.equal(c.state, 'ready');
    assert.equal(c.info.protocol, 1);
    const h = await c.health();
    assert.equal(h.status, 'ok');
    assert.equal(h.pid, a.pid, 'one process serves every request');
  } finally { await c.stop(); }
  assert.equal(c.state, 'stopped');
});

test('request starts the engine on demand', { skip }, async () => {
  const c = mk();
  try {
    assert.equal(c.state, 'stopped');
    assert.equal((await c.request('health')).status, 'ok');
  } finally { await c.stop(); }
});

test('a timeout rejects, cancels the work in the engine, and leaves the engine healthy', { skip }, async () => {
  const c = mk();
  try {
    await assert.rejects(c.request('diag.sleep', { ms: 10000 }, { timeoutMs: 150 }), (e) => e instanceof EngineError && e.kind === 'timeout' && e.retryable);
    await until(async () => (await c.health()).inFlight === 0);
    assert.equal(c.state, 'ready');
  } finally { await c.stop(); }
});

test('an AbortSignal cancels promptly; progress events arrive while it runs', { skip }, async () => {
  const c = mk();
  try {
    const ctrl = new AbortController();
    const progress = [];
    const p = c.request('diag.sleep', { ms: 10000 }, { signal: ctrl.signal, onProgress: (d) => { progress.push(d); if (progress.length === 2) ctrl.abort(); } });
    const t0 = Date.now();
    await assert.rejects(p, (e) => e.kind === 'cancelled');
    assert.ok(Date.now() - t0 < 3000);
    assert.ok(progress.length >= 2 && progress[0].totalMs === 10000);
    await until(async () => (await c.health()).inFlight === 0);
    await assert.rejects(c.request('diag.sleep', { ms: 10 }, { signal: AbortSignal.abort() }), (e) => e.kind === 'cancelled', 'an already-aborted signal never reaches the engine');
  } finally { await c.stop(); }
});

test('engine-reported errors are EngineErrors with the engine code', { skip }, async () => {
  const c = mk();
  try {
    await assert.rejects(c.request('no.such'), (e) => e.kind === 'remote' && e.code === 'unknown_method');
    await assert.rejects(c.request('diag.sleep', {}), (e) => e.code === 'invalid_params');
    await assert.rejects(c.request('diag.panic'), (e) => e.code === 'internal');
    assert.equal((await c.health()).status, 'ok', 'still the same healthy engine');
  } finally { await c.stop(); }
});

test('concurrent requests are correlated by id, not by order', { skip }, async () => {
  const c = mk();
  try {
    const finished = [];
    const out = await Promise.all([300, 50, 150, 10].map((ms) => c.request('diag.sleep', { ms }).then((r) => { finished.push(ms); return [ms, r.sleptMs]; })));
    for (const [ms, slept] of out) assert.ok(slept >= ms, `request ${ms} got its own answer (slept ${slept})`);
    // Load-independent proof of concurrency: they finish in order of their own duration, not of the order they were sent.
    assert.deepEqual(finished, [10, 50, 150, 300]);
  } finally { await c.stop(); }
});

test('if the engine dies mid-request the request fails as crashed, and the next request restarts it', { skip }, async () => {
  const c = mk();
  try {
    const first = await c.start();
    const p = c.request('diag.sleep', { ms: 10000 });
    await new Promise((r) => setTimeout(r, 100));
    process.kill(first.pid);
    await assert.rejects(p, (e) => e.kind === 'crashed' && e.retryable);
    const h = await c.health();
    assert.equal(h.status, 'ok');
    assert.notEqual(h.pid, first.pid, 'a new process');
  } finally { await c.stop(); }
});

test('a crash loop stops restarting and reports unavailable', { skip }, async () => {
  const c = mk({ maxRestarts: 1 });
  try {
    for (let i = 0; i < 3; i++) {
      let info;
      try { info = await c.start(); } catch (e) { assert.equal(e.kind, 'unavailable'); assert.equal(e.code, 'restart_limit'); return; }
      process.kill(info.pid);
      await until(() => c.state !== 'ready');
    }
    assert.fail('the restart limit was never hit');
  } finally { await c.stop(); }
});

test('stop lets running work finish', { skip }, async () => {
  const c = mk();
  await c.start();
  const work = c.request('diag.sleep', { ms: 300 });
  await new Promise((r) => setTimeout(r, 50));
  await c.stop({ graceMs: 3000 });
  assert.equal((await work).sleptMs >= 300, true);
});

// ---------- availability and compatibility ----------

test('a missing binary is "unavailable", and runWithFallback uses the JavaScript path with the reason', async () => {
  const c = new EngineClient({ binary: join(tmpdir(), 'definitely-not-an-engine.exe') });
  await assert.rejects(c.start(), (e) => e.kind === 'unavailable');
  const r = await runWithFallback({ method: 'health', params: {}, client: c, fallback: () => 'js result' });
  assert.deepEqual([r.value, r.via], ['js result', 'js']);
  assert.match(r.fallbackReason, /could not start|stopped/);
  const none = await runWithFallback({ method: 'health', params: {}, client: null, fallback: () => 'js again' });
  assert.deepEqual([none.value, none.via], ['js again', 'js']);
});

test('runWithFallback does not hide cancellation or engine-reported errors behind the fallback', { skip }, async () => {
  const c = mk();
  try {
    let ran = false;
    await assert.rejects(runWithFallback({ method: 'no.such', params: {}, client: c, fallback: () => { ran = true; } }), (e) => e.code === 'unknown_method');
    assert.equal(ran, false);
    const ok = await runWithFallback({ method: 'health', params: {}, client: c, fallback: () => { ran = true; } });
    assert.equal(ok.via, 'rust');
  } finally { await c.stop(); }
});

function fakeEngine(reply) {
  const dir = mkdtempSync(join(tmpdir(), 'eib-fake-engine-'));
  const file = join(dir, 'fake.mjs');
  writeFileSync(file, `process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);process.stdout.write(JSON.stringify({v:1,id:m.id,ok:true,result:${JSON.stringify(reply)}})+'\\n');}});`);
  return new EngineClient({ binary: process.execPath, args: [file], startTimeoutMs: 3000 });
}

test('an engine speaking another protocol, or too old, is "incompatible" and never used', async () => {
  const wrongProtocol = fakeEngine({ protocol: 2, engine: { name: 'x', version: '9.0.0' }, pid: 1 });
  await assert.rejects(wrongProtocol.start(), (e) => e.kind === 'incompatible' && e.code === 'protocol_mismatch');
  const tooOld = fakeEngine({ protocol: 1, engine: { name: 'x', version: '0.0.1' }, pid: 1 });
  await assert.rejects(tooOld.start(), (e) => e.kind === 'incompatible' && e.code === 'engine_too_old');
  assert.equal(tooOld.state, 'failed');
  const r = await runWithFallback({ method: 'health', params: {}, client: tooOld, fallback: () => 'js' });
  assert.equal(r.via, 'js');
  assert.match(r.fallbackReason, /older than the minimum/);
});

test('versionAtLeast compares numerically, not as text', () => {
  assert.equal(versionAtLeast('0.10.0', '0.9.0'), true);
  assert.equal(versionAtLeast('0.1.0', '0.1.0'), true);
  assert.equal(versionAtLeast('0.1.0-beta', '0.1.0'), true);
  assert.equal(versionAtLeast('0.0.9', '0.1.0'), false);
  assert.equal(versionAtLeast('1.0.0', '0.9.9'), true);
});

test('a packaged engine is run only if its checksum matches the release manifest', async () => {
  const { createHash } = await import('node:crypto');
  const root = mkdtempSync(join(tmpdir(), 'eib-pkgsum-'));
  const dir = join(root, 'engine', 'bin', 'linux-x64');
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'explain-engine');
  writeFileSync(bin, 'genuine engine bytes');
  const r = (o = {}) => resolveEngineBinary({ env: {}, pkgRoot: root, platform: 'linux', arch: 'x64', ...o });
  assert.match(r().reason, /no readable manifest/, 'no manifest: not run');
  const sha = createHash('sha256').update('genuine engine bytes').digest('hex');
  writeFileSync(join(root, 'engine', 'bin', 'manifest.json'), JSON.stringify({ 'linux-x64': { file: 'linux-x64/explain-engine', sha256: sha, version: 'x' } }));
  assert.equal(r().source, 'package');
  writeFileSync(bin, 'tampered bytes');
  assert.match(r().reason, /does not match its recorded checksum/, 'a changed binary is never executed');
  writeFileSync(join(root, 'engine', 'bin', 'manifest.json'), '{}');
  assert.match(r().reason, /no entry for linux-x64/);
});

test('resolveEngineBinary: off, explicit path, packaged binary, dev build, nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'eib-pkg-'));
  const none = resolveEngineBinary({ env: {}, pkgRoot: root, platform: 'linux', arch: 'x64' });
  assert.equal(none.path, null);
  assert.match(none.reason, /no prebuilt engine binary for linux-x64/);
  mkdirSync(join(root, 'engine', 'target', 'release'), { recursive: true });
  writeFileSync(join(root, 'engine', 'Cargo.toml'), '');
  assert.match(resolveEngineBinary({ env: {}, pkgRoot: root, platform: 'linux', arch: 'x64' }).reason, /npm run engine:build/);
  writeFileSync(join(root, 'engine', 'target', 'release', exeName('linux')), '');
  assert.equal(resolveEngineBinary({ env: {}, pkgRoot: root, platform: 'linux', arch: 'x64' }).source, 'dev-build');
  mkdirSync(join(root, 'engine', 'bin', platformDir('linux', 'x64')), { recursive: true });
  writeFileSync(join(root, 'engine', 'bin', platformDir('linux', 'x64'), exeName('linux')), '');
  writeFileSync(join(root, 'engine', 'bin', 'manifest.json'), JSON.stringify({ 'linux-x64': { sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' } })); // sha256 of the empty file
  assert.equal(resolveEngineBinary({ env: {}, pkgRoot: root, platform: 'linux', arch: 'x64' }).source, 'package', 'the packaged binary wins over a dev build');
  assert.equal(resolveEngineBinary({ env: { EXPLAIN_ENGINE: 'off' }, pkgRoot: root, platform: 'linux', arch: 'x64' }).reason, 'disabled by EXPLAIN_ENGINE=off');
  assert.match(resolveEngineBinary({ env: { EXPLAIN_ENGINE_PATH: join(root, 'nope') }, pkgRoot: root }).reason, /does not exist/);
  assert.equal(resolveEngineBinary({ env: { EXPLAIN_ENGINE_PATH: join(root, 'engine', 'Cargo.toml') }, pkgRoot: root }).source, 'env');
  assert.equal(exeName('win32'), 'explain-engine.exe');
});
