// Node adapter for the recorder: async context (AsyncLocalStorage), HTTP server/client spans with W3C trace
// propagation, process-level exception capture, and targeted logpoints through the V8 inspector.
import { AsyncLocalStorage } from 'node:async_hooks';
import inspector from 'node:inspector';
import { parseTraceparent } from './ids.js';
import { sanitizeRequestUrl } from '../sanitize-path.js';
import { describeValue, levelAtLeast } from './redact.js';

export function nodeContext() {
  const als = new AsyncLocalStorage();
  return { current: () => als.getStore(), run: (ctx, fn) => als.run(ctx, fn) };
}

const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a === 'localhost';
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'];
const safeId = (v) => (typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : undefined);

/**
 * An inbound traceparent is a claim by the caller, so it is only believed when the caller is provably on this machine:
 * the socket peer is loopback and no proxy header says someone else is behind it. Anyone else gets a fresh trace
 * (their header is ignored, and that is recorded), so a remote party can neither join nor pollute another trace.
 */
export function inboundParent(req) {
  const raw = req.headers.traceparent;
  if (raw === undefined) return { parent: null, note: null };
  const trusted = isLoopback(req.socket?.remoteAddress) && !PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
  if (!trusted) return { parent: null, note: 'ignored: untrusted caller' };
  const p = parseTraceparent(Array.isArray(raw) ? raw[0] : raw);
  return p ? { parent: p, note: 'joined' } : { parent: null, note: 'ignored: malformed' };
}

/** Wraps `request` events on http/https servers so every request becomes a root (or joined) span. */
export function instrumentServers({ recorder, context, http, https, ignorePaths = ['/explain/'] }) {
  const patched = [];
  for (const mod of [http, https]) {
    const proto = mod?.Server?.prototype;
    if (!proto || proto.__eibPatched) continue;
    const orig = proto.emit;
    proto.emit = function emit(ev, req, res) {
      if (ev !== 'request' || !req?.headers || !res || recorder.level === 'off') return orig.apply(this, arguments);
      // The assistant's own routes (and the recorder's deliveries to them) are tooling, not the application under study.
      if (req.headers['x-explain-trace-sink'] || ignorePaths.some((p) => String(req.url || '').startsWith(p))) return orig.apply(this, arguments);
      const { parent, note } = inboundParent(req);
      const s = sanitizeRequestUrl(req.url || '/');
      const method = String(req.method || 'GET').toUpperCase();
      const span = recorder.startSpan(`${method} ${s?.path || '/'}`, {
        kind: 'http.server', parent: parent || undefined,
        attrs: { 'http.method': method, 'http.path': s?.path || '/', ...(note ? { 'trace.inbound': note } : {}), ...(safeId(req.headers['x-request-id']) ? { requestId: safeId(req.headers['x-request-id']) } : {}) },
      });
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        const status = res.statusCode;
        span.end({ attrs: { 'http.status': status }, ...(status >= 500 ? { error: new Error(`HTTP ${status}`) } : {}) });
      };
      res.once('close', end);
      return context.run(span.ctx, () => orig.apply(this, arguments));
    };
    proto.__eibPatched = orig;
    patched.push(proto);
  }
  return () => { for (const p of patched) { p.emit = p.__eibPatched; delete p.__eibPatched; } };
}

/** Outgoing calls get a client span; the trace id is only sent to this machine or to hosts the developer listed. */
export function instrumentClients({ recorder, propagateHosts = [], http, https }) {
  const allowed = (host) => isLoopback(host) || propagateHosts.includes(host);
  const restore = [];
  const origFetch = globalThis.fetch;
  if (typeof origFetch === 'function' && !origFetch.__eib) {
    const wrapped = function fetch(input, init) {
      if (recorder.level === 'off') return origFetch.call(this, input, init);
      let url;
      try { url = new URL(typeof input === 'string' ? input : input?.url || String(input)); } catch { return origFetch.call(this, input, init); }
      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      const s = sanitizeRequestUrl(url.href);
      const span = recorder.startSpan(`${method} ${url.hostname}${s?.path || '/'}`, { kind: 'http.client', attrs: { 'http.method': method, 'http.host': url.hostname.slice(0, 120), 'http.path': s?.path || '/' } });
      let args = [input, init];
      const tp = span.traceId && allowed(url.hostname) ? `00-${span.traceId}-${span.spanId}-01` : null;
      if (tp) {
        const headers = new Headers(init?.headers || (typeof input === 'object' && input.headers) || undefined);
        headers.set('traceparent', tp);
        args = typeof input === 'string' || input instanceof URL ? [input, { ...init, headers }] : [new Request(input, { headers }), init];
      }
      return origFetch.apply(this, args).then(
        (res) => { span.end({ attrs: { 'http.status': res.status }, ...(res.status >= 500 ? { error: new Error(`HTTP ${res.status}`) } : {}) }); return res; },
        (e) => { span.end({ error: e }); throw e; },
      );
    };
    wrapped.__eib = origFetch;
    globalThis.fetch = wrapped;
    restore.push(() => { if (globalThis.fetch === wrapped) globalThis.fetch = origFetch; });
  }
  for (const mod of [http, https]) {
    if (!mod || mod.request.__eib) continue;
    const origRequest = mod.request;
    const wrapped = function request(...args) {
      if (recorder.level === 'off') return origRequest.apply(this, args);
      const opts = typeof args[0] === 'string' || args[0] instanceof URL ? (args[1] && typeof args[1] === 'object' ? args[1] : {}) : args[0] || {};
      let host = opts.hostname || opts.host || 'localhost';
      let path = opts.path || '/';
      if (typeof args[0] === 'string' || args[0] instanceof URL) { try { const u = new URL(String(args[0])); host = u.hostname; path = u.pathname; } catch { /* keep */ } }
      const method = String(opts.method || 'GET').toUpperCase();
      const s = sanitizeRequestUrl(path, 'http://localhost');
      const span = recorder.startSpan(`${method} ${String(host).slice(0, 120)}${s?.path || '/'}`, { kind: 'http.client', attrs: { 'http.method': method, 'http.host': String(host).slice(0, 120), 'http.path': s?.path || '/' } });
      if (span.traceId && allowed(String(host).replace(/:\d+$/, ''))) {
        const target = typeof args[0] === 'string' || args[0] instanceof URL ? (typeof args[1] === 'object' && args[1] ? args[1] : (args[1] = {})) : opts;
        target.headers = { ...(target.headers || {}), traceparent: `00-${span.traceId}-${span.spanId}-01` };
      }
      const req = origRequest.apply(this, args);
      req.once('response', (res) => { const done = () => span.end({ attrs: { 'http.status': res.statusCode } }); res.once('end', done); res.once('close', done); });
      req.once('error', (e) => span.end({ error: e }));
      return req;
    };
    wrapped.__eib = origRequest;
    mod.request = wrapped;
    // http.get calls the module-internal request(), not mod.request, so it needs its own wrapper.
    const origGet = mod.get;
    mod.get = function get(...args) { const req = wrapped.apply(this, args); req.end(); return req; };
    restore.push(() => { if (mod.request === wrapped) mod.request = origRequest; mod.get = origGet; });
  }
  return () => restore.forEach((f) => f());
}

/** Observes (never handles) uncaught exceptions: the process still crashes as it would have. */
export function captureProcessErrors({ recorder }) {
  const onMonitor = (err) => {
    const s = recorder.startSpan(`uncaught ${err?.name || 'Error'}`, { kind: 'exception', parentKnown: false, forceSample: true });
    s.end({ error: err });
    recorder.flush().catch(() => {});
  };
  process.on('uncaughtExceptionMonitor', onMonitor);
  return () => process.off('uncaughtExceptionMonitor', onMonitor);
}

/**
 * Targeted logpoints: a conditional breakpoint whose condition records the listed locals and then evaluates to false,
 * so execution NEVER pauses. Armed explicitly, per file and line; removed individually or all at once.
 */
export function createLogpoints({ recorder }) {
  let session = null;
  let enabled = false;
  const points = new Map(); // id -> {breakpointId, file, line}
  let seq = 0;
  const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (e, r) => (e ? reject(e) : resolve(r))));
  const hit = (id, vals) => {
    const p = points.get(id);
    if (!p) return;
    const level = levelAtLeast(recorder.level, 'detailed') ? recorder.level : 'detailed';
    const captures = {};
    for (const k of Object.keys(vals)) captures[k] = describeValue(vals[k], { level, key: k });
    const s = recorder.startSpan(`logpoint ${p.file}:${p.line}`, { kind: 'logpoint', file: p.file, line: p.line, locationSource: 'declared', attrs: { captures } });
    s.end();
  };
  globalThis.__eibLogpoint = hit;
  return {
    /** @param {{file: string, line: number, capture?: string[]}} o  file: path suffix as shown in spans (e.g. server/routes.js) */
    async set({ file, line, capture = [] }) {
      if (!session) { session = new inspector.Session(); session.connect(); }
      if (!enabled) { await post('Debugger.enable'); enabled = true; }
      const names = capture.filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
      const id = ++seq;
      points.set(id, { file, line });
      const vals = names.map((n) => `${n}:(typeof ${n}==='undefined'?undefined:${n})`).join(',');
      const condition = `(()=>{try{globalThis.__eibLogpoint(${id},{${vals}})}catch(e){}return false})()`;
      const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
      const r = await post('Debugger.setBreakpointByUrl', { lineNumber: line - 1, urlRegex: `${escaped}$`, condition });
      points.get(id).breakpointId = r.breakpointId;
      if (!r.locations.length) { points.delete(id); await post('Debugger.removeBreakpoint', { breakpointId: r.breakpointId }); if (!points.size) { await post('Debugger.disable'); enabled = false; } throw new Error(`no loaded script matches ${file}:${line} (the file must be loaded before a logpoint can be set)`); }
      return id;
    },
    async remove(id) {
      const p = points.get(id);
      if (!p) return false;
      points.delete(id);
      await post('Debugger.removeBreakpoint', { breakpointId: p.breakpointId });
      if (!points.size) { await post('Debugger.disable'); enabled = false; }
      return true;
    },
    list: () => [...points].map(([id, p]) => ({ id, file: p.file, line: p.line })),
    async close() { for (const id of [...points.keys()]) await this.remove(id); session?.disconnect(); session = null; enabled = false; delete globalThis.__eibLogpoint; },
  };
}
