// Small DOM helpers shared by the dashboard panels. Plain DOM nodes and textContent only: recorded data is never
// parsed as HTML.

export const h = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

export const fmtMs = (n) => {
  if (!Number.isFinite(n)) return '';
  if (n >= 1000) return `${(n / 1000).toFixed(2)} s`;
  return `${Math.round(n * 10) / 10} ms`;
};

export const locText = (file, line) => (file ? `${file}${line ? `:${line}` : ''}` : '');

// ---- icons: fixed inline SVG shapes, built node by node ----
const ICONS = {
  monitor: [['rect', { x: 2, y: 3, width: 20, height: 14, rx: 2 }], ['path', { d: 'M8 21h8M12 17v4' }]],
  cloud: [['path', { d: 'M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z' }]],
  server: [['rect', { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ['rect', { x: 2, y: 14, width: 20, height: 8, rx: 2 }], ['path', { d: 'M6 6h.01M6 18h.01' }]],
  database: [['ellipse', { cx: 12, cy: 5, rx: 9, ry: 3 }], ['path', { d: 'M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0' }]],
  response: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'm8.5 12 2.5 2.5 4.5-5' }]],
  check: [['path', { d: 'm5 12.5 4.5 4.5L19 7.5' }]],
  code: [['path', { d: 'm16 18 6-6-6-6M8 6l-6 6 6 6' }]],
  cross: [['path', { d: 'M6 6l12 12M18 6 6 18' }]],
  dash: [['path', { d: 'M6 12h12' }]],
  arrow: [['path', { d: 'M4 12h15M13 6l6 6-6 6' }]],
  copy: [['rect', { x: 9, y: 9, width: 12, height: 12, rx: 2 }], ['path', { d: 'M5 15V5a2 2 0 0 1 2-2h8' }]],
  help: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01' }]],
  flag: [['path', { d: 'M5 21V4M5 4h11l-2 4 2 4H5' }]],
};
export function icon(name, size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(k, v);
  svg.classList.add('pn-ico');
  for (const [tag, attrs] of ICONS[name] || []) {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
  }
  return svg;
}

/** The "?" button: asks the AI one question through the host (which owns consent). */
export function askButton(ctx, subject, question) {
  const b = h('button', 'pn-ask');
  b.type = 'button';
  b.append(icon('help', 15));
  b.setAttribute('aria-label', `Ask about ${subject}`);
  b.title = 'Ask the AI about this (you approve what is sent)';
  b.onclick = (e) => { e.stopPropagation(); ctx.ask?.(question); };
  return b;
}

/** Copies text; reports through `onDone(ok)`. */
export async function copyText(text, onDone) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {
    try {
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;opacity:0';
      document.body.append(t); t.select(); ok = document.execCommand('copy'); t.remove();
    } catch { ok = false; }
  }
  onDone?.(ok);
}

/** Text with every [REDACTED] shown as a pill. Never tries to restore a hidden value. */
export function withRedactions(text) {
  const frag = document.createDocumentFragment();
  String(text).split(/(\[REDACTED\])/).forEach((part) => {
    if (part === '[REDACTED]') { const p = h('span', 'pn-redacted', 'REDACTED'); p.title = 'Hidden by mikiwame before it was stored'; frag.append(p); } else if (part) frag.append(document.createTextNode(part));
  });
  return frag;
}

/** Re-render while keeping keyboard focus on the same control (matched by data-fk). */
export function keepFocus(root, render) {
  const fk = root.contains(document.activeElement) ? document.activeElement.dataset?.fk : null;
  render();
  if (fk) [...root.querySelectorAll('[data-fk]')].find((n) => n.dataset.fk === fk)?.focus();
}

/** One selection shared by every panel mounted with the same ctx (stage, request, location). */
const stores = new WeakMap();
export function selectionOf(ctx) {
  let s = stores.get(ctx);
  if (!s) {
    const subs = new Set();
    s = { v: {}, get() { return this.v; }, set(patch) { this.v = { ...this.v, ...patch }; subs.forEach((f) => f(this.v)); }, on(f) { subs.add(f); return () => subs.delete(f); } };
    stores.set(ctx, s);
  }
  return s;
}

/** `${server}/route`, with the host's headers. Resolves null on any failure: panels show a calm "not available". */
export async function getJson(ctx, route) {
  try {
    const res = await fetch(`${String(ctx.server || '').replace(/\/$/, '')}/${route}`, { headers: ctx.headers?.() || {} });
    const body = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, body } : { ok: false, status: res.status, error: body.error || `The server answered ${res.status}.` };
  } catch (e) { return { ok: false, error: `Could not reach the server (${e.message}).` }; }
}

export const primaryRequest = (flow) => flow?.requests?.find((r) => !r.thirdParty) || flow?.requests?.[0] || null;
