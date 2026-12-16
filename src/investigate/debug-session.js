// The AI debugger's collection step: watch a running Node process (started with --inspect) with NON-PAUSING tracepoints,
// turn every hit into a `logpoint` span and store them in the trace store through the same validated path as ingest.
// Observation only: nothing here changes the app, pauses it, or runs code in it. The engine (`inspect.watch`) enforces
// shapes-only capture; values are never requested unless the developer passes `values: true`.
import { newSpanId, newTraceId } from '../trace/ids.js';
import { isSensitiveKey } from '../trace/redact.js';
import { analyzeSpansJs } from '../engine/runtime.js';
import { adaptiveCapture } from './runtime-ai.js';
import { planTracepoints, resolveRoute } from '../engine/plan.js';

export const MAX_POINTS = 8;
export const MAX_AUTO_POINTS = 5;
export const MAX_SECONDS = 300;
export const DEFAULT_SECONDS = 20;
const MAX_HITS_KEPT = 2000;
const IDENT = /^[A-Za-z_$][\w$]*$/;
const LOOPBACK = /^(localhost|\[?::1\]?|127(\.\d{1,3}){3})$/i;

const inProject = (f) => typeof f === 'string' && f.length > 0 && f.length <= 300 && !/(^|[\\/])node_modules([\\/]|$)/.test(f) && !/^([a-zA-Z]:|[\\/]|node:|file:)/.test(f) && !f.split(/[\\/]/).includes('..');

/** Checks (and normalises) the developer's request. Throws a plain Error naming the problem. Loopback only. */
export function validateWatch({ port, host, points, durationMs, values } = {}) {
  const out = {};
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The inspector port must be a whole number from 1 to 65535.');
    out.port = port;
  }
  if (host !== undefined) {
    if (typeof host !== 'string' || !LOOPBACK.test(host)) throw new Error('Only a process on this computer can be watched (host must be 127.0.0.1, localhost or ::1).');
    out.host = host;
  }
  if (!Array.isArray(points ?? [])) throw new Error('points must be a list of {file, line, capture}.');
  const list = [];
  for (const p of (points || [])) {
    if (!p || !inProject(p.file)) throw new Error(`A watch point needs a file inside the project (got ${JSON.stringify(String(p?.file ?? '')).slice(0, 80)}).`);
    if (!Number.isInteger(p.line) || p.line < 1 || p.line > 10_000_000) throw new Error(`A watch point needs a line number (${p.file}).`);
    // Secret-looking names are kept: the engine observes them by TYPE ONLY ({t, redacted:true}), never length, keys or value.
    const names = [...new Set((Array.isArray(p.capture) ? p.capture : []).concat(Array.isArray(p.typeOnly) ? p.typeOnly : []).filter((n) => typeof n === 'string' && IDENT.test(n)))].slice(0, 8);
    const capture = names.filter((n) => !isSensitiveKey(n));
    const typeOnly = names.filter((n) => isSensitiveKey(n));
    list.push({ file: p.file.replace(/\\/g, '/'), line: p.line, capture, ...(typeOnly.length ? { typeOnly } : {}), ...(typeof p.name === 'string' && p.name ? { name: p.name.slice(0, 80) } : {}) });
  }
  if (list.length > MAX_POINTS) throw new Error(`At most ${MAX_POINTS} watch points at once (got ${list.length}).`);
  out.points = list;
  const ms = durationMs === undefined ? DEFAULT_SECONDS * 1000 : durationMs;
  if (!Number.isFinite(ms) || ms < 100 || ms > MAX_SECONDS * 1000) throw new Error(`The watch time must be between 0.1 and ${MAX_SECONDS} seconds.`);
  out.durationMs = Math.floor(ms);
  out.values = values === true; // explicit developer opt-in only; the engine still limits it to non-sensitive scalars
  return out;
}

/** Parses `file:line[,file:line]` (the CLI form). */
export function parseWatchSpec(spec) {
  if (spec === undefined || spec === '') return [];
  return String(spec).split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = /^(.+?):(\d{1,8})$/.exec(s);
    if (!m) throw new Error(`--watch expects file:line (got "${s}").`);
    return { file: m[1], line: Number(m[2]), capture: [] };
  });
}

/** Points chosen from the newest failing (else slowest) recording: project files only, at most MAX_AUTO_POINTS. */
export function autoPoints(store) {
  if (!store) return [];
  const list = store.list({ limit: 50 });
  const t = list.find((x) => x.errors) || [...list].sort((a, b) => b.durMs - a.durMs)[0];
  const full = t && store.get(t.traceId);
  if (!full?.spansFlat?.length) return [];
  return adaptiveCapture(analyzeSpansJs(full.spansFlat)).logpoints.slice(0, MAX_AUTO_POINTS);
}

/**
 * Where to watch, in order of trust: points the developer named (like a VS Code breakpoint) always win; else the static plan
 * for the entry (a route like "POST /api/login", or an explicit {file, fn|line}) read from the code and its data flow; else the
 * points picked from the newest failing recording. Never throws for a plan problem: it falls through and says why in `notes`.
 * @returns {Promise<{points: object[], source: 'manual'|'plan'|'trace'|'none', plan?: object, notes: string[]}>}
 */
export async function choosePoints({ points, store, entry, route, root = process.cwd(), paths, index, client, planner = planTracepoints, signal, maxPoints = MAX_POINTS } = {}) {
  const notes = [];
  if (Array.isArray(points) && points.length) return { points, source: 'manual', notes };
  if (entry || route) {
    try {
      let e = entry;
      if (!e && route) {
        e = index ? resolveRoute(index, route, { root }) : null;
        if (!e) notes.push(`The route "${route}" was not found in the index (or its handler could not be identified), so it could not be planned.`);
      }
      if (e) {
        const plan = await planner({ root, paths, entry: e, index, client, signal, maxPoints });
        const usable = (plan?.points || []).filter((p) => p && inProject(p.file) && Number.isInteger(p.line)).slice(0, maxPoints);
        if (usable.length) return { points: usable.map((p) => ({ file: p.file, line: p.line, capture: p.capture || [], ...(p.typeOnly?.length ? { typeOnly: p.typeOnly } : {}), name: p.name })), source: 'plan', plan, notes };
        notes.push(...(plan?.notes || []), 'The plan found nothing to watch from that entry.');
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      notes.push(`Planning from the code failed (${err?.message || err}); falling back to recorded runs.`);
    }
  }
  const auto = autoPoints(store);
  return { points: auto, source: auto.length ? 'trace' : 'none', notes };
}

const EPOCH = (n) => Number.isFinite(n) && n >= 1e12 && n <= 1e13;

/** Hits -> a root `debug session` span plus one `logpoint` span per hit, ordered by time. Pure; ids are injectable for tests. */
export function hitsToSpans(hits, { traceId = newTraceId(), now = Date.now(), pid } = {}) {
  const kept = (Array.isArray(hits) ? hits : []).filter((h) => h && typeof h.file === 'string' && Number.isInteger(h.line)).slice(0, MAX_HITS_KEPT);
  const stamped = kept.map((h, i) => ({ h, i, t: EPOCH(h.t) ? h.t : now + i })).sort((a, b) => a.t - b.t || a.i - b.i);
  // Hits in the same millisecond keep the order they arrived in (which is the order they ran): the store and the data-flow
  // analysis order steps by time and break a tie by span id, which is random, so ties are separated by a hundredth of a millisecond.
  for (let k = 1; k < stamped.length; k++) if (stamped[k].t <= stamped[k - 1].t) stamped[k].t = stamped[k - 1].t + 0.01;
  const t0 = stamped.length ? stamped[0].t : now;
  const end = stamped.length ? stamped[stamped.length - 1].t : now;
  const rootId = newSpanId();
  const spans = [{ type: 'span', traceId, spanId: rootId, parentId: null, kind: 'function', source: 'node', name: 'debug session', t0, durMs: Math.max(0, end - t0), outcome: 'ok', ...(pid ? { pid } : {}) }];
  for (const { h, t } of stamped) {
    const captures = h.captures && typeof h.captures === 'object' && !Array.isArray(h.captures) ? h.captures : {};
    const safe = {};
    for (const k of Object.keys(captures).slice(0, 8)) {
      if (!IDENT.test(k)) continue;
      // A secret-looking name is kept as its TYPE only: whatever else the sender put in the shape is discarded.
      if (isSensitiveKey(k)) { const t = captures[k]?.t; if (typeof t === 'string' && /^[a-z]{3,10}$/.test(t)) safe[k] = { t, redacted: true }; } else safe[k] = captures[k];
    }
    spans.push({
      type: 'span', traceId, spanId: newSpanId(), parentId: rootId, kind: 'logpoint', source: 'node',
      name: `${h.fn || 'logpoint'} ${h.file}:${h.line}`.slice(0, 200), t0: t, durMs: 0, outcome: 'ok',
      file: h.file, line: h.line, ...(typeof h.fn === 'string' && h.fn ? { fn: h.fn } : {}),
      attrs: { captures: safe, ...(typeof h.point === 'number' ? { point: h.point } : {}) },
    });
  }
  return { traceId, spans };
}

/**
 * Watch a process. `client` is the engine client (anything with request(method, params, {onProgress, signal, timeoutMs})).
 * @returns {Promise<{traceId: string|null, hits: number, dropped: number, unresolved: object[], points: object[], spans: object[], stored: object|null}>}
 */
export async function watchProcess({ client, store, port, host, points, durationMs, values, onHit, onReady, signal, maxHits = 500, pid, entry, route, root, paths, index, planner } = {}) {
  if (!client || typeof client.request !== 'function') throw new Error('The engine is not available, so the process cannot be watched. Run `mikiwame doctor` to see why.');
  const chosen = await choosePoints({ points, store, entry, route, root, paths, index, client, planner, signal });
  const pts = chosen.points;
  const auto = chosen.source === 'trace';
  if (!pts.length) throw new Error(`Nothing to watch: name points with --watch file:line, give --route "POST /api/login" so mikiwame can plan them from the code, or record a failing run first.${chosen.notes.length ? ` (${chosen.notes.join(' ')})` : ''}`);
  const req = validateWatch({ port, host, points: pts, durationMs, values });
  const hits = [];
  const onProgress = (ev) => {
    if (ev?.kind === 'ready') { try { onReady?.({ placed: ev.placed, resolved: ev.resolved }); } catch { /* a display problem must not stop the watch */ } return; }
    if (!ev || ev.kind !== 'hit' || hits.length >= MAX_HITS_KEPT) return;
    hits.push(ev);
    try { onHit?.(ev); } catch { /* a display problem must not stop the watch */ }
  };
  let res;
  try {
    res = await client.request('inspect.watch', { ...req, maxHits }, { onProgress, signal, timeoutMs: req.durationMs + 15_000 });
  } catch (e) {
    if (e?.kind === 'cancelled') res = { hits: hits.length, dropped: 0, points: [] };
    else if (e?.kind === 'remote' && /unknown|unsupported|not.*(found|implemented)/i.test(String(e.message))) throw new Error('This engine build cannot watch a running process yet (inspect.watch is missing). Update the engine.');
    else throw e;
  }
  const { traceId, spans } = hitsToSpans(hits, { pid });
  let stored = null;
  if (hits.length && store) stored = store.addBatch(spans); // same validated path as ingest
  const unresolved = (res?.points || []).filter((p) => p && p.resolved === false).map((p) => ({ file: p.file, line: p.line }));
  return {
    traceId: hits.length ? traceId : null, hits: hits.length, dropped: Number(res?.dropped) || 0, unresolved,
    points: res?.points || [], spans: hits.length ? spans : [], stored, autoPoints: auto ? pts : undefined,
    pointsSource: chosen.source, plan: chosen.plan, planNotes: chosen.notes,
  };
}

/** The engine's dataflow analysis (JS reference when the engine lacks it). Null when the module is not there yet. */
export async function dataflowFor(spans, { base, client } = {}) {
  let mod;
  try { mod = await import('../engine/dataflow.js'); } catch { return { dataflow: null, via: 'unavailable' }; }
  if (typeof mod.analyzeDataflow !== 'function') return { dataflow: null, via: 'unavailable' };
  return mod.analyzeDataflow(spans, { base, client });
}
