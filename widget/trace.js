// Browser execution recorder: "Trace a click".
//
// Armed by an explicit request, for ONE click plus a short window. While armed it records, as spans of ONE trace:
//   - the click (element tag, id, test id, a short scrubbed label), as a dom.event span
//   - every fetch / XMLHttpRequest the page makes (sanitized path, status, timing), as http.client spans, and it
//     adds a W3C `traceparent` header to SAME-ORIGIN requests so the backend can join the trace
//   - calls of application functions, IF the page's JavaScript was instrumented (see src/trace/instrument.js; the
//     page calls window.__eib.run(...), which exists only while this recorder is armed, so there is no overhead otherwise)
//   - uncaught errors and unhandled promise rejections
// A browser has no async context, so parentage is honest about what it knows: nested synchronous calls have a real
// call-stack parent; anything else is attached to the click's trace and marked `parentKnown: false`.
// Request details are captured for the investigation view (headers the app set, bodies, the response), REDACTED here
// before anything leaves the page: secret and personal values by name, secret-looking strings by shape (src/trace/net.js).
// The response is read from a CLONE, off to the side; the app gets back exactly the promise it would have had.
// Typed values in form fields are never read by this recorder; they appear only if the app itself sends them, redacted.
// Everything is restored on finish, cancel or error.
import { createRecorder } from '../src/trace/recorder.js';
import { scrub } from '../src/trace/redact.js';
import { sanitizeRequestUrl } from '../src/sanitize-path.js';
import { bodyToText, cleanNet, isTextual, readCapped } from '../src/trace/net.js';

const label = (el) => scrub(String(el.getAttribute?.('aria-label') || el.textContent || el.getAttribute?.('placeholder') || '').replace(/\s+/g, ' ').trim()).slice(0, 40);
const isField = (el) => /^(input|textarea|select)$/i.test(el?.tagName || '');

/**
 * @param {object} o
 * @param {Window} [o.win]
 * @param {string} o.ingestUrl                where spans are sent (the explain server's trace/ingest)
 * @param {() => object} [o.headers]          extra headers for that request (the developer token)
 * @param {(url: string) => boolean} [o.exclude]  requests that are the assistant's own (never recorded)
 * @param {'basic'|'detailed'} [o.level]
 */
export function createBrowserTracer({ win = window, ingestUrl, headers = () => ({}), exclude = () => false, level = 'basic' } = {}) {
  let cancelCurrent = null;

  return {
    get active() { return !!cancelCurrent; },
    cancel() { cancelCurrent?.(); },

    /**
     * Waits for the next click outside `ignore`, lets it happen, records for `windowMs` (extended while requests are
     * still pending, up to `maxMs`), delivers the spans and restores the page.
     * @returns {Promise<{traceId: string, target: Element, spans: number, delivered: boolean, error?: string} | null>} null if cancelled before a click
     */
    record({ ignore, windowMs = 2500, maxMs = 8000, doc = win.document } = {}) {
      cancelCurrent?.();
      return new Promise((resolve) => {
        const stack = [];
        let interaction = null;
        const context = {
          current: () => stack[stack.length - 1] || (interaction ? { ...interaction, fallback: true } : undefined),
          run: (ctx, fn) => { stack.push(ctx); try { return fn(); } finally { stack.pop(); } },
        };
        const realFetch = win.fetch;
        const sink = async (batch) => {
          const res = await realFetch.call(win, ingestUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers() }, body: JSON.stringify({ events: batch }) });
          if (!res.ok) throw new Error(`the explain server answered ${res.status}`);
        };
        const recorder = createRecorder({ source: 'browser', context, sink, level, bufferSize: 2000, flushIntervalMs: 60_000 });
        const proto = win.XMLHttpRequest?.prototype;
        const orig = { open: proto?.open, send: proto?.send, setRequestHeader: proto?.setRequestHeader };
        const xhrMeta = new WeakMap();
        let pending = 0;
        let done = false;
        let timer = null;
        let clicked = null;
        const origin = () => { try { return win.location.origin; } catch { return 'http://localhost'; } };
        const sameOrigin = (u) => { try { return new URL(u, win.location.href).origin === origin(); } catch { return false; } };
        const describeUrl = (u) => { const s = sanitizeRequestUrl(u, origin()); return s ? { path: s.path, host: s.host } : null; };

        /** What the app asked for, as plain data (headers it set, body as text). Called before the request is sent. */
        const captureRequest = (input, init, method, url) => {
          const cap = { url: String(url), method };
          try {
            const raw = init?.headers ?? (input && typeof input === 'object' ? input.headers : undefined);
            if (raw) { const o = {}; new Headers(raw).forEach((v, k) => { o[k] = v; }); cap.reqHeaders = o; }
            const b = bodyToText(init?.body);
            cap.reqBody = b.text; cap.reqType = b.type;
            if ((init?.body === undefined || init?.body === null) && input && typeof input === 'object' && typeof input.clone === 'function' && method !== 'GET' && method !== 'HEAD') {
              const c = input.clone();
              cap.pendingBody = readCapped(c, 16_000);
            }
          } catch { /* best effort */ }
          return cap;
        };
        const captureResponse = async (cap, r, clone) => {
          const ct = r.headers?.get?.('content-type') || '';
          const resHeaders = {}; try { r.headers.forEach((v, k) => { resHeaders[k] = v; }); } catch { /* none */ }
          let resBody;
          if (isTextual(ct) && clone) resBody = await readCapped(clone, 16_000);
          else resBody = `(${ct || 'unknown type'}, ${r.headers?.get?.('content-length') ?? '?'} bytes, not captured)`;
          if (cap.pendingBody) { try { cap.reqBody = await cap.pendingBody; } catch { /* none */ } }
          const { pendingBody, ...rest } = cap;
          return cleanNet({ ...rest, status: r.status, statusText: r.statusText, resHeaders, resBody, resType: ct }, origin());
        };

        const wrappedFetch = function fetch(input, init) {
          const url = typeof input === 'string' ? input : input?.url || String(input);
          if (!interaction || exclude(url)) return realFetch.apply(this, arguments);
          const d = describeUrl(url);
          if (!d) return realFetch.apply(this, arguments);
          const method = String(init?.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
          const span = recorder.startSpan(`${method} ${d.host || ''}${d.path}`, { kind: 'http.client', attrs: { 'http.method': method, 'http.path': d.path, ...(d.host ? { 'http.host': d.host } : {}) } });
          let args = [input, init];
          if (span.traceId && sameOrigin(url)) {
            const h = new Headers(init?.headers || (input && typeof input === 'object' && input.headers) || undefined);
            h.set('traceparent', `00-${span.traceId}-${span.spanId}-01`);
            args = typeof input === 'string' || input instanceof URL ? [input, { ...init, headers: h }] : [new Request(input, { headers: h }), init];
          }
          pending++;
          const settle = () => { pending--; };
          const cap = captureRequest(input, init, method, url);
          const t0 = win.performance?.now?.() ?? Date.now();
          const p = realFetch.apply(this, args);
          p.then(async (r) => {
            const durMs = (win.performance?.now?.() ?? Date.now()) - t0;
            const clone = (() => { try { return r.clone(); } catch { return null; } })(); // before the app reads the body
            let net;
            try { net = await captureResponse(cap, r, clone); } catch { /* details are best effort */ }
            span.end({ attrs: { 'http.status': r.status }, durMs, ...(net ? { net } : {}), ...(r.status >= 500 ? { error: new Error(`HTTP ${r.status}`) } : {}) });
            settle();
          }, (e) => { span.end({ error: e, net: cleanNet({ ...cap, error: e?.message || 'network error' }, origin()) }); settle(); });
          return p;
        };

        const onError = (e) => {
          if (!interaction) return;
          recorder.startSpan(`uncaught ${e.error?.name || 'Error'}`, { kind: 'exception' }).end({ error: e.error || new Error(e.message || 'error') });
        };
        const onRejection = (e) => {
          if (!interaction) return;
          recorder.startSpan('unhandled rejection', { kind: 'exception' }).end({ error: e.reason instanceof Error ? e.reason : new Error(String(e.reason)) });
        };

        const install = () => {
          win.fetch = wrappedFetch;
          if (proto && orig.open && orig.send) {
            proto.open = function open(method, url) { try { xhrMeta.set(this, { method: String(method).toUpperCase(), url: String(url), headers: {} }); } catch { /* ignore */ } return orig.open.apply(this, arguments); };
            proto.setRequestHeader = function setRequestHeader(k, v) { try { const m = xhrMeta.get(this); if (m) m.headers[k] = v; } catch { /* ignore */ } return orig.setRequestHeader.apply(this, arguments); };
            proto.send = function send() {
              const m = xhrMeta.get(this);
              if (m && interaction && !exclude(m.url)) {
                const d = describeUrl(m.url);
                if (d) {
                  const span = recorder.startSpan(`${m.method} ${d.host || ''}${d.path}`, { kind: 'http.client', attrs: { 'http.method': m.method, 'http.path': d.path, ...(d.host ? { 'http.host': d.host } : {}) } });
                  if (span.traceId && sameOrigin(m.url)) { try { orig.setRequestHeader.call(this, 'traceparent', `00-${span.traceId}-${span.spanId}-01`); } catch { /* not allowed now */ } }
                  pending++;
                  const t0 = win.performance?.now?.() ?? Date.now();
                  const b = bodyToText(arguments[0]);
                  const sent = { url: m.url, method: m.method, reqHeaders: m.headers, reqBody: b.text, reqType: b.type };
                  this.addEventListener('loadend', () => {
                    let net;
                    try {
                      const resHeaders = {};
                      for (const line of String(this.getAllResponseHeaders() || '').trim().split(/[\r\n]+/)) { const i = line.indexOf(':'); if (i > 0) resHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
                      const ct = resHeaders['content-type'] || '';
                      const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : this.responseType === 'json' ? JSON.stringify(this.response) : null;
                      net = cleanNet({ ...sent, status: this.status, statusText: this.statusText, resHeaders, resBody: text === null ? `(${this.responseType} response, not captured)` : isTextual(ct) || /^\s*[[{]/.test(text || '') ? String(text).slice(0, 16_000) : `(${ct || 'unknown type'}, not captured)`, resType: ct }, origin());
                    } catch { /* best effort */ }
                    span.end({ attrs: { 'http.status': this.status || 0 }, durMs: (win.performance?.now?.() ?? Date.now()) - t0, ...(net ? { net } : {}), ...(this.status >= 500 ? { error: new Error(`HTTP ${this.status}`) } : {}) });
                    pending--;
                  }, { once: true });
                }
              }
              return orig.send.apply(this, arguments);
            };
          }
          win.__eib = recorder; // instrumented application code finds the recorder here, and only while armed
          win.addEventListener('error', onError);
          win.addEventListener('unhandledrejection', onRejection);
        };

        const restore = () => {
          if (win.fetch === wrappedFetch) win.fetch = realFetch;
          if (proto) { if (proto.open !== orig.open && orig.open) proto.open = orig.open; if (proto.send !== orig.send && orig.send) proto.send = orig.send; if (proto.setRequestHeader !== orig.setRequestHeader && orig.setRequestHeader) proto.setRequestHeader = orig.setRequestHeader; }
          if (win.__eib === recorder) delete win.__eib;
          win.removeEventListener('error', onError);
          win.removeEventListener('unhandledrejection', onRejection);
          doc.removeEventListener('click', onClick, true);
          doc.removeEventListener('keydown', onKey, true);
        };

        const finish = async (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          cancelCurrent = null;
          restore();
          if (!value) { resolve(null); return; }
          let delivered = true; let error;
          try { await recorder.flush(); if (recorder.stats().buffered > 0) throw new Error('some spans could not be delivered'); } catch (e) { delivered = false; error = String(e.message || e); }
          resolve({ ...value, spans: recorder.stats().recorded, delivered, ...(error ? { error } : {}) });
        };

        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); finish(null); } };
        const onClick = (e) => {
          if (ignore && (e.target === ignore || ignore.contains?.(e.target))) return;
          doc.removeEventListener('click', onClick, true);
          const el = e.target;
          clicked = el;
          const attrs = { tag: String(el.tagName || '').toLowerCase().slice(0, 20) };
          if (el.id) attrs.id = String(el.id).slice(0, 60);
          const testId = el.getAttribute?.('data-testid'); if (testId) attrs.testId = String(testId).slice(0, 60);
          if (!isField(el)) { const l = label(el); if (l) attrs.label = l; } // never read what was typed
          const click = recorder.startSpan(`click ${attrs.tag}${attrs.id ? `#${attrs.id}` : ''}`, { kind: 'dom.event', attrs });
          interaction = { traceId: click.traceId, spanId: click.spanId, sampled: true };
          // The click span covers the synchronous handlers only; later async work hangs off its trace, flagged.
          setTimeout(() => click.end(), 0);
          const started = Date.now();
          const tick = () => {
            const elapsed = Date.now() - started;
            if ((elapsed >= windowMs && pending === 0) || elapsed >= maxMs) finish({ traceId: click.traceId, target: clicked });
            else timer = setTimeout(tick, 50);
          };
          timer = setTimeout(tick, windowMs);
        };

        try { install(); } catch (e) { restore(); resolve({ traceId: null, spans: 0, delivered: false, error: `could not start recording: ${e.message}` }); return; }
        doc.addEventListener('click', onClick, true);
        doc.addEventListener('keydown', onKey, true);
        cancelCurrent = () => finish(null);
      });
    },
  };
}
