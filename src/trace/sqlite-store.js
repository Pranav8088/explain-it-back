// Durable trace store: .explain/traces.db. Same interface as the in-memory store (store.js).
//
// Why a separate file from knowledge.db: the knowledge graph is DERIVED and may be rebuilt from scratch at any time;
// recorded executions are evidence that cannot be regenerated, and they have their own retention. (memory.db is
// separate for the same reason.) The two meet at READ time: a span names a file and line, and the code graph says
// what is there. Spans also remember the file's content hash when they were recorded, so evidence about code that has
// since changed is reported as stale instead of being trusted.
//
// Safety: every batch is ONE transaction (all of it or none, even if the process dies mid-write); the file is checked
// on open and a corrupt or newer-than-us database is moved aside (never deleted) and replaced, and the app says so.
import { chmodSync, existsSync, renameSync } from 'node:fs';
import { openDatabase, transaction } from '../knowledge/sqlite.js';
import { validateManifest, validateSpan } from './schema.js';

export const TRACE_SCHEMA_VERSION = 1;
const MAX_BATCH = 2000;

const MIGRATIONS = {
  1: `
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE traces (
      trace_id TEXT PRIMARY KEY, name TEXT NOT NULL, t0 REAL NOT NULL, dur_ms REAL NOT NULL, spans INTEGER NOT NULL,
      errors INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, sources TEXT NOT NULL, kinds TEXT NOT NULL, requests TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX traces_t0 ON traces (t0 DESC);
    CREATE TABLE spans (
      trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT, kind TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL,
      t0 REAL NOT NULL, dur_ms REAL NOT NULL, outcome TEXT NOT NULL, file TEXT, line INTEGER, fn TEXT, location_source TEXT,
      parent_known INTEGER NOT NULL DEFAULT 1, pid INTEGER, file_hash TEXT, attrs TEXT, error TEXT, args TEXT, ret TEXT,
      PRIMARY KEY (trace_id, span_id)
    ) WITHOUT ROWID;
    CREATE INDEX spans_trace_t0 ON spans (trace_id, t0);
    CREATE INDEX spans_file_line ON spans (file, line);
    CREATE TABLE manifests (
      source TEXT NOT NULL, file TEXT NOT NULL, functions TEXT NOT NULL, skipped TEXT NOT NULL, whole TEXT, seen INTEGER NOT NULL,
      PRIMARY KEY (source, file)
    ) WITHOUT ROWID;
  `,
};

const jparse = (s, d = undefined) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };

function open(path) {
  let recovered = null;
  const aside = (reason) => {
    const dest = `${path}.corrupt-${Date.now()}`;
    for (const suffix of ['', '-wal', '-shm']) { try { if (existsSync(path + suffix)) renameSync(path + suffix, dest + suffix); } catch { /* best effort */ } }
    recovered = { reason, movedTo: dest };
  };
  const tryOpen = () => {
    const db = openDatabase(path);
    const check = db.prepare('PRAGMA quick_check').get();
    if (Object.values(check || {})[0] !== 'ok') { db.close(); throw new Error(`integrity check failed: ${Object.values(check || {})[0]}`); }
    let version = 0;
    try { version = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value || 0); } catch { version = 0; }
    if (version > TRACE_SCHEMA_VERSION) { db.close(); throw Object.assign(new Error(`the trace database is version ${version}, this program understands up to ${TRACE_SCHEMA_VERSION}`), { newer: true }); }
    for (let v = version + 1; v <= TRACE_SCHEMA_VERSION; v++) {
      transaction(db, () => { db.exec(MIGRATIONS[v]); db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(v)); });
    }
    return db;
  };
  let db;
  try { db = tryOpen(); } catch (e) {
    if (path === ':memory:') throw e;
    aside(e.newer ? 'newer schema' : String(e.message || e).slice(0, 200));
    db = tryOpen();
  }
  if (path !== ':memory:') { try { chmodSync(path, 0o600); } catch { /* not supported on every platform */ } }
  return { db, recovered };
}

/**
 * @param {object} o
 * @param {string} o.path                     file path, or ':memory:'
 * @param {() => Record<string,string>|undefined} [o.hashes]  current content hashes by file (the code index's), for staleness
 * @param {number} [o.maxTraces=2000] @param {number} [o.maxSpans=500000] @param {number} [o.maxAgeDays=14] @param {number} [o.maxSpansPerTrace=5000]
 */
export function createSqliteTraceStore({ path, hashes = () => undefined, maxTraces = 2000, maxSpans = 500_000, maxAgeDays = 14, maxSpansPerTrace = 5000, clock = Date.now } = {}) {
  const { db, recovered } = open(path);
  const st = new Map();
  const q = (sql) => { let s = st.get(sql); if (!s) { s = db.prepare(sql); st.set(sql, s); } return s; };
  let evicted = 0;
  let batches = 0;

  function recompute(traceId, truncatedAdd = 0) {
    const a = q('SELECT COUNT(*) AS n, MIN(t0) AS t0, MAX(t0 + dur_ms) AS e, SUM(outcome = \'error\') AS errors FROM spans WHERE trace_id = ?').get(traceId);
    if (!a.n) { q('DELETE FROM traces WHERE trace_id = ?').run(traceId); return; }
    const root = q('SELECT name FROM spans WHERE trace_id = ? AND (parent_id IS NULL OR parent_id NOT IN (SELECT span_id FROM spans WHERE trace_id = ?)) ORDER BY t0 LIMIT 1').get(traceId, traceId);
    const sources = q('SELECT DISTINCT source FROM spans WHERE trace_id = ? ORDER BY source').all(traceId).map((r) => r.source);
    const kinds = q('SELECT DISTINCT kind FROM spans WHERE trace_id = ? ORDER BY kind').all(traceId).map((r) => r.kind);
    const requests = [...new Set(q("SELECT name FROM spans WHERE trace_id = ? AND kind IN ('http.server','http.client') ORDER BY t0 LIMIT 40").all(traceId).map((r) => r.name))].slice(0, 8);
    const prev = q('SELECT truncated FROM traces WHERE trace_id = ?').get(traceId);
    q('INSERT OR REPLACE INTO traces (trace_id, name, t0, dur_ms, spans, errors, truncated, sources, kinds, requests, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(traceId, root?.name || 'trace', a.t0, Math.round((a.e - a.t0) * 1000) / 1000, a.n, a.errors || 0, (prev?.truncated || 0) + truncatedAdd, JSON.stringify(sources), JSON.stringify(kinds), JSON.stringify(requests), clock());
  }

  function prune() {
    transaction(db, () => {
      const drop = (ids) => { for (const id of ids) { evicted += q('SELECT COUNT(*) AS n FROM spans WHERE trace_id = ?').get(id).n; q('DELETE FROM spans WHERE trace_id = ?').run(id); q('DELETE FROM traces WHERE trace_id = ?').run(id); } };
      drop(q('SELECT trace_id FROM traces WHERE t0 < ?').all(clock() - maxAgeDays * 864e5).map((r) => r.trace_id));
      const over = q('SELECT COUNT(*) AS n FROM traces').get().n - maxTraces;
      if (over > 0) drop(q('SELECT trace_id FROM traces ORDER BY updated_at ASC LIMIT ?').all(over).map((r) => r.trace_id));
      let total = q('SELECT COALESCE(SUM(spans), 0) AS n FROM traces').get().n;
      while (total > maxSpans) {
        const oldest = q('SELECT trace_id, spans FROM traces ORDER BY updated_at ASC LIMIT 1').get();
        if (!oldest) break;
        drop([oldest.trace_id]);
        total -= oldest.spans;
      }
    });
  }

  return {
    recovered,
    addBatch(events) {
      const reasons = {};
      let accepted = 0; let rejected = 0;
      const reject = (why) => { rejected++; reasons[why] = (reasons[why] || 0) + 1; };
      if (!Array.isArray(events)) return { accepted: 0, rejected: 0, reasons: { 'events must be an array': 1 } };
      const current = hashes() || {};
      const touched = new Map(); // traceId -> truncated count
      transaction(db, () => {
        for (const raw of events.slice(0, MAX_BATCH)) {
          if (raw?.type === 'manifest') {
            const m = validateManifest(raw);
            if (!m.ok) { reject(m.reason); continue; }
            q('INSERT OR REPLACE INTO manifests (source, file, functions, skipped, whole, seen) VALUES (?,?,?,?,?,?)').run(m.manifest.source, m.manifest.file, JSON.stringify(m.manifest.functions), JSON.stringify(m.manifest.skipped), m.manifest.whole ?? null, clock());
            accepted++;
            continue;
          }
          const v = validateSpan(raw);
          if (!v.ok) { reject(v.reason); continue; }
          const s = v.span;
          if (q('SELECT 1 FROM spans WHERE trace_id = ? AND span_id = ?').get(s.traceId, s.spanId)) { accepted++; continue; } // re-sent batch: idempotent
          if (q('SELECT COUNT(*) AS n FROM spans WHERE trace_id = ?').get(s.traceId).n >= maxSpansPerTrace) { touched.set(s.traceId, (touched.get(s.traceId) || 0) + 1); reject('trace is full'); continue; }
          q('INSERT INTO spans (trace_id, span_id, parent_id, kind, source, name, t0, dur_ms, outcome, file, line, fn, location_source, parent_known, pid, file_hash, attrs, error, args, ret) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(s.traceId, s.spanId, s.parentId, s.kind, s.source, s.name, s.t0, s.durMs, s.outcome, s.file ?? null, s.line ?? null, s.fn ?? null, s.locationSource ?? null, s.parentKnown === false ? 0 : 1, s.pid ?? null,
              s.file ? (current[s.file] ?? null) : null, s.attrs ? JSON.stringify(s.attrs) : null, s.error ? JSON.stringify(s.error) : null, s.args ? JSON.stringify(s.args) : null, s.ret ? JSON.stringify(s.ret) : null);
          if (!touched.has(s.traceId)) touched.set(s.traceId, 0);
          accepted++;
        }
        for (const [id, trunc] of touched) recompute(id, trunc);
      });
      if (events.length > MAX_BATCH) { rejected += events.length - MAX_BATCH; reasons['batch too large'] = events.length - MAX_BATCH; }
      if (++batches % 25 === 0 || accepted > 500) prune();
      return { accepted, rejected, reasons };
    },

    list({ limit = 50 } = {}) {
      return q('SELECT * FROM traces ORDER BY t0 DESC LIMIT ?').all(Math.min(Math.max(1, limit), 200)).map((t) => ({
        traceId: t.trace_id, name: t.name, t0: t.t0, durMs: t.dur_ms, spans: t.spans, truncated: t.truncated, errors: t.errors,
        sources: jparse(t.sources, []), kinds: jparse(t.kinds, []), requests: jparse(t.requests, []),
      }));
    },

    /** The whole trace. A span whose file has changed since it was recorded is marked `stale`: its line may no longer be that code. */
    get(traceId) {
      const t = q('SELECT * FROM traces WHERE trace_id = ?').get(traceId);
      if (!t) return null;
      const current = hashes() || null;
      const spans = q('SELECT * FROM spans WHERE trace_id = ? ORDER BY t0, (t0 + dur_ms)').all(traceId).map((r) => {
        const s = { v: 1, type: 'span', traceId: r.trace_id, spanId: r.span_id, parentId: r.parent_id, kind: r.kind, source: r.source, name: r.name, t0: r.t0, durMs: r.dur_ms, outcome: r.outcome, provenance: 'observed' };
        if (r.file) s.file = r.file;
        if (r.line) s.line = r.line;
        if (r.fn) s.fn = r.fn;
        if (r.location_source) s.locationSource = r.location_source;
        if (!r.parent_known) s.parentKnown = false;
        if (r.pid != null) s.pid = r.pid;
        for (const [k, col] of [['attrs', r.attrs], ['error', r.error], ['args', r.args], ['ret', r.ret]]) { const v = jparse(col); if (v !== undefined) s[k] = v; }
        if (r.file && current && r.file_hash) s.stale = current[r.file] !== r.file_hash; // changed (or removed) since recording
        return s;
      });
      const ids = new Set(spans.map((s) => s.spanId));
      const nodes = new Map(spans.map((s) => [s.spanId, { ...s, children: [] }]));
      const roots = [];
      for (const n of nodes.values()) {
        if (n.parentId && ids.has(n.parentId)) nodes.get(n.parentId).children.push(n);
        else roots.push(Object.assign(n, n.parentId ? { orphan: true } : {}));
      }
      return {
        traceId: t.trace_id, name: t.name, t0: t.t0, durMs: t.dur_ms, spans: t.spans, truncated: t.truncated, errors: t.errors,
        sources: jparse(t.sources, []), kinds: jparse(t.kinds, []), requests: jparse(t.requests, []), staleSpans: spans.filter((s) => s.stale).length, roots, spansFlat: spans,
      };
    },

    coverage() {
      return q('SELECT * FROM manifests ORDER BY file').all().map((m) => ({ type: 'manifest', source: m.source, file: m.file, functions: jparse(m.functions, []), skipped: jparse(m.skipped, []), ...(m.whole ? { whole: m.whole } : {}), seen: m.seen }));
    },

    /** Forgets recorded traces. Instrumentation manifests stay (they describe the running app, not a recording). */
    clear() {
      const n = q('SELECT COUNT(*) AS n FROM spans').get().n;
      transaction(db, () => { db.exec('DELETE FROM spans; DELETE FROM traces;'); });
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* best effort */ }
      return { cleared: n };
    },

    prune,
    stats() {
      return {
        traces: q('SELECT COUNT(*) AS n FROM traces').get().n, spans: q('SELECT COUNT(*) AS n FROM spans').get().n, evicted,
        manifests: q('SELECT COUNT(*) AS n FROM manifests').get().n, durable: path !== ':memory:', schema: TRACE_SCHEMA_VERSION,
        ...(recovered ? { recovered } : {}),
      };
    },
    close() { try { db.close(); } catch { /* already closed */ } },
  };
}
