// What a trace may contain. Rule: by default NO VALUES. Capture levels are explicit and ordered:
//   off      nothing is recorded
//   basic    http and function spans: names, files, lines, timing, outcome, error name and message
//   detailed + the SHAPE of arguments and return values: type, length, key names. Never a value.
//   values   + scalar values, truncated and redacted (secret-looking keys and strings are replaced). Explicit opt-in only.
// Everything here is bounded (depth, keys, string length) and never calls user code: getters are not invoked.
import { REDACTED, isSecretName, redact } from '../redact.js';

/** Personal data that is not a "secret": emails and long digit runs (card, account and phone numbers). Applied to every recorded string. */
export function scrubPII(text) {
  return String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]')
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[number]')
    .replace(/\+?\d[\d\s().-]{8,}\d/g, '[number]');
}
/** Secrets first, then personal data. The one function every recorded string goes through. */
export const scrub = (text) => scrubPII(redact(text));

export const LEVELS = ['off', 'basic', 'detailed', 'values'];
export const levelAtLeast = (level, min) => LEVELS.indexOf(level) >= LEVELS.indexOf(min);
export const normalizeLevel = (l) => (LEVELS.includes(l) ? l : 'basic');

const MAX_KEYS = 12;
const MAX_STR = 80;
const MAX_DEPTH = 2;
// Keys that are personal data even when they are not "secrets" by name.
const PERSONAL = /^(e-?mail|phone|mobile|ssn|dob|birth\w*|address|first_?name|last_?name|full_?name|card\w*|cvv|iban|passport)$/i;
export const isSensitiveKey = (k) => isSecretName(k) || PERSONAL.test(String(k)) || /pass(word|wd)?|secret|token|authorization|cookie|session|credential|bearer|jwt/i.test(String(k));

function own(obj, key) {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d && 'value' in d ? { ok: true, value: d.value } : { ok: false };
}

/** @returns {object} JSON-safe metadata about `v`, never `v` itself unless level is "values" and it is safe. */
export function describeValue(v, { level = 'detailed', depth = 0, key } = {}) {
  try {
    if (v === null) return { t: 'null' };
    const t = typeof v;
    const sensitive = key !== undefined && isSensitiveKey(key);
    if (t === 'string') {
      const d = { t, n: v.length };
      if (levelAtLeast(level, 'values')) { if (sensitive) d.redacted = true; else d.v = scrub(v).slice(0, MAX_STR); }
      return d;
    }
    if (t === 'number' || t === 'boolean' || t === 'bigint') {
      const d = { t };
      if (levelAtLeast(level, 'values')) { if (sensitive) d.redacted = true; else d.v = t === 'bigint' ? String(v) : v; }
      return d;
    }
    if (t === 'undefined' || t === 'symbol') return { t };
    if (t === 'function') return { t: 'function', name: String(v.name || '').slice(0, 60) };
    if (Array.isArray(v)) {
      const d = { t: 'array', n: v.length };
      if (v.length && depth < MAX_DEPTH) { const first = own(v, '0'); if (first.ok) d.of = describeValue(first.value, { level, depth: depth + 1 }).t; }
      return d;
    }
    if (ArrayBuffer.isView(v)) return { t: 'bytes', n: v.byteLength };
    if (v instanceof Date) return { t: 'date' };
    if (v instanceof Error) return { t: 'error', name: String(v.name).slice(0, 60) };
    const keys = Object.keys(v);
    const d = { t: 'object', n: keys.length, keys: keys.slice(0, MAX_KEYS) };
    if (v.constructor && v.constructor !== Object && typeof v.constructor.name === 'string') d.class = v.constructor.name.slice(0, 60);
    if (levelAtLeast(level, 'values') && depth < MAX_DEPTH) {
      d.props = {};
      for (const k of keys.slice(0, MAX_KEYS)) {
        const p = own(v, k);
        d.props[k] = p.ok ? describeValue(p.value, { level, depth: depth + 1, key: k }) : { t: 'accessor' };
      }
    }
    return d;
  } catch {
    return { t: 'unknown' };
  }
}

/** The arguments (or return value) of a call, as the capture level allows. Returns undefined at basic/off. */
export function describeArgs(args, level) {
  if (!levelAtLeast(level, 'detailed') || !args) return undefined;
  try {
    return Array.from(args, (a) => describeValue(a, { level })).slice(0, 8);
  } catch { return undefined; }
}

const cwd = () => { try { return globalThis.process?.cwd?.().replace(/\\/g, '/') || ''; } catch { return ''; } };

/** Error name, redacted message and the first stack frame, as project-relative file:line. */
export function describeError(err) {
  const name = String(err?.name || (typeof err === 'object' ? 'Error' : typeof err)).slice(0, 60);
  const message = scrub(String(err?.message ?? err ?? '')).slice(0, 300);
  const out = { name, message };
  const stack = typeof err?.stack === 'string' ? err.stack : '';
  const base = cwd();
  for (const line of stack.split('\n').slice(1, 12)) {
    const m = /\(?((?:file:\/\/\/)?[A-Za-z]:[\\/][^():]+|\/[^():]+|https?:\/\/[^():]+):(\d+):\d+\)?\s*$/.exec(line.trim());
    if (!m) continue;
    let f = m[1].replace(/^file:\/\/\//, '').replace(/\\/g, '/');
    if (f.includes('/node_modules/') || f.startsWith('node:') || f.includes('/src/trace/')) continue;
    if (base && f.toLowerCase().startsWith(`${base.toLowerCase()}/`)) f = f.slice(base.length + 1);
    out.file = f.slice(-200);
    out.line = Number(m[2]);
    break;
  }
  return out;
}

export { REDACTED };
