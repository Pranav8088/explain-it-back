// The autopilot: a request failed, so find out where the data first went wrong, without being asked.
//
//   failure noticed by the proxy  ->  route resolved to its handler through the code index  ->  tracepoints chosen from the
//   code (manual points always win)  ->  one non-pausing watch armed for a window  ->  the developer retries (or clicks
//   Replay for a GET/HEAD)  ->  hits become a debug-session trace  ->  runtime.dataflow  ->  a case-file verdict.
//
// Safety, by construction: it only OBSERVES. It never changes the app or its code, never replays a request by itself
// (a developer retries; Replay exists only for GET/HEAD requests that carried no credentials, and only on a click), watches
// only this computer, and captures shapes (secret-looking variables by type only). It makes no AI call: the written
// explanation stays opt-in through the consent gate.
import { getEngineClient } from '../engine/index.js';
import { choosePoints, dataflowFor, watchProcess } from './debug-session.js';

export const DEFAULT_WINDOW_MS = 90_000;
export const MAX_QUEUE = 3;
const RING = 200;
const GRACE_MS = 250; // hits are relayed a few milliseconds after the response: wait this long after the retry ends
const HISTORY = 5;

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, n);
const looksLikeId = (seg) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^\d{6,}$/.test(seg) || (seg.length >= 24 && /^[\w-]+$/.test(seg) && /\d/.test(seg));

/** A request path that is safe to keep and show: no query string or fragment, no control characters, id- and token-looking segments masked. */
export function sanitizePath(url) {
  let p = String(url ?? '/').split('#')[0].split('?')[0];
  try { p = decodeURI(p); } catch { /* keep it as it was */ }
  p = clip(p, 300).split('/').map((seg) => (looksLikeId(seg) ? ':id' : seg)).join('/');
  return p.startsWith('/') ? p : `/${p}`;
}

/** A bounded record of every proxied response. Never holds headers, bodies or query strings. */
export function createRequestRing(size = RING) {
  const items = [];
  return {
    push(rec) { items.push(rec); if (items.length > size) items.shift(); },
    list: () => items.slice(),
    get size() { return items.length; },
  };
}

const segmentsOf = (p) => String(p).split('/').filter(Boolean);
const isParam = (s) => /^(:\w+|\{[^}]+\}|<[^>]+>|\[[^\]]+\]|\*)$/.test(s);

/** The index route a concrete request belongs to (`POST /api/login`, or `GET /users/42` -> `/users/:id`), or null. A route with fewer parameters wins. */
export function matchRoute(index, method, path) {
  const want = segmentsOf(path);
  let best = null;
  for (const r of index?.routes || []) {
    if (!r.handler || !(r.method === 'ANY' || r.method === method)) continue;
    const have = segmentsOf(r.path);
    if (have.length !== want.length) continue;
    let params = 0;
    const ok = have.every((s, i) => { if (isParam(s)) { params++; return true; } return s.toLowerCase() === want[i].toLowerCase(); });
    if (ok && (!best || params < best.params)) best = { route: r, params };
  }
  return best?.route || null;
}

/** These errors from the engine mean "this inspector port is not the app": try the next one. */
const wrongPort = (e) => /none of the points matched|nothing is listening|inspector connection closed|could not connect|refused/i.test(String(e?.message || ''));

const fnOf = (key) => String(key || '').split(/[#:]/).pop();
const fileOf = (key) => (String(key || '').includes('#') ? String(key).split('#')[0] : null);

/** Where a divergence started: the earlier step on the same path, the step that got the changed value, and the shape before and after. */
export function describeDivergence(dataflow) {
  const first = dataflow?.first || dataflow?.divergences?.[0] || null;
  if (!first) return null;
  const journey = (dataflow.journeys || []).find((j) => j.path === first.path);
  const hops = journey?.hops || [];
  const at = hops.findIndex((h) => h.spanId === first.spanId);
  const prev = at > 0 ? hops[at - 1] : null;
  const m = /^capture\.([^.]+)(?:\.([^.]+))?$/.exec(first.path) || /^(?:arg\d+|ret)\.([^.]+)/.exec(first.path);
  const field = m ? (m[2] || m[1]) : first.path;
  return {
    path: first.path, field, kind: first.kind, reason: first.reason,
    from: prev ? { fn: fnOf(prev.key), file: fileOf(prev.key), key: prev.key } : null,
    to: { fn: fnOf(first.key), file: fileOf(first.key), key: first.key },
    before: first.before ?? null, after: first.after ?? null,
  };
}

const shapeName = (s) => (s && typeof s === 'object' ? (s.t === 'object' && Array.isArray(s.keys) ? `object{${s.keys.join(',')}}` : String(s.t)) : s === null || s === undefined ? 'missing' : String(s));

/** What to show. `kase` is the case-file builder's output when that module exists, else the data-flow evidence alone. */
export function makeVerdict({ failure, dataflow, kase, via }) {
  const d = describeDivergence(dataflow);
  const where = kase?.where || (d ? { fn: d.to.fn, file: d.to.file, line: null } : null);
  const plain = d ? `${d.field} went from ${shapeName(d.before)} to ${shapeName(d.after)} ${d.from ? `between ${d.from.fn} and ${d.to.fn}` : `in ${d.to.fn}`}` : null;
  return {
    found: !!d,
    headline: kase?.verdict?.headline || plain || 'No divergence was found in the watched data.',
    summary: plain || 'no data divergence in the watched path',
    confidence: kase?.verdict?.confidence || (d ? 'medium' : 'low'),
    label: kase?.verdict?.label || (d ? 'inferred' : 'observed'),
    where, divergence: d, via: via || null, failureStatus: failure?.status ?? null,
    case: kase || null,
  };
}

let caseModule; // feature-detected once: src/investigate/case.js is built elsewhere in the product
async function caseBuilder() {
  if (caseModule === undefined) { try { const m = await import('./case.js'); caseModule = typeof m.buildCase === 'function' ? m.buildCase : null; } catch { caseModule = null; } }
  return caseModule;
}

/**
 * @param {object} o
 * @param {string} o.root                 project root
 * @param {() => object|null} o.getIndex  the code index (read each time: it may be rebuilt)
 * @param {object} o.store                the trace store
 * @param {() => number[]} o.ports        Node inspector ports to try, newest first (empty: live watching is off)
 * @param {object[]} [o.manualPoints]     points the developer named ({file, line, capture}): they always win
 * @param {(line: string) => void} [o.log]
 * @param {string} [o.disabledReason]     why live watching is off (printed once, on the first failure)
 * @param {(url: string) => Promise<{status:number}>} [o.replayGet]  issues the GET for Replay (only ever called on a click)
 */
export function createAutopilot(o = {}) {
  const { root, getIndex = () => null, store, ports = () => [], manualPoints = [], log = () => {}, windowMs = DEFAULT_WINDOW_MS, queueMax = MAX_QUEUE } = o;
  const watcher = o.watcher || watchProcess;
  const engine = () => (o.client !== undefined ? o.client : getEngineClient());
  const now = o.now || Date.now;
  const ring = createRequestRing();
  const queue = [];
  const history = [];
  const notes = [];
  let active = null; // the job being worked on
  let stopped = false;
  let warnedOff = false;
  let replayUrl = null;
  let st = { state: 'idle', failure: null, plan: null, verdict: null, traceId: null, watching: false, windowEndsAt: null, replay: false };

  const set = (patch) => { st = { ...st, ...patch }; };
  const same = (a, b) => !!a && !!b && a.failure.method === b.failure.method && a.route === b.route;
  const indexNow = () => { try { return getIndex(); } catch { return null; } };

  function state() {
    return JSON.parse(JSON.stringify({ enabled: ports().length > 0, ...st, queued: queue.length, notes: notes.slice(-6), history: history.slice(-HISTORY), requests: ring.size }));
  }

  /** Every proxied response goes through here: it is recorded, a retry of the watched route ends the watch, a failure raises one. */
  function onResponse(rec) {
    const r = { method: clip(rec.method, 10).toUpperCase(), path: sanitizePath(rec.path), status: Number(rec.status) || 0, ms: Math.round(Number(rec.ms) || 0), t: Number(rec.t) || now() };
    ring.push(r);
    if (stopped) return;
    if (active?.ready && !active.retried && active.job.failure.method === r.method && sameRoute(active.job, r) && r.t - r.ms >= active.readyAt) {
      active.retried = true;
      active.timer = setTimeout(() => active?.ctrl.abort(), o.graceMs ?? GRACE_MS);
      active.timer.unref?.();
      return;
    }
    if (rec.failure === true) raise(r, rec.replayUrl);
  }

  function sameRoute(job, r) {
    if (job.failure.path === r.path) return true;
    const m = job.routeMatch;
    const x = m ? matchRoute(indexNow(), r.method, r.path) : null;
    return !!x && x.method === m.method && x.path === m.path;
  }

  function raise(r, url) {
    const routeMatch = matchRoute(indexNow(), r.method, r.path);
    const job = { failure: r, routeMatch, route: routeMatch ? `${routeMatch.method} ${routeMatch.path}` : `${r.method} ${r.path}`, replayUrl: url && /^(GET|HEAD)$/.test(r.method) ? url : null };
    if (ports().length === 0) {
      const why = o.disabledReason || 'Live watching is off.';
      if (!warnedOff) { warnedOff = true; log(`  ${r.method} ${r.path} returned ${r.status}. ${why}`); }
      notes.push(why);
      return;
    }
    if (same(active?.job, job) || queue.some((q) => same(q, job))) return; // already watching, or waiting for, this route
    if (queue.length >= queueMax) { notes.push(`Another failure on ${job.route} was not queued (at most ${queueMax} wait).`); return; }
    queue.push(job);
    if (!active) next();
  }

  function next() {
    const job = queue.shift();
    if (!job || stopped) return;
    run(job).catch((e) => finish({ note: `The autopilot stopped on ${job.route}: ${clip(e?.message || e, 200)}` }));
  }

  function finish({ note, keep } = {}) {
    if (note) { notes.push(note); log(`  ${note}`); }
    if (active?.timer) clearTimeout(active.timer);
    active = null;
    replayUrl = null;
    if (!keep) set({ state: 'idle', watching: false, windowEndsAt: null, replay: false });
    next();
  }

  async function run(job) {
    const index = indexNow();
    const f = job.failure;
    active = { job, ctrl: new AbortController(), ready: false, retried: false, readyAt: 0, timer: null, announced: false };
    replayUrl = job.replayUrl;
    set({ state: 'armed', failure: f, plan: null, verdict: null, traceId: null, watching: false, windowEndsAt: now() + windowMs, replay: !!job.replayUrl });
    log(`  ${f.method} ${f.path} returned ${f.status} -> working out where to watch…`);

    // 1. Where to put tracepoints: the developer's own points first, else the plan from the code for this route.
    let chosen;
    try {
      chosen = await choosePoints({ points: manualPoints, route: job.route, root, paths: (index?.files || []).map((x) => x.path), index, client: engine(), signal: active.ctrl.signal });
    } catch (e) { return finish({ note: `Could not plan tracepoints for ${job.route}: ${clip(e?.message, 160)}` }); }
    if (!chosen.points.length) return finish({ note: `No tracepoints could be planned for ${job.route}${chosen.notes?.length ? ` (${clip(chosen.notes[0], 160)})` : ''}.` });
    set({ plan: { source: chosen.source, via: chosen.plan?.via || null, points: chosen.points.map((p) => ({ name: p.name || null, file: p.file, line: p.line, capture: p.capture || [], typeOnly: p.typeOnly || [] })), notes: (chosen.notes || []).slice(0, 4) } });

    // 2. Watch for the next occurrence. Each candidate inspector port is tried (`npm run dev` starts several Node processes).
    const deadline = now() + windowMs;
    const onReady = ({ placed }) => {
      if (!(placed > 0)) return;
      active.ready = true; active.readyAt = now(); set({ watching: true });
      if (!active.announced) { active.announced = true; log(`  Watching ${job.route}: retry it${job.replayUrl ? ' (or click Replay in the panel)' : ''}. Only observing: nothing is changed or paused.`); }
    };
    let result = null; let lastErr = null;
    for (let round = 0; round < 8 && !stopped && !result?.hits; round++) {
      active.retried = false; active.ready = false;
      for (const port of ports()) {
        const left = deadline - now();
        if (left < 1000) break;
        try {
          result = await watcher({ client: engine(), store, port, points: chosen.points, durationMs: left, signal: active.ctrl.signal, onReady });
          lastErr = null;
          break;
        } catch (e) { lastErr = e; active.ready = false; set({ watching: false }); if (!wrongPort(e)) break; }
      }
      if (lastErr || stopped || deadline - now() < 1000) break;
      if (active.ctrl.signal.aborted) active.ctrl = new AbortController(); // the retry ended this watch without a hit: wait for another
    }
    if (stopped) return finish();
    if (lastErr) return finish({ note: `Could not watch ${job.route}: ${clip(lastErr.message, 200)}` });
    if (!result?.hits) return finish({ note: `${job.route}: no retry was seen within ${Math.round(windowMs / 1000)} s, so nothing was captured. It arms again on the next failure.` });

    // 3. Captured: analyse.
    set({ state: 'captured', traceId: result.traceId, watching: false, replay: false });
    const trace = store?.get(result.traceId);
    let df = { dataflow: null, via: 'unavailable' };
    try { df = await dataflowFor(trace?.spansFlat || result.spans, { client: engine() }); } catch (e) { notes.push(`The data-flow analysis failed: ${clip(e?.message, 160)}`); }
    let kase = null;
    try { const build = await caseBuilder(); if (build && trace) kase = build({ trace, index }); } catch { /* the verdict stands without a case file */ }
    const verdict = makeVerdict({ failure: f, dataflow: df.dataflow, kase, via: df.via });
    set({ state: 'analysed', verdict, traceId: result.traceId, windowEndsAt: null });
    history.push({ route: job.route, status: f.status, found: verdict.found, summary: verdict.summary, traceId: result.traceId });
    log(`  ${f.method} ${f.path} returned ${f.status} -> watched the next one (${result.hits} tracepoint hits) -> verdict: ${verdict.summary}${verdict.where?.file ? ` [${verdict.where.file}${verdict.where.line ? `:${verdict.where.line}` : ''}]` : ''}`);
    finish({ keep: true });
  }

  /** Replay, on a click only, and only for a GET/HEAD that carried no credentials: the one request the autopilot would ever send. */
  async function replay() {
    if (!active || !replayUrl) return { ok: false, reason: 'Nothing can be replayed. Only a GET or HEAD request without credentials is ever replayed; for anything else, retry it yourself.' };
    if (!o.replayGet) return { ok: false, reason: 'Replay is not available here.' };
    const r = await o.replayGet(replayUrl);
    return { ok: true, status: r.status };
  }

  function stop() { stopped = true; queue.length = 0; active?.ctrl.abort(); if (active?.timer) clearTimeout(active.timer); }

  return { onResponse, state, replay, stop, ring };
}
