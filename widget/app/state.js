// The dashboard's shared pieces: the state store, the API helper, formatters and tiny DOM helpers.
// Everything is DOM nodes and textContent. Server data never becomes markup.
import { redactSecrets } from '../../src/redact.js';

const SECRETS_KEY = 'explain-it-back:secrets'; // the same tab-only place the widget keeps the developer token
const SVG = 'http://www.w3.org/2000/svg';

/** createElement with a class and text. */
export function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

/** A button that is a real <button>, with an accessible name. */
export function button(cls, label, onClick, { text, title } = {}) {
  const b = h('button', cls, text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  if (title) b.title = title;
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

// 24x24 stroke icons (path data only), drawn through the SVG DOM API.
const PATHS = {
  logo: 'M12 3a4 4 0 0 0-4 4 4 4 0 0 0-3 6.5A4 4 0 0 0 8 20h8a4 4 0 0 0 3-6.5A4 4 0 0 0 16 7a4 4 0 0 0-4-4zM12 3v17M8 11h4M12 14h4',
  play: 'M6 4l14 8-14 8z',
  graph: 'M6 6m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M18 6m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M12 18m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7.5 7.5l3 8.5M16.5 7.5l-3 8.5',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  info: 'M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 16v-4M12 8h.01',
  help: 'M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0-18 0M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4.5M12 17.5h.01',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  shield: 'M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6zM8.5 12l2.5 2.5L15.5 9.5',
  chevron: 'M6 9l6 6 6-6',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  send: 'M4 12l16-8-6 16-2.5-6.5z',
  stop: 'M7 7h10v10H7z',
  chat: 'M4 5h16v11H9l-5 4z',
  sun: 'M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  bug: 'M12 8a4 4 0 0 1 4 4v3a4 4 0 0 1-8 0v-3a4 4 0 0 1 4-4zM9 8V6a3 3 0 0 1 6 0v2M4 13h4M16 13h4M5 19l3-2M19 19l-3-2M5 7l3 2M19 7l-3 2',
  flow: 'M4 6h6v4H4zM14 14h6v4h-6zM10 8h2a2 2 0 0 1 2 2v4',
  wrench: 'M14.5 6.5a4 4 0 0 0 4.9 4.9L21 13l-8 8-4-4 8-8zM3 21l4-1-3-3z',
  menu: 'M4 7h16M4 12h16M4 17h16',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  app: 'M4 5h16v14H4zM4 9h16',
};

/** A decorative SVG icon (hidden from assistive tech: the button around it carries the name). */
export function icon(name, size = 18) {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  s.classList.add('ico');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', PATHS[name] || PATHS.info);
  s.append(p);
  return s;
}

/** A store: `state` is one object everyone reads; `set(patch)` merges and tells every subscriber. */
export function createStore(initial) {
  const state = { ...initial };
  const subs = new Set();
  return {
    state,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    set(patch) { Object.assign(state, patch); for (const fn of [...subs]) { try { fn(state); } catch (e) { console.error('mikiwame: a subscriber failed', e); } } },
  };
}

/** The server base ("/explain"), from where this page was opened. */
export function serverBase(loc = location) {
  return loc.origin + loc.pathname.replace(/\/app\/?$/, '');
}

/** Request headers: the developer token from this tab (set in the widget, or here), never from the URL. */
export function makeHeaders() {
  return () => {
    let token = '';
    try { token = JSON.parse(sessionStorage.getItem(SECRETS_KEY) || '{}').devToken || ''; } catch { /* no token */ }
    return { 'content-type': 'application/json', ...(token ? { 'x-explain-dev-token': token } : {}) };
  };
}
export function storeToken(token) {
  try {
    const cur = JSON.parse(sessionStorage.getItem(SECRETS_KEY) || '{}');
    sessionStorage.setItem(SECRETS_KEY, JSON.stringify({ ...cur, devToken: token }));
  } catch { /* storage unavailable */ }
}

/** A tiny fetch wrapper. Resolves {ok, status, data}; a network failure resolves status 0 (never throws, except aborts). */
export function createApi({ server, headers }) {
  return async function api(path, { method = 'GET', body, signal } = {}) {
    try {
      const res = await fetch(`${server}/${path}`, { method, headers: headers(), signal, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      return { ok: false, status: 0, data: { error: `Cannot reach the mikiwame server (${server}). It may be stopped or restarting.` } };
    }
  };
}

export const fmtMs = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)}s` : n >= 10 ? `${Math.round(n)}ms` : `${(Math.round(n * 10) / 10).toString()}ms`);
export const fmtClock = (sec) => { const s = Math.max(0, Math.floor(sec)); const p = (x) => String(x).padStart(2, '0'); return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`; };
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Redaction numbers for a flow, for display only. `masked` = values the server already hid ("[REDACTED]");
 * `leftover` = values that still look secret to the same detector the server uses; `ran` = request data was captured,
 * so the server's redaction ran over it.
 */
export function redactionOf(flow) {
  if (!flow) return { ran: false, masked: 0, leftover: 0 };
  const text = JSON.stringify(flow.requests || []);
  const masked = (text.match(/\[REDACTED\]/g) || []).length;
  const ran = (flow.requests || []).some((r) => r.net);
  return { ran, masked, leftover: ran ? redactSecrets(text).count : 0 };
}

/** The question set behind the sidebar's Quick Actions and the chips under the input. */
export const QUICK_ACTIONS = [
  { id: 'error', icon: 'bug', label: 'Explain this error', question: 'Explain the error or failed request in this investigation in simple words: what failed, where, and why. If nothing failed, say so plainly.' },
  { id: 'root', icon: 'wrench', label: 'Find root cause', question: 'Find the root cause: where did the data first go wrong in this investigation? Use only what was recorded, and say what was not observed.' },
  { id: 'flow', icon: 'flow', label: 'Show me the flow', question: 'Show me the flow of this investigation end to end, step by step, from the click to the response and what the page did next.' },
  { id: 'fix', icon: 'spark', label: 'Suggest a fix', question: 'Suggest a fix for what went wrong in this investigation. It is a suggestion for me to review, not something verified. Name the file and line.' },
];
export const CHIPS = [
  { label: 'Show me the code', question: 'Show me the code that handles this flow, with the file and line of each step.' },
  { label: 'What if this fails?', question: 'What happens in this flow if a step fails? Walk through the failure paths the code shows, and say which are not recorded.' },
  { label: 'How to improve this?', question: 'How could this flow be improved? Give up to three concrete improvements, each with its reason and the evidence.' },
];
