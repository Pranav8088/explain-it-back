// In-memory trace store with hard bounds. Same interface the SQLite store will implement (Phase 7):
//   addBatch(events) -> {accepted, rejected, reasons}      list({limit}) -> summaries       get(id) -> trace | null
//   coverage() -> instrumentation manifests                clear() (traces only)
// Everything is validated on the way in (schema.js); nothing the sender says about provenance is believed.
import { validateManifest, validateSpan } from './schema.js';

const MAX_BATCH = 2000;
const END = (s) => s.t0 + s.durMs;

export function createTraceStore({ maxSpans = 100_000, maxSpansPerTrace = 5000, maxManifests = 2000, hashes = () => undefined } = {}) {
  const traces = new Map(); // traceId -> {id, spans: Map(spanId -> span), seen, truncated}
  const manifests = new Map(); // `${source}:${file}` -> manifest
  let total = 0;
  let evicted = 0;

  const evictIfNeeded = () => {
    while (total > maxSpans && traces.size > 1) {
      let oldest = null;
      for (const t of traces.values()) if (!oldest || t.seen < oldest.seen) oldest = t;
      total -= oldest.spans.size;
      traces.delete(oldest.id);
      evicted += oldest.spans.size;
    }
  };

  function summarize(t) {
    const spans = [...t.spans.values()];
    const ids = new Set(spans.map((s) => s.spanId));
    const roots = spans.filter((s) => !s.parentId || !ids.has(s.parentId)).sort((a, b) => a.t0 - b.t0);
    const root = roots[0];
    const t0 = Math.min(...spans.map((s) => s.t0));
    const end = Math.max(...spans.map(END));
    return {
      traceId: t.id, name: root?.name || spans[0].name, t0, durMs: Math.round((end - t0) * 1000) / 1000,
      spans: spans.length, truncated: t.truncated || 0, errors: spans.filter((s) => s.outcome === 'error').length,
      sources: [...new Set(spans.map((s) => s.source))].sort(), kinds: [...new Set(spans.map((s) => s.kind))].sort(),
      // The requests this trace made or served (what a developer searches for), capped.
      requests: [...new Set(spans.filter((s) => s.kind === 'http.server' || s.kind === 'http.client').map((s) => s.name))].slice(0, 8),
    };
  }

  return {
    /** @param {unknown[]} events */
    addBatch(events) {
      const reasons = {};
      let accepted = 0; let rejected = 0;
      const reject = (why) => { rejected++; reasons[why] = (reasons[why] || 0) + 1; };
      if (!Array.isArray(events)) return { accepted: 0, rejected: 0, reasons: { 'events must be an array': 1 } };
      for (const raw of events.slice(0, MAX_BATCH)) {
        if (raw?.type === 'manifest') {
          const m = validateManifest(raw);
          if (!m.ok) { reject(m.reason); continue; }
          const key = `${m.manifest.source}:${m.manifest.file}`;
          if (!manifests.has(key) && manifests.size >= maxManifests) { reject('manifest limit'); continue; }
          manifests.set(key, { ...m.manifest, seen: Date.now() });
          accepted++;
          continue;
        }
        const v = validateSpan(raw);
        if (!v.ok) { reject(v.reason); continue; }
        const s = v.span;
        let t = traces.get(s.traceId);
        if (!t) { t = { id: s.traceId, spans: new Map(), seen: 0, truncated: 0 }; traces.set(s.traceId, t); }
        t.seen = Date.now();
        if (t.spans.has(s.spanId)) { accepted++; continue; } // a re-sent batch: idempotent
        if (t.spans.size >= maxSpansPerTrace) { t.truncated++; reject('trace is full'); continue; }
        // Remember what the file looked like when this ran, so evidence about code that has since changed is flagged stale.
        const h = s.file ? (hashes() || {})[s.file] : undefined;
        t.spans.set(s.spanId, h ? { ...s, _fileHash: h } : s);
        total++;
        accepted++;
      }
      if (events.length > MAX_BATCH) { rejected += events.length - MAX_BATCH; reasons['batch too large'] = events.length - MAX_BATCH; }
      evictIfNeeded();
      return { accepted, rejected, reasons };
    },

    list({ limit = 50 } = {}) {
      return [...traces.values()].map(summarize).sort((a, b) => b.t0 - a.t0).slice(0, Math.min(Math.max(1, limit), 200));
    },

    /** The whole trace: spans in start order plus a tree. Orphans (parent never seen) are roots, marked as such. */
    get(traceId) {
      const t = traces.get(traceId);
      if (!t) return null;
      const current = hashes() || null;
      const spans = [...t.spans.values()].sort((a, b) => a.t0 - b.t0 || END(a) - END(b)).map(({ _fileHash, ...s }) => (_fileHash && current && s.file ? { ...s, stale: current[s.file] !== _fileHash } : s));
      const ids = new Set(spans.map((s) => s.spanId));
      const nodes = new Map(spans.map((s) => [s.spanId, { ...s, children: [] }]));
      const roots = [];
      for (const n of nodes.values()) {
        if (n.parentId && ids.has(n.parentId)) nodes.get(n.parentId).children.push(n);
        else roots.push(Object.assign(n, n.parentId ? { orphan: true } : {}));
      }
      return { ...summarize(t), staleSpans: spans.filter((s) => s.stale).length, roots, spansFlat: spans };
    },

    coverage() {
      return [...manifests.values()].sort((a, b) => a.file.localeCompare(b.file));
    },

    /** Forgets recorded traces. Instrumentation manifests stay: they describe the running app (reported once, at load), not a recording. */
    clear() {
      const n = total;
      traces.clear(); total = 0;
      return { cleared: n };
    },

    stats: () => ({ traces: traces.size, spans: total, evicted, manifests: manifests.size, durable: false }),
    close() {},
  };
}
