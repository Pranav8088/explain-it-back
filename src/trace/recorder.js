// The execution recorder core (Node and browser). It records spans that really ran: it never infers one.
//
// Cost model: starting a span is an object allocation and a context switch; ending it pushes one record into a
// BOUNDED ring buffer (oldest dropped, counted). Records leave the process in batches on a timer, off the hot path;
// a failing sink never blocks or throws into the application, it only increments a counter and backs off.
import { newSpanId, newTraceId } from './ids.js';
import { Ring } from './ring.js';
import { describeArgs, describeError, describeValue, levelAtLeast, normalizeLevel } from './redact.js';

const perf = globalThis.performance;
const epochNow = () => perf.timeOrigin + perf.now();
const isThenable = (x) => x !== null && (typeof x === 'object' || typeof x === 'function') && typeof x.then === 'function';
const NOOP = { ctx: null, end() {} };

/**
 * @param {object} o
 * @param {'node'|'browser'} [o.source]
 * @param {{current(): object|undefined, run(ctx: object, fn: Function): any}} o.context  how "the current span" is tracked
 * @param {(batch: object[]) => Promise<void>|void} [o.sink]   receives batches of records; may reject
 * @param {'off'|'basic'|'detailed'|'values'} [o.level]
 * @param {number} [o.sampleRate]   0..1, decided once per trace at its root
 * @param {number} [o.bufferSize]   ring capacity (records)
 * @param {number} [o.batchSize]
 * @param {number} [o.flushIntervalMs]
 */
export function createRecorder({ source = 'node', context, sink, level = 'basic', sampleRate = 1, bufferSize = 10_000, batchSize = 500, flushIntervalMs = 250, pid, random = Math.random } = {}) {
  if (!context) throw new TypeError('createRecorder needs a context adapter');
  const ring = new Ring(bufferSize);
  const stats = { started: 0, recorded: 0, sampledOut: 0, flushed: 0, failedFlushes: 0 };
  let lvl = normalizeLevel(level);
  let rate = sampleRate;
  let timer = null;
  let flushing = null;
  let backoff = 0;
  let closed = false;

  const schedule = (ms = flushIntervalMs) => {
    if (timer || closed || !sink) return;
    timer = setTimeout(() => { timer = null; flush(); }, Math.max(ms, backoff));
    timer.unref?.();
  };

  function emit(record) {
    ring.push(record);
    stats.recorded++;
    if (ring.size >= batchSize && !timer && !flushing) { timer = setTimeout(() => { timer = null; flush(); }, 0); timer.unref?.(); }
    else schedule();
  }

  function flush() {
    if (flushing) return flushing;
    if (!sink || ring.size === 0) return Promise.resolve();
    flushing = (async () => {
      while (ring.size > 0 && !closed) {
        const batch = ring.take(batchSize);
        try {
          await sink(batch);
          stats.flushed += batch.length;
          backoff = 0;
        } catch {
          // Never into the app: keep the evidence for the next try, and slow down.
          ring.unshiftAll(batch);
          stats.failedFlushes++;
          backoff = Math.min(backoff ? backoff * 2 : 500, 5000);
          break;
        }
      }
    })().finally(() => { flushing = null; if (ring.size > 0) schedule(); });
    return flushing;
  }

  /**
   * Starts a span. Returns a handle {ctx, end(extra)}. `ctx` is what to hand to context.run so children find it.
   * @param {string} name
   * @param {{kind?: string, file?: string, line?: number, fn?: string, attrs?: object, parent?: {traceId: string, spanId: string, sampled?: boolean}, locationSource?: string, parentKnown?: boolean, forceSample?: boolean}} [o]
   */
  function startSpan(name, o = {}) {
    if (lvl === 'off') return NOOP;
    stats.started++;
    const parent = o.parent || context.current();
    let traceId; let parentId = null; let sampled;
    if (parent) { traceId = parent.traceId; parentId = parent.spanId; sampled = parent.sampled !== false; }
    else { traceId = newTraceId(); sampled = o.forceSample || rate >= 1 || random() < rate; }
    const spanId = newSpanId();
    // A parent that is only the current interaction window (no call stack links it) is recorded as such.
    const parentKnown = o.parentKnown !== false && !parent?.fallback;
    const ctx = { traceId, spanId, sampled };
    if (!sampled) { stats.sampledOut++; return { ctx, end() {} }; }
    const t0 = epochNow();
    const p0 = perf.now();
    let done = false;
    return {
      ctx,
      traceId, spanId,
      end(extra = {}) {
        if (done) return;
        done = true;
        const rec = {
          type: 'span', traceId, spanId, parentId, kind: o.kind || 'function', source, name, t0,
          durMs: Math.max(0, Number.isFinite(extra.durMs) ? extra.durMs : perf.now() - p0), outcome: extra.error ? 'error' : 'ok',
        };
        if (pid !== undefined) rec.pid = pid;
        if (o.file) rec.file = o.file;
        if (o.line) rec.line = o.line;
        if (o.locationSource) rec.locationSource = o.locationSource;
        if (o.fn) rec.fn = o.fn;
        if (!parentKnown) rec.parentKnown = false;
        const attrs = { ...o.attrs, ...extra.attrs };
        if (Object.keys(attrs).length) rec.attrs = attrs;
        if (extra.error) rec.error = describeError(extra.error);
        if (extra.args) rec.args = extra.args;
        if (extra.ret) rec.ret = extra.ret;
        if (extra.net) rec.net = extra.net;
        emit(rec);
      },
    };
  }

  /** Runs fn as span `name`, ending it when fn returns, throws, or its promise settles. Context flows into fn. */
  function traced(name, o, fn, args) {
    if (lvl === 'off') return fn();
    const span = startSpan(name, o);
    const argInfo = span.ctx && span.traceId ? describeArgs(args, lvl) : undefined;
    const finish = (error, value) => {
      const extra = { error };
      if (argInfo) extra.args = argInfo;
      if (!error && levelAtLeast(lvl, 'detailed') && span.traceId) extra.ret = describeValue(value, { level: lvl });
      span.end(extra);
    };
    let result;
    try {
      result = context.run(span.ctx, fn);
    } catch (e) {
      finish(e);
      throw e;
    }
    if (isThenable(result)) {
      return result.then((v) => { finish(undefined, v); return v; }, (e) => { finish(e); throw e; });
    }
    finish(undefined, result);
    return result;
  }

  return {
    startSpan, traced, flush,
    /** Entry point used by instrumented code: info is [name, file, line]. */
    run(info, fn, args) { return traced(info[0], { kind: 'function', file: info[1], line: info[2], fn: info[0], locationSource: 'declared' }, fn, args); },
    /** The `traceparent` value for an outgoing request made from the current context, or null. */
    traceparent() {
      const c = context.current();
      return c ? `00-${c.traceId}-${c.spanId}-${c.sampled === false ? '00' : '01'}` : null;
    },
    current: () => context.current(),
    /** Records a manifest (which functions of a file are instrumented) next to the spans. */
    manifest(m) { if (lvl !== 'off') emit({ type: 'manifest', source, ...m }); },
    event(rec) { if (lvl !== 'off') emit(rec); },
    setLevel(l) { lvl = normalizeLevel(l); },
    setSampleRate(r) { rate = Math.min(1, Math.max(0, Number(r) || 0)); },
    get level() { return lvl; },
    /** Takes everything buffered (tests, or a caller that owns delivery). */
    drain: () => ring.take(),
    stats: () => ({ ...stats, dropped: ring.dropped, buffered: ring.size, failedBackoffMs: backoff }),
    async close() { closed = false; await flush(); closed = true; clearTimeout(timer); timer = null; },
  };
}
