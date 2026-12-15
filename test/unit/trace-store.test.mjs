// The trace stores: one behavioural contract run against BOTH implementations (memory and SQLite), then what only
// the durable one promises: persistence, retention, migration, recovery, atomic batches, staleness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newSpanId, newTraceId } from '../../src/trace/ids.js';
import { createTraceStore } from '../../src/trace/store.js';
import { createSqliteTraceStore, TRACE_SCHEMA_VERSION } from '../../src/trace/sqlite-store.js';
import { openTraceStore } from '../../src/trace/open.js';

const dir = () => mkdtempSync(join(tmpdir(), 'eib-tstore-'));
const T0 = Date.now();
const span = (o = {}) => ({ type: 'span', traceId: newTraceId(), spanId: newSpanId(), parentId: null, kind: 'function', source: 'node', name: 'f', t0: T0, durMs: 5, outcome: 'ok', ...o });
const IMPLS = { memory: (o) => createTraceStore(o), sqlite: (o) => createSqliteTraceStore({ path: ':memory:', ...o }) };

for (const [label, make] of Object.entries(IMPLS)) {
  test(`[${label}] a trace is assembled from batches: tree, order, summary`, () => {
    const s = make();
    const traceId = newTraceId(); const root = newSpanId(); const a = newSpanId();
    s.addBatch([span({ traceId, spanId: a, parentId: root, name: 'child', t0: T0 + 2, durMs: 3, file: 'x.js', line: 4 })]);
    assert.equal(s.get(traceId).roots[0].orphan, true, 'a span whose parent has not arrived yet is shown as an orphan root, not hidden');
    s.addBatch([span({ traceId, spanId: root, name: 'GET /a', kind: 'http.server', t0: T0, durMs: 10, attrs: { 'http.status': 500 }, outcome: 'error', error: { name: 'E', message: 'boom' } }), span({ traceId, spanId: newSpanId(), parentId: a, name: 'leaf', t0: T0 + 3, durMs: 1, source: 'browser' })]);
    const t = s.get(traceId);
    assert.deepEqual([t.name, t.spans, t.errors, t.sources], ['GET /a', 3, 1, ['browser', 'node']]);
    assert.equal(t.roots.length, 1);
    assert.deepEqual(t.roots[0].children.map((c) => c.name), ['child']);
    assert.deepEqual(t.roots[0].children[0].children.map((c) => c.name), ['leaf']);
    assert.equal(t.roots[0].error.message, 'boom');
    assert.deepEqual(t.requests, ['GET /a']);
    assert.ok(t.durMs >= 10 && t.durMs < 11);
    assert.deepEqual(s.list({ limit: 5 }).map((x) => x.traceId), [traceId]);
    assert.equal(s.get('0'.repeat(31) + '1'), null);
    s.close();
  });

  test(`[${label}] validation, provenance, secrets and idempotency`, () => {
    const s = make();
    const good = span({ provenance: 'static', attrs: { token: 'sk-ant-api03-' + 'x'.repeat(40), who: 'a@b.co' } });
    const r = s.addBatch([good, good, { type: 'span', traceId: 'bad' }, 'junk', null, { type: 'manifest', file: 'a.js', functions: [{ name: 'f', line: 1, endLine: 2 }], skipped: [{ reason: 'generator', line: 3, name: 'g' }] }]);
    assert.deepEqual([r.accepted, r.rejected], [3, 3], 'the duplicate counts as accepted but is stored once');
    const t = s.get(good.traceId);
    assert.equal(t.spans, 1);
    assert.equal(t.spansFlat[0].provenance, 'observed');
    assert.doesNotMatch(JSON.stringify(t), /xxxxxxxx|a@b\.co/);
    assert.deepEqual(s.coverage().map((m) => [m.file, m.functions.length, m.skipped[0].reason]), [['a.js', 1, 'generator']]);
    assert.equal(s.addBatch('nope').accepted, 0);
    s.close();
  });

  test(`[${label}] limits: per-trace cap, batch cap, clear keeps instrumentation manifests`, () => {
    const s = make({ maxSpansPerTrace: 20 });
    const id = newTraceId();
    const r = s.addBatch(Array.from({ length: 50 }, () => span({ traceId: id })));
    assert.deepEqual([r.accepted, r.rejected], [20, 30]);
    assert.equal(s.get(id).truncated, 30);
    assert.equal(s.addBatch(Array.from({ length: 2500 }, () => span())).rejected >= 500, true, 'a batch is capped at 2000 events');
    s.addBatch([{ type: 'manifest', file: 'm.js', functions: [{ name: 'f', line: 1, endLine: 1 }] }]);
    assert.ok(s.clear().cleared >= 20);
    assert.equal(s.list().length, 0);
    assert.equal(s.coverage().length, 1, 'manifests survive a clear');
    s.close();
  });

  test(`[${label}] evidence goes stale when the code changed after it was recorded`, () => {
    let hashes = { 'a.js': 'h1', 'b.js': 'h1' };
    const s = make({ hashes: () => hashes });
    const traceId = newTraceId();
    s.addBatch([span({ traceId, name: 'a', file: 'a.js', line: 1 }), span({ traceId, name: 'b', file: 'b.js', line: 1 }), span({ traceId, name: 'nofile' })]);
    assert.equal(s.get(traceId).staleSpans, 0);
    hashes = { 'a.js': 'h2', 'b.js': 'h1' }; // a.js was edited; b.js was not
    const t = s.get(traceId);
    const by = Object.fromEntries(t.spansFlat.map((x) => [x.name, x]));
    assert.equal(by.a.stale, true);
    assert.equal(by.b.stale, false);
    assert.equal('stale' in by.nofile, false, 'a span with no source location has nothing to go stale');
    assert.equal(t.staleSpans, 1);
    hashes = { 'b.js': 'h1' }; // a.js is gone
    assert.equal(s.get(traceId).spansFlat.find((x) => x.name === 'a').stale, true, 'a deleted file is stale too');
    s.close();
  });
}

// ---------- the durable store ----------
test('[sqlite] traces and instrumentation manifests survive a restart', () => {
  const path = join(dir(), 'traces.db');
  let s = createSqliteTraceStore({ path });
  const traceId = newTraceId();
  s.addBatch([span({ traceId, name: 'GET /persist', kind: 'http.server' }), { type: 'manifest', file: 'm.js', functions: [{ name: 'f', line: 1, endLine: 2 }] }]);
  s.close();
  s = createSqliteTraceStore({ path });
  assert.equal(s.get(traceId).name, 'GET /persist');
  assert.equal(s.coverage()[0].file, 'm.js');
  assert.equal(s.stats().durable, true);
  assert.equal(s.stats().schema, TRACE_SCHEMA_VERSION);
  s.close();
});

test('[sqlite] retention: by age, by trace count and by total spans; the newest survive', () => {
  const now = Date.now();
  const s = createSqliteTraceStore({ path: ':memory:', maxAgeDays: 1, maxTraces: 5, maxSpans: 1000, clock: () => now });
  const old = newTraceId();
  s.addBatch([span({ traceId: old, t0: now - 3 * 864e5 })]);
  const ids = [];
  for (let i = 0; i < 8; i++) { const id = newTraceId(); ids.push(id); s.addBatch([span({ traceId: id, t0: now - 1000 + i })]); }
  s.prune();
  assert.equal(s.get(old), null, 'older than the retention window');
  assert.equal(s.list({ limit: 50 }).length, 5, 'capped by trace count');
  assert.equal(s.get(ids[0]), null, 'oldest first');
  assert.ok(s.get(ids[7]));
  const t = createSqliteTraceStore({ path: ':memory:', maxSpans: 30, maxTraces: 100 });
  for (let i = 0; i < 10; i++) t.addBatch(Array.from({ length: 10 }, () => span({ traceId: ids[i] || newTraceId() })));
  t.prune();
  assert.ok(t.stats().spans <= 30, `spans bounded: ${t.stats().spans}`);
  assert.ok(t.stats().evicted > 0);
});

test('[sqlite] a batch is atomic: if it fails part-way nothing of it is stored', () => {
  const path = join(dir(), 'traces.db');
  const s = createSqliteTraceStore({ path });
  const id = newTraceId();
  const poison = span({ traceId: id });
  Object.defineProperty(poison, 'attrs', { get() { throw new Error('boom mid-batch'); }, enumerable: true });
  assert.throws(() => s.addBatch([span({ traceId: id, name: 'first' }), span({ traceId: id, name: 'second' }), poison]), /boom mid-batch/);
  assert.equal(s.get(id), null, 'no partial batch is visible');
  assert.equal(s.stats().spans, 0);
  s.addBatch([span({ traceId: id })]);
  assert.equal(s.get(id).spans, 1, 'and the store keeps working');
  s.close();
});

test('[sqlite] recovery: a corrupt file is moved aside (never deleted) and replaced, and the store says so', () => {
  const d = dir(); const path = join(d, 'traces.db');
  writeFileSync(path, 'this is not a database, it is a disk full of regret'.repeat(200));
  const s = createSqliteTraceStore({ path });
  assert.ok(s.recovered, 'recovery is reported');
  assert.match(s.recovered.movedTo, /traces\.db\.corrupt-\d+$/);
  assert.equal(existsSync(s.recovered.movedTo), true, 'the original is kept for inspection');
  assert.equal(s.stats().recovered.reason.length > 0, true);
  s.addBatch([span()]);
  assert.equal(s.stats().spans, 1, 'a working fresh database');
  s.close();
});

test('[sqlite] a database from a NEWER version is moved aside rather than misread or damaged', () => {
  const d = dir(); const path = join(d, 'traces.db');
  const x = new DatabaseSync(path);
  x.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '99');");
  x.close();
  const s = createSqliteTraceStore({ path });
  assert.equal(s.recovered.reason, 'newer schema');
  assert.ok(readdirSync(d).some((f) => f.includes('.corrupt-')));
  s.close();
});

test('[sqlite] a database created by an older version is migrated in place: data kept, new writes work', async () => {
  const d = dir(); const path = join(d, 'traces.db');
  const old = new DatabaseSync(path);
  // exactly the version-1 schema, as an earlier build created it
  old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '1');
    CREATE TABLE traces (trace_id TEXT PRIMARY KEY, name TEXT NOT NULL, t0 REAL NOT NULL, dur_ms REAL NOT NULL, spans INTEGER NOT NULL, errors INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, sources TEXT NOT NULL, kinds TEXT NOT NULL, requests TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE spans (trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT, kind TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, t0 REAL NOT NULL, dur_ms REAL NOT NULL, outcome TEXT NOT NULL, file TEXT, line INTEGER, fn TEXT, location_source TEXT, parent_known INTEGER NOT NULL DEFAULT 1, pid INTEGER, file_hash TEXT, attrs TEXT, error TEXT, args TEXT, ret TEXT, PRIMARY KEY (trace_id, span_id)) WITHOUT ROWID;
    CREATE TABLE manifests (source TEXT NOT NULL, file TEXT NOT NULL, functions TEXT NOT NULL, skipped TEXT NOT NULL, whole TEXT, seen INTEGER NOT NULL, PRIMARY KEY (source, file)) WITHOUT ROWID;`);
  const traceId = newTraceId(); const spanId = newSpanId();
  old.prepare("INSERT INTO traces VALUES (?, 'GET /old', ?, 5, 1, 0, 0, '[\"node\"]', '[\"http.server\"]', '[\"GET /old\"]', ?)").run(traceId, T0, T0);
  old.prepare("INSERT INTO spans (trace_id, span_id, parent_id, kind, source, name, t0, dur_ms, outcome) VALUES (?, ?, NULL, 'http.server', 'node', 'GET /old', ?, 5, 'ok')").run(traceId, spanId, T0);
  old.close();
  const s = createSqliteTraceStore({ path });
  assert.equal(s.recovered, null, 'an OLD database is upgraded, not set aside');
  assert.equal(s.stats().schema, TRACE_SCHEMA_VERSION);
  assert.equal(s.get(traceId).name, 'GET /old', 'existing data is intact');
  s.addBatch([span({ traceId, name: 'later child', parentId: spanId, t0: T0 + 1 })]);
  const t = s.get(traceId);
  assert.deepEqual([t.name, t.spans], ['GET /old', 2], 'a new write to an old trace folds into its summary and keeps its title');
  s.close();
});

test('[sqlite] a trace is titled by its real root (a span with no parent), even if a child arrives first', () => {
  const s = createSqliteTraceStore({ path: ':memory:' });
  const traceId = newTraceId(); const root = newSpanId();
  s.addBatch([span({ traceId, name: 'server work', parentId: root, t0: T0 + 5, kind: 'http.server' })]);
  assert.equal(s.list()[0].name, 'server work', 'until the root is seen, the earliest span names it');
  s.addBatch([span({ traceId, spanId: root, name: 'click button#go', parentId: null, t0: T0, kind: 'dom.event', source: 'browser' })]);
  const t = s.list()[0];
  assert.deepEqual([t.name, t.spans, t.sources.join('+')], ['click button#go', 2, 'browser+node']);
  s.close();
});

test('[sqlite] reopening an existing current-version database does not rebuild it', () => {
  const path = join(dir(), 'traces.db');
  let s = createSqliteTraceStore({ path });
  s.addBatch([span()]);
  s.close();
  s = createSqliteTraceStore({ path });
  assert.equal(s.recovered, null);
  assert.equal(s.stats().spans, 1);
  s.close();
});

test('[sqlite] two connections can use the same file (the server reads while the app reports)', () => {
  const path = join(dir(), 'traces.db');
  const a = createSqliteTraceStore({ path });
  const b = createSqliteTraceStore({ path });
  const id = newTraceId();
  a.addBatch([span({ traceId: id })]);
  assert.equal(b.get(id).spans, 1);
  b.close(); a.close();
});

test('openTraceStore: durable when a path is given, memory otherwise, memory with a warning if the path is unusable', () => {
  const d = dir();
  const durable = openTraceStore({ path: join(d, 'traces.db') });
  assert.equal(durable.stats().durable, true);
  durable.close();
  assert.equal(openTraceStore({ path: null }).stats().durable, false);
  const warnings = [];
  const fallback = openTraceStore({ path: join(d, 'no', 'such', 'dir', 'traces.db'), warn: (m) => warnings.push(m) });
  assert.equal(fallback.stats().durable, false);
  assert.match(warnings[0], /memory only/);
  // Retention settings come from the environment; nonsense values are ignored rather than breaking the store.
  const limited = openTraceStore({ path: ':memory:', env: { EXPLAIN_TRACE_RETENTION_DAYS: '3', EXPLAIN_TRACE_MAX_SPANS: '7', EXPLAIN_TRACE_MAX_TRACES: 'abc' } });
  assert.equal(limited.stats().schema, TRACE_SCHEMA_VERSION);
  for (let i = 0; i < 5; i++) limited.addBatch(Array.from({ length: 5 }, () => span()));
  limited.prune();
  assert.ok(limited.stats().spans <= 7, `EXPLAIN_TRACE_MAX_SPANS=7 applies: ${limited.stats().spans}`);
});

// ---------- through the server ----------
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';

function appServer(indexPath) {
  const handler = createExplainHandler({ indexPath, askFn: async () => 'x', dev: 'open', knowledge: false, perMinute: 0 });
  const server = http.createServer((req, res) => handler(req, res));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    handler, server,
    call: (path, body) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : undefined;
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method: body ? 'POST' : 'GET', path: `/explain/${path}`, agent: false, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t || 'null') })); });
      req.on('error', reject); req.end(data);
    }),
    async stop() { await new Promise((r2) => server.close(r2)); handler.close(); },
  })));
}

test('[server] with an index on disk, traces are durable across a server restart (.explain/traces.db)', async () => {
  const repo = dir();
  mkdirSync(join(repo, '.explain'));
  writeFileSync(join(repo, 'a.js'), 'export function a() {\n  return 1;\n}\n');
  const indexPath = join(repo, '.explain', 'index.json');
  writeFileSync(indexPath, JSON.stringify(buildIndex(repo, { git: false })));
  let app = await appServer(indexPath);
  const traceId = newTraceId();
  assert.equal((await app.call('trace/ingest', { events: [span({ traceId, name: 'a', file: 'a.js', line: 1 })] })).json.accepted, 1);
  assert.equal((await app.call('trace/list')).json.stats.durable, true);
  await app.stop();
  assert.ok(existsSync(join(repo, '.explain', 'traces.db')));
  app = await appServer(indexPath);
  const got = await app.call(`trace/get?id=${traceId}`);
  assert.equal(got.json.trace.name, 'a', 'the recording survived the restart');
  await app.stop();
});

test('[server] after the code is edited and re-indexed, spans recorded against the old code are reported stale', async () => {
  const repo = dir();
  mkdirSync(join(repo, '.explain'));
  writeFileSync(join(repo, 'a.js'), 'export function a() {\n  return 1;\n}\n');
  writeFileSync(join(repo, 'b.js'), 'export function b() {\n  return 2;\n}\n');
  const indexPath = join(repo, '.explain', 'index.json');
  writeFileSync(indexPath, JSON.stringify(buildIndex(repo, { git: false })));
  const app = await appServer(indexPath);
  const traceId = newTraceId();
  await app.call('trace/ingest', { events: [span({ traceId, name: 'a', file: 'a.js', line: 1 }), span({ traceId, name: 'b', file: 'b.js', line: 1 })] });
  assert.equal((await app.call(`trace/get?id=${traceId}`)).json.trace.staleSpans, 0);
  writeFileSync(join(repo, 'a.js'), '// moved down\nexport function a() {\n  return 1;\n}\n');
  writeFileSync(indexPath, JSON.stringify(buildIndex(repo, { git: false })));
  const future = new Date(Date.now() + 5000); // make the reload see a newer mtime on any filesystem
  (await import('node:fs')).utimesSync(indexPath, future, future);
  const t = (await app.call(`trace/get?id=${traceId}`)).json.trace;
  assert.equal(t.staleSpans, 1);
  assert.equal(t.spansFlat.find((s) => s.name === 'a').stale, true);
  assert.equal(t.spansFlat.find((s) => s.name === 'b').stale, false, 'untouched code is still trusted');
  await app.stop();
});
