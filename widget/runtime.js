// Runtime Screen Intelligence, browser side (needs developer access).
//
// createRecorder(): "Record a click". Observes the fetch / XMLHttpRequest calls the HOST app makes right after one
// real click, then restores everything. Rules it keeps, because it touches the app's own network layer:
//   - armed only by an explicit request, for ONE click plus a short window; originals always restored
//     (on finish, on cancel, on error), and only if nobody re-patched them after us
//   - the app's behaviour never changes: the original promise / XHR is returned untouched, bodies and headers are
//     never read, and every bit of recording runs inside try/catch so a recorder bug cannot break a request
//   - only method, sanitized path (no query string; ids, tokens and emails replaced), status and duration are kept;
//     third-party requests keep only their host name
// collectScreen(): the interactive elements on the page, for "Map this screen". Never reads what users typed.
import { sanitizeRequestUrl } from '../src/sanitize-path.js';

const INTERACTIVE = 'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [onclick], [contenteditable="true"]';
const FIELD = /^(input|select|textarea)$/;

/**
 * @param {{win?: Window, exclude?: (url: string) => boolean}} o  exclude: the widget's own requests
 */
export function createRecorder({ win = window, exclude = () => false } = {}) {
  let session = null; // {entries, open}
  let installed = null; // {fetch, open, send, wrappedFetch, wrappedOpen, wrappedSend}
  const meta = new WeakMap(); // XHR -> {method, url}: no properties are added to the app's objects
  const origin = () => { try { return win.location.origin; } catch { return 'http://localhost'; } };
  const start = (method, url) => {
    try {
      if (!session?.open || exclude(String(url))) return null;
      const s = sanitizeRequestUrl(url, origin());
      if (!s) return null;
      const entry = { method: String(method || 'GET').toUpperCase(), path: s.path, host: s.host, status: null, ms: null, t: win.performance?.now() ?? Date.now() };
      session.entries.push(entry);
      return entry;
    } catch { return null; }
  };
  const finish = (entry, status) => {
    try { if (entry) { entry.status = Number.isInteger(status) ? status : null; entry.ms = Math.round((win.performance?.now() ?? Date.now()) - entry.t); } } catch { /* never affects the app */ }
  };

  function install() {
    if (installed) return;
    const proto = win.XMLHttpRequest?.prototype;
    installed = { fetch: win.fetch, open: proto?.open, send: proto?.send };
    if (installed.fetch) {
      const orig = installed.fetch;
      installed.wrappedFetch = function (input, init) {
        const p = orig.apply(this, arguments);
        try {
          const method = init?.method || (input && typeof input === 'object' && 'method' in input ? input.method : 'GET');
          const url = typeof input === 'string' ? input : input && typeof input === 'object' && 'url' in input ? input.url : String(input);
          const entry = start(method, url);
          if (entry) p.then((res) => finish(entry, res?.status), () => finish(entry, 0));
        } catch { /* recording must never break the request */ }
        return p; // the very same promise the app would have got
      };
      win.fetch = installed.wrappedFetch;
    }
    if (proto && installed.open && installed.send) {
      const { open, send } = installed;
      installed.wrappedOpen = function (method, url) {
        try { meta.set(this, { method, url }); } catch { /* ignore */ }
        return open.apply(this, arguments);
      };
      installed.wrappedSend = function () {
        try {
          const m = meta.get(this);
          const entry = m ? start(m.method, m.url) : null;
          if (entry) this.addEventListener('loadend', () => finish(entry, this.status), { once: true });
        } catch { /* ignore */ }
        return send.apply(this, arguments);
      };
      proto.open = installed.wrappedOpen;
      proto.send = installed.wrappedSend;
    }
  }

  function restore() {
    if (!installed) return;
    const proto = win.XMLHttpRequest?.prototype;
    // Only undo our own wrapper: if the app (or another tool) patched on top of us, leave theirs in place.
    if (installed.wrappedFetch && win.fetch === installed.wrappedFetch) win.fetch = installed.fetch;
    if (proto && proto.open === installed.wrappedOpen) proto.open = installed.open;
    if (proto && proto.send === installed.wrappedSend) proto.send = installed.send;
    installed = null;
  }

  let cancelCurrent = null;
  return {
    /**
     * Waits for the next click on the page (not on `ignore`), lets it happen normally, records the requests made
     * in the following `windowMs`, waits briefly for them to finish, then restores fetch/XHR.
     * @returns {Promise<{target: Element, requests: object[]} | null>}  null if cancelled
     */
    record({ ignore, windowMs = 3000, settleMs = 2000, doc = win.document } = {}) {
      if (cancelCurrent) cancelCurrent();
      return new Promise((resolve) => {
        let timer = null;
        let done = false;
        const end = (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          doc.removeEventListener('click', onClick, true);
          doc.removeEventListener('keydown', onKey, true);
          const entries = session?.entries || [];
          session = null;
          restore();
          cancelCurrent = null;
          resolve(value && { ...value, requests: entries.map(({ t, ...e }) => e) });
        };
        // This Escape cancels the recording only; it must not also close the panel or reach the app.
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); end(null); } };
        const onClick = (e) => {
          if (ignore && (e.target === ignore || ignore.contains?.(e.target))) return;
          doc.removeEventListener('click', onClick, true);
          const target = e.target;
          // The click itself goes through untouched: we only start listening to the network now.
          session = { entries: [], open: true };
          timer = setTimeout(() => {
            if (session) session.open = false;
            const pending = () => (session?.entries || []).some((x) => x.status === null);
            const deadline = Date.now() + settleMs;
            const wait = () => (pending() && Date.now() < deadline ? (timer = setTimeout(wait, 50)) : end({ target }));
            wait();
          }, windowMs);
        };
        try { install(); } catch { /* without interception we still report the click */ }
        doc.addEventListener('click', onClick, true);
        doc.addEventListener('keydown', onKey, true);
        cancelCurrent = () => end(null);
      });
    },
    /** Stops a pending or running recording and restores fetch/XHR. Safe to call any time. */
    cancel() { if (cancelCurrent) cancelCurrent(); else restore(); },
    get active() { return !!cancelCurrent; },
  };
}

const visible = (el) => { try { return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'; } catch { return true; } };

/**
 * The interactive elements on screen, described for the code index. Field VALUES are never read.
 * @param {Document} doc
 * @param {{exclude?: Element, describe: (el: Element) => object, limit?: number}} o
 */
export function collectScreen(doc, { exclude, describe, limit = 200 } = {}) {
  const out = [];
  for (const el of doc.querySelectorAll(INTERACTIVE)) {
    if (out.length >= limit) break;
    if (exclude && (el === exclude || exclude.contains?.(el))) continue;
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const d = describe(el);
    // describe() may fall back to .value; for fields that is what the user typed, so it is dropped here.
    if (FIELD.test(tag) && !['submit', 'button', 'reset', 'image'].includes(type)) d.text = undefined;
    const form = el.closest?.('form');
    out.push({
      ...d,
      tag,
      role: el.getAttribute('role') || undefined,
      type: type || undefined,
      form: form && form !== el ? { id: form.id || undefined, ariaLabel: form.getAttribute('aria-label') || undefined, name: form.getAttribute('name') || undefined } : undefined,
    });
  }
  return out;
}
