// Runtime analysis of recorded spans: hot methods, critical path, anomalies, and a diff between two runs.
// The engine implements `runtime.analyze` / `runtime.diff`; the JavaScript below is the reference and the fallback.
// Both return the same shape, and callers are told which one produced it (`via`).
import { EngineError, runWithFallback } from './index.js';

const MAX_SPANS = 200_000; // same cap as the Rust engine
const round = (n) => Math.round(n * 1000) / 1000;
const keyOf = (s) => (s.file ? `${s.file}#${s.fn || s.name}` : (s.fn || s.name));
// The same definition as the Rust engine (engine/crates/runtime): the middle value, or the mean of the two middle values.
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const n = a.length; return n === 0 ? 0 : n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };
// Anomaly thresholds. MUST match engine/crates/runtime/src/lib.rs: the answer may not depend on whether the engine is installed.
const SLOW_ABS_MS = 200; const SLOW_MIN_MS = 20; const SLOW_SHARE = 0.3; const OUTLIER_FACTOR = 3; const OUTLIER_MIN_CALLS = 4; const HOT_COUNT = 10;
const usable = (s) => s && typeof s === 'object' && typeof s.spanId === 'string' && typeof s.name === 'string' && Number.isFinite(s.durMs) && Number.isFinite(s.t0);

/** Reference implementation of `runtime.analyze`. Synchronous and pure. */
export function analyzeSpansJs(input) {
  const all = Array.isArray(input) ? input.slice(0, MAX_SPANS) : [];
  const spans = all.filter(usable);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const kids = new Map();
  for (const s of spans) if (s.parentId && s.parentId !== s.spanId && byId.has(s.parentId)) { if (!kids.has(s.parentId)) kids.set(s.parentId, []); kids.get(s.parentId).push(s); }
  const selfOf = (s) => Math.max(0, s.durMs - (kids.get(s.spanId) || []).reduce((a, c) => a + c.durMs, 0));

  const groups = new Map();
  for (const s of spans) {
    const k = keyOf(s);
    let g = groups.get(k);
    if (!g) { g = { key: k, name: s.fn || s.name, file: s.file || null, line: s.line || null, kind: s.kind, calls: 0, totalMs: 0, selfMs: 0, maxMs: 0, errors: 0 }; groups.set(k, g); }
    g.calls++; g.totalMs += s.durMs; g.selfMs += selfOf(s); g.maxMs = Math.max(g.maxMs, s.durMs);
    if (s.outcome === 'error') g.errors++;
  }
  const methods = [...groups.values()].map((g) => ({ ...g, totalMs: round(g.totalMs), selfMs: round(g.selfMs), maxMs: round(g.maxMs), avgMs: round(g.totalMs / g.calls) })).sort((a, b) => b.selfMs - a.selfMs || a.key.localeCompare(b.key));
  const hot = methods.filter((m) => m.selfMs > 0).slice(0, HOT_COUNT).map((m) => m.key);

  // A span that names itself as its parent is a root (forged input; a recording never does this). Parent cycles are not detected here: the Rust engine reports them.
  const roots = spans.filter((s) => !s.parentId || s.parentId === s.spanId || !byId.has(s.parentId));
  const top = [...roots].sort((a, b) => b.durMs - a.durMs)[0];
  const criticalPath = [];
  for (let cur = top; cur; cur = [...(kids.get(cur.spanId) || [])].sort((a, b) => b.durMs - a.durMs)[0]) criticalPath.push(cur.spanId);

  const rootMs = round(roots.reduce((a, r) => a + r.durMs, 0)); // the sum over all roots, as in the Rust engine
  const durs = new Map();
  for (const s of spans) { const k = keyOf(s); if (!durs.has(k)) durs.set(k, []); durs.get(k).push(s.durMs); }
  const rootOf = (s) => { let cur = s; const seen = new Set(); while (cur.parentId && cur.parentId !== cur.spanId && byId.has(cur.parentId) && !seen.has(cur.spanId)) { seen.add(cur.spanId); cur = byId.get(cur.parentId); } return cur; };
  const anomalies = [];
  for (const s of spans) {
    const key = keyOf(s);
    const rootMs = rootOf(s).durMs;
    if (s.outcome === 'error') anomalies.push({ spanId: s.spanId, key, kind: 'error', reason: s.error ? `${s.error.name || 'Error'}: ${s.error.message || ''}` : 'error', score: 1000 });
    const own = selfOf(s);
    if (own >= SLOW_ABS_MS || (own >= SLOW_MIN_MS && rootMs > 0 && own / rootMs >= SLOW_SHARE)) anomalies.push({ spanId: s.spanId, key, kind: 'slow', reason: `${round(own)}ms of its own time${rootMs > 0 ? ` (${Math.min(100, Math.round((own / rootMs) * 100))}% of its trace)` : ''}`, score: round(own) });
    const d = durs.get(key);
    const med = median(d);
    if (d.length >= OUTLIER_MIN_CALLS && med > 0 && s.durMs > OUTLIER_FACTOR * med) anomalies.push({ spanId: s.spanId, key, kind: 'outlier', reason: `took ${round(s.durMs)}ms, ${round(s.durMs / med)}x the median ${round(med)}ms of ${d.length} calls`, score: round(s.durMs / med) });
    if (s.parentId === s.spanId) anomalies.push({ spanId: s.spanId, key, kind: 'orphan', reason: 'its parent is itself', score: 1 });
    else if (s.parentId && !byId.has(s.parentId)) anomalies.push({ spanId: s.spanId, key, kind: 'orphan', reason: 'its parent span was never recorded', score: 1 });
  }
  anomalies.sort((a, b) => b.score - a.score || a.spanId.localeCompare(b.spanId));
  return {
    methods, hot, criticalPath, anomalies,
    stats: { spans: spans.length, traces: new Set(spans.map((s) => s.traceId)).size, errors: spans.filter((s) => s.outcome === 'error').length, rootMs, skipped: all.length - spans.length },
  };
}

/** Reference implementation of `runtime.diff` (same rules as the Rust engine: own time summed per method key). */
export function diffSpansJs(base, other) {
  const side = (input) => {
    const a = analyzeSpansJs(input);
    const selfs = new Map(a.methods.map((m) => [m.key, m.selfMs]));
    const errors = new Map(); const statuses = new Map(); const seen = new Set();
    for (const s of (Array.isArray(input) ? input.slice(0, MAX_SPANS) : []).filter(usable)) {
      const id = `${s.traceId}\u0000${s.spanId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const k = keyOf(s);
      if (s.outcome === 'error' && !errors.has(k)) errors.set(k, `${s.error?.name || 'Error'}: ${s.error?.message || ''}`);
      if (String(s.kind).startsWith('http.')) { const st = s.attrs?.['http.status'] ?? s.net?.status; if (Number.isInteger(st) && !statuses.has(k)) statuses.set(k, st); }
    }
    return { selfs, errors, statuses, skipped: a.stats.skipped };
  };
  const b = side(base); const o = side(other);
  const byKey = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const added = [...o.selfs.keys()].filter((k) => !b.selfs.has(k)).sort(byKey);
  const missing = [...b.selfs.keys()].filter((k) => !o.selfs.has(k)).sort(byKey);
  const slower = [];
  for (const [key, bm] of b.selfs) {
    if (!o.selfs.has(key)) continue;
    const om = o.selfs.get(key);
    const ratio = bm > 0 ? om / bm : om > 0 ? Infinity : 1;
    if (ratio >= 1.5 && om - bm >= 5) slower.push({ delta: om - bm, key, baseMs: round(bm), otherMs: round(om), ratio: Number.isFinite(ratio) ? round(ratio) : null });
  }
  slower.sort((x, y) => y.delta - x.delta);
  const newErrors = [...o.errors].filter(([k]) => !b.errors.has(k)).sort((x, y) => byKey(x[0], y[0])).map(([key, error]) => ({ key, error }));
  const statusChanges = [...b.statuses].filter(([k, v]) => o.statuses.has(k) && o.statuses.get(k) !== v).sort((x, y) => byKey(x[0], y[0])).map(([key, v]) => ({ key, base: v, other: o.statuses.get(key) }));
  return { added, missing, slower: slower.map(({ delta, ...r }) => r), newErrors, statusChanges, stats: { skipped: b.skipped + o.skipped } };
}

// An older engine answers "unknown method" as an engine-reported error: that is "not supported yet", so the JavaScript result is used.
async function run(args, shape) {
  try {
    const r = await runWithFallback(args);
    if (r.via === 'rust' && !shape(r.value)) return { value: await args.fallback(), via: 'js', fallbackReason: 'the engine returned an unexpected result' };
    return r;
  } catch (e) {
    if (e instanceof EngineError && e.kind === 'remote' && /unknown method|unsupported|not implemented/i.test(`${e.code} ${e.message}`)) return { value: await args.fallback(), via: 'js', fallbackReason: e.message };
    throw e;
  }
}

/** @returns {Promise<{analysis: object, via: 'js'|'rust', fallbackReason?: string}>} */
export async function analyzeSpans(spans, opts = {}) {
  const list = (Array.isArray(spans) ? spans : []).slice(0, MAX_SPANS);
  const r = await run({ method: 'runtime.analyze', params: { spans: list }, fallback: () => analyzeSpansJs(list), ...opts }, (v) => Array.isArray(v?.methods) && Array.isArray(v.anomalies) && v.stats);
  return { analysis: r.value, via: r.via, ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}) };
}

/** @returns {Promise<{diff: object, via: 'js'|'rust', fallbackReason?: string}>} */
export async function diffSpans(base, other, opts = {}) {
  const b = (Array.isArray(base) ? base : []).slice(0, MAX_SPANS); const o = (Array.isArray(other) ? other : []).slice(0, MAX_SPANS);
  const r = await run({ method: 'runtime.diff', params: { base: b, other: o }, fallback: () => diffSpansJs(b, o), ...opts }, (v) => Array.isArray(v?.added) && Array.isArray(v.slower));
  return { diff: r.value, via: r.via, ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}) };
}
