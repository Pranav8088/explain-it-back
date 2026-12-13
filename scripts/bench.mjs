// Benchmarks. Real measurements on this machine, printed as JSON; nothing is estimated or copied from elsewhere.
//   node scripts/bench.mjs parse [--large]     Rust engine vs JavaScript extractor on synthetic projects (3k, 30k, with --large also 100k files)
//   node scripts/bench.mjs overhead            request latency/throughput of the fixture app: plain vs recorded (basic, detailed)
//   node scripts/bench.mjs store               trace ingestion and read latency: memory store vs SQLite
//   node scripts/bench.mjs recorder            the recorder's own hot path
//   node scripts/bench.mjs harness             runtime-evidence construction time vs trace size
// Method notes are in docs/architecture/benchmarks.md. Medians and p95 come from repeated runs; the first run is a warm-up and is dropped.
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const arg = process.argv[2];
const flags = new Set(process.argv.slice(3));
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const stat = (xs) => ({ n: xs.length, median: +q(xs, 50).toFixed(2), p95: +q(xs, 95).toFixed(2), min: +Math.min(...xs).toFixed(2), max: +Math.max(...xs).toFixed(2) });
const env = () => {
  let rustc = null; try { rustc = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(); } catch { /* not installed */ }
  return { os: `${platform()} ${release()}`, cpu: cpus()[0].model.trim(), cores: cpus().length, ramGB: +(totalmem() / 2 ** 30).toFixed(1), node: process.version, rustc };
};
const rssMB = (pid) => { try { const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' }); return Math.round(Number(out.trim()) / 2 ** 20); } catch { return null; } };

function makeProject(n) {
  const root = mkdtempSync(join(tmpdir(), `eib-bench-${n}-`));
  const paths = [];
  for (let i = 0; i < n; i++) {
    const dir = join(root, `pkg${i % 200}`, `m${i % 17}`);
    mkdirSync(dir, { recursive: true });
    paths.push(`pkg${i % 200}/m${i % 17}/f${i}.js`);
    const body = [`import { util${i % 50} } from '../../util/u${i % 50}.js';`, `import fs from 'node:fs';`, '',
      `export class Service${i} {`, `  constructor(db) { this.db = db; }`, `  async load(id) { const row = await this.db.find(id); return util${i % 50}(row); }`, `  save(row) { fs.writeFileSync('x', JSON.stringify(row)); return row; }`, `}`, '',
      `export function handle${i}(req, res) {`, `  const svc = new Service${i}(req.db);`, `  const out = svc.load(req.params.id);`, `  res.json(out);`, `  return out;`, `}`, '',
      `export const helper${i} = (a, b) => {`, `  if (a > b) { return a - b; }`, `  return b - a;`, `};`, ''].join('\n');
    writeFileSync(join(dir, `f${i}.js`), body);
  }
  return { root, paths };
}

async function parseBench() {
  const { EngineClient } = await import('../src/engine/client.js');
  const { parseWithJs } = await import('../src/engine/parse.js');
  const { resolveEngineBinary } = await import('../src/engine/binary.js');
  const bin = resolveEngineBinary();
  if (!bin.path) { console.log(JSON.stringify({ error: `no engine binary: ${bin.reason}` })); return; }
  const sizes = flags.has('--large') ? [3000, 30000, 100000] : [3000, 30000];
  const results = [];
  for (const n of sizes) {
    const t0 = performance.now();
    const { root, paths } = makeProject(n);
    const gen = performance.now() - t0;
    const rustRuns = []; const jsRuns = []; let rustStats; let engineRss = null; let peakNodeRss = 0;
    const runs = n >= 100000 ? 2 : 4;
    for (let r = 0; r < runs; r++) {
      const c = new EngineClient({ binary: bin.path });
      await c.start();
      let files = 0;
      const t1 = performance.now();
      const res = await c.request('index.parse', { root, paths }, { timeoutMs: 600000, onProgress: (d) => { if (d.kind === 'files') files += d.files.length; } });
      const dt = performance.now() - t1;
      engineRss = rssMB(c.info.pid) ?? engineRss;
      peakNodeRss = Math.max(peakNodeRss, process.memoryUsage().rss / 2 ** 20);
      if (r > 0) rustRuns.push(dt);
      rustStats = { ...res.stats, delivered: files };
      await c.stop();
      const t2 = performance.now();
      const js = parseWithJs({ root, paths });
      if (r > 0) jsRuns.push(performance.now() - t2);
      if (js.files.length !== n) throw new Error(`js parsed ${js.files.length} of ${n}`);
    }
    results.push({ files: n, generatedInMs: Math.round(gen), rust: { ms: stat(rustRuns), filesPerSec: Math.round(n / (q(rustRuns, 50) / 1000)), engineRssMB: engineRss, stats: rustStats }, js: { ms: stat(jsRuns), filesPerSec: Math.round(n / (q(jsRuns, 50) / 1000)) }, nodeRssMBAfter: Math.round(peakNodeRss), speedup: +(q(jsRuns, 50) / q(rustRuns, 50)).toFixed(2) });
    rmSync(root, { recursive: true, force: true });
    console.error(`done ${n}`);
  }
  console.log(JSON.stringify({ env: env(), parse: results }, null, 1));
}

function startApp(mode, sinkPort) {
  return new Promise((resolve, reject) => {
    const app = join(ROOT, 'test', 'fixtures', 'trace-app');
    const args = mode === 'plain' ? [join(app, 'server.js')] : ['--import', pathToFileURL(join(ROOT, 'src', 'trace', 'register.js')).href, join(app, 'server.js')];
    const child = spawn(process.execPath, args, { cwd: app, windowsHide: true, env: { ...process.env, PORT: '0', EXPLAIN_NO_DOTENV: '1', EXPLAIN_TRACE_LEVEL: mode === 'plain' ? 'off' : mode, EXPLAIN_TRACE_ROOT: app, EXPLAIN_TRACE_SINK: `http://127.0.0.1:${sinkPort}/explain/trace/ingest` } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; const m = /LISTENING (\d+)/.exec(out); if (m) resolve({ child, port: Number(m[1]) }); });
    child.on('exit', (c) => reject(new Error(`app exited ${c}`)));
    setTimeout(() => reject(new Error('app did not start')), 15000);
  });
}
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const hit = (port, path) => new Promise((resolve, reject) => { const t = performance.now(); http.get({ host: '127.0.0.1', port, path, agent }, (res) => { res.resume(); res.on('end', () => resolve(performance.now() - t)); }).on('error', reject); });
async function load(port, path, total, concurrency) {
  const lat = []; let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) { next++; lat.push(await hit(port, path)); } }));
  return { lat, secs: (performance.now() - t0) / 1000 };
}

async function overheadBench() {
  // A sink that accepts and discards, so recording cost is measured without a real server's work on the same CPU.
  let received = 0;
  const sink = http.createServer((req, res) => { req.on('data', (d) => { received += d.length; }); req.on('end', () => res.end('{"accepted":1}')); });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  const out = [];
  for (const mode of ['plain', 'basic', 'detailed']) {
    const runs = [];
    for (let r = 0; r < 4; r++) {
      const { child, port } = await startApp(mode, sink.address().port);
      await load(port, '/api/orders/1', 300, 8); // warm-up
      const { lat, secs } = await load(port, '/api/orders/1', 4000, 8);
      const rss = rssMB(child.pid);
      if (r > 0) runs.push({ latency: stat(lat), rps: Math.round(lat.length / secs), rssMB: rss });
      child.kill();
      await new Promise((res) => setTimeout(res, 200));
    }
    out.push({ mode, medianOfRuns: { p50ms: +q(runs.map((x) => x.latency.median), 50).toFixed(2), p95ms: +q(runs.map((x) => x.latency.p95), 50).toFixed(2), rps: q(runs.map((x) => x.rps), 50), rssMB: q(runs.map((x) => x.rssMB ?? 0), 50) } });
  }
  sink.close(); agent.destroy();
  console.log(JSON.stringify({ env: env(), requests: '4000 per run, concurrency 8, GET /api/orders/1 (route -> service -> repository, ~2 ms of timers inside), 3 measured runs per mode (first dropped)', sinkBytesReceived: received, overhead: out }, null, 1));
}

async function storeBench() {
  const { createTraceStore } = await import('../src/trace/store.js');
  const { createSqliteTraceStore } = await import('../src/trace/sqlite-store.js');
  const { newTraceId, newSpanId } = await import('../src/trace/ids.js');
  const mkBatch = (traceId, n) => Array.from({ length: n }, (_, i) => ({ type: 'span', traceId, spanId: newSpanId(), parentId: null, kind: 'function', source: 'node', name: `fn${i % 40}`, t0: Date.now(), durMs: 1 + (i % 7), outcome: 'ok', file: `f${i % 20}.js`, line: 1 + (i % 100), fn: `fn${i % 40}` }));
  const dir = mkdtempSync(join(tmpdir(), 'eib-bench-store-'));
  const res = [];
  for (const [label, make] of [['memory', () => createTraceStore({ maxSpans: 5_000_000 })], ['sqlite (file)', () => createSqliteTraceStore({ path: join(dir, `t-${Math.random()}.db`), maxSpans: 5_000_000, maxTraces: 100000 })]]) {
    const s = make();
    const total = 100_000; const batch = 500; const times = [];
    const traceIds = Array.from({ length: total / 5000 }, () => newTraceId()); // 20 traces of 5000 spans (the per-trace cap)
    const t0 = performance.now();
    for (let i = 0; i < total; i += batch) { const t = performance.now(); s.addBatch(mkBatch(traceIds[Math.floor(i / 5000)], batch)); times.push(performance.now() - t); }
    const secs = (performance.now() - t0) / 1000;
    const list = []; for (let i = 0; i < 20; i++) { const t = performance.now(); s.list({ limit: 50 }); list.push(performance.now() - t); }
    const first = s.list({ limit: 1 })[0];
    const get = []; for (let i = 0; i < 20; i++) { const t = performance.now(); s.get(first.traceId); get.push(performance.now() - t); }
    res.push({ store: label, spansPerSec: Math.round(total / secs), batchMs: stat(times), listMs: stat(list), getMs: stat(get), traceSpans: first.spans, stats: s.stats() });
    s.close?.();
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ env: env(), batch: 500, spans: 100000, store: res }, null, 1));
}

async function recorderBench() {
  const { createRecorder } = await import('../src/trace/recorder.js');
  const { nodeContext } = await import('../src/trace/node.js');
  const res = [];
  for (const level of ['off', 'basic', 'detailed']) {
    const rec = createRecorder({ context: nodeContext(), level, bufferSize: 1000, sink: async () => {} });
    const f = () => 1;
    const N = 200_000;
    const times = [];
    for (let r = 0; r < 5; r++) { const t = performance.now(); for (let i = 0; i < N; i++) rec.run(['f', 'a.js', 1], f, [i, 'x']); if (r) times.push(performance.now() - t); }
    const bare = []; for (let r = 0; r < 5; r++) { const t = performance.now(); for (let i = 0; i < N; i++) f(); if (r) bare.push(performance.now() - t); }
    res.push({ level, nsPerCall: +(q(times, 50) * 1e6 / N).toFixed(0), bareCallNs: +(q(bare, 50) * 1e6 / N).toFixed(1), droppedByRing: rec.stats().dropped });
  }
  console.log(JSON.stringify({ env: env(), callsPerRun: 200000, note: 'ns per instrumented call, including span creation, AsyncLocalStorage switch and ring push; async flush is off the hot path', recorder: res }, null, 1));
}

async function harnessBench() {
  const { createTraceStore } = await import('../src/trace/store.js');
  const { buildRuntimeEvidence } = await import('../src/harness/runtime-evidence.js');
  const { newTraceId, newSpanId } = await import('../src/trace/ids.js');
  const res = [];
  for (const n of [20, 200, 2000]) {
    const s = createTraceStore();
    for (let t = 0; t < 30; t++) {
      const traceId = newTraceId(); const root = newSpanId();
      s.addBatch([{ type: 'span', traceId, spanId: root, parentId: null, kind: 'http.server', source: 'node', name: `GET /r${t}`, t0: Date.now(), durMs: 10, outcome: 'ok' }, ...Array.from({ length: n }, (_, i) => ({ type: 'span', traceId, spanId: newSpanId(), parentId: root, kind: 'function', source: 'node', name: `fn${i}`, fn: `fn${i}`, file: `f${i % 30}.js`, line: i + 1, t0: Date.now(), durMs: 1, outcome: i === 7 ? 'error' : 'ok' }))]);
    }
    const items = Array.from({ length: 12 }, (_, i) => ({ name: `fn${i * 3}`, qname: `fn${i * 3}`, file: `f${(i * 3) % 30}.js`, start: 1, kind: 'function' }));
    const times = [];
    for (let r = 0; r < 12; r++) { const t = performance.now(); buildRuntimeEvidence({ store: s, question: 'what happened in GET /r3 and why did fn7 fail?', items }); if (r) times.push(performance.now() - t); }
    res.push({ spansPerTrace: n + 1, traces: 30, buildMs: stat(times) });
  }
  console.log(JSON.stringify({ env: env(), harness: res }, null, 1));
}

const table = { parse: parseBench, overhead: overheadBench, store: storeBench, recorder: recorderBench, harness: harnessBench };
if (!table[arg]) { console.error('usage: node scripts/bench.mjs parse|overhead|store|recorder|harness [--large]'); process.exit(2); }
await table[arg]();
