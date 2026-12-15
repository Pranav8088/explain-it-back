// What a request looked like, for the developer who is investigating it: method, URL, headers, body, response.
// Everything here is REDACTED BEFORE IT IS STORED OR SENT ANYWHERE. The browser calls these functions at capture time
// (values never leave the page unredacted) and the server calls them again at ingest (it never trusts the sender).
//
// Rules, in the order they apply:
//   1. A value whose NAME says secret or personal (password, token, authorization, cookie, api key, session, email...)
//      is replaced by [REDACTED], whatever it holds.
//   2. Every remaining string goes through scrub(): secret-looking strings (JWTs, sk- keys, ...) and personal data
//      (emails, long digit runs) are replaced, wherever they hide.
//   3. Everything is bounded: header count, key count, array length, string and body length.
//   4. Only text is read. Binary and streaming bodies are reported by size, never read.
// Browser-safe, no dependencies beyond the other trace helpers.
import { REDACTED } from '../redact.js';
import { isSensitiveKey, scrub } from './redact.js';
import { sanitizeRequestUrl } from '../sanitize-path.js';

export const NET_LIMITS = { headers: 40, headerValue: 200, keys: 40, items: 10, depth: 6, string: 300, body: 4000 };
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|token|secret|session|credential|password|signature|api[-_]?key/i;
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql|html/i;

export const isTextual = (contentType) => TEXTUAL.test(String(contentType || ''));

/** Header names are lower-cased; sensitive ones keep their name (so you can see they were sent) but never their value. */
export function redactHeaders(headers) {
  const out = {};
  let entries = [];
  try {
    if (!headers) entries = [];
    else if (typeof headers.forEach === 'function' && typeof headers.get === 'function') headers.forEach((v, k) => entries.push([k, v])); // Headers
    else if (Array.isArray(headers)) entries = headers;
    else entries = Object.entries(headers);
  } catch { entries = []; }
  for (const [k, v] of entries.slice(0, NET_LIMITS.headers)) {
    const name = String(k).toLowerCase().replace(/[^\w-]/g, '').slice(0, 60);
    if (!name || name === 'traceparent') continue; // traceparent is added by the recorder, not by the app
    out[name] = SENSITIVE_HEADER.test(name) || isSensitiveKey(name) ? REDACTED : scrub(String(v)).slice(0, NET_LIMITS.headerValue);
  }
  return out;
}

function walk(v, depth, key) {
  if (key !== undefined && isSensitiveKey(key) && v !== null && v !== undefined) return REDACTED;
  if (typeof v === 'string') return scrub(v).slice(0, NET_LIMITS.string);
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v;
  if (depth >= NET_LIMITS.depth) return '[nested]';
  if (Array.isArray(v)) {
    const out = v.slice(0, NET_LIMITS.items).map((x) => walk(x, depth + 1));
    if (v.length > NET_LIMITS.items) out.push(`…${v.length - NET_LIMITS.items} more`);
    return out;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).slice(0, NET_LIMITS.keys)) out[k] = walk(v[k], depth + 1, k);
    return out;
  }
  return undefined;
}

const clip = (s) => (s.length > NET_LIMITS.body ? `${s.slice(0, NET_LIMITS.body)}\n…[truncated]` : s);

/**
 * A request or response body as redacted text. JSON and form bodies keep their shape (keys), with values redacted by
 * name; anything else is scrubbed and clipped. Non-text bodies are only described.
 * @param {string|null|undefined} text   the body as text, or null if it was not captured
 * @param {string} [contentType]
 * @param {{bytes?: number}} [o]
 */
export function redactBody(text, contentType = '', { bytes } = {}) {
  if (text === null || text === undefined) return undefined;
  if (typeof text !== 'string') return `(not captured: ${typeof text})`;
  if (!text.length) return '';
  const type = String(contentType).toLowerCase();
  try {
    if (/x-www-form-urlencoded/.test(type)) {
      const o = {};
      for (const [k, v] of new URLSearchParams(text)) { if (Object.keys(o).length < NET_LIMITS.keys) o[k] = walk(v, 1, k); }
      return clip(JSON.stringify(o, null, 2));
    }
    if (/json/.test(type) || /^\s*[[{]/.test(text)) {
      try { return clip(JSON.stringify(walk(JSON.parse(text), 0), null, 2)); } catch { /* cut off or not JSON: scrub as text */ }
    }
  } catch { /* fall through */ }
  const looksHtml = /html/.test(type) || /^\s*<!doctype html|^\s*<html/i.test(text);
  if (looksHtml) return `(HTML page, ${bytes ?? text.length} bytes)`;
  return clip(scrub(text));
}

/** URL for display: sanitized path (ids, tokens and emails replaced) plus the query, with secret values redacted. */
export function redactUrl(url, origin = 'http://localhost') {
  const s = sanitizeRequestUrl(url, origin);
  if (!s) return null;
  let query = '';
  try {
    const u = new URL(String(url), origin);
    const parts = [];
    for (const [k, v] of u.searchParams) { if (parts.length < 12) parts.push(`${encodeURIComponent(k).slice(0, 40)}=${isSensitiveKey(k) ? REDACTED : encodeURIComponent(scrub(v).slice(0, 60))}`); }
    if (parts.length) query = `?${parts.join('&')}`;
  } catch { /* no query */ }
  return `${s.host ? `${s.host}` : ''}${s.path}${query}`.slice(0, 400);
}

/** A request body from what a page hands to fetch/XHR, as text, or a description when it is not text. */
export function bodyToText(body) {
  try {
    if (body === null || body === undefined) return { text: null };
    if (typeof body === 'string') return { text: body };
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return { text: body.toString(), type: 'application/x-www-form-urlencoded' };
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const o = {};
      for (const [k, v] of body) { if (Object.keys(o).length < NET_LIMITS.keys) o[k] = typeof v === 'string' ? v : '[file]'; }
      return { text: JSON.stringify(o), type: 'application/json' };
    }
    const size = body.size ?? body.byteLength;
    return { text: `(binary, ${Number.isFinite(size) ? size : '?'} bytes, not captured)` };
  } catch { return { text: null }; }
}

/** Reads at most `max` bytes of a cloned response as text. Never throws; the app's own response is untouched. */
export async function readCapped(res, max = 16_000) {
  try {
    if (!res?.body?.getReader) return await res.text().then((t) => t.slice(0, max));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = '';
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      text += dec.decode(value, { stream: true });
      if (n >= max) { try { await reader.cancel(); } catch { /* done anyway */ } break; }
    }
    return text.slice(0, max);
  } catch { return null; }
}

/**
 * The one validated shape stored on a request span. Called with raw capture in the browser and with whatever arrives
 * at the server: both redact again, so a sender that skipped redaction (or a bug in it) still cannot leak.
 */
export function cleanNet(raw, origin = 'http://localhost') {
  if (!raw || typeof raw !== 'object') return undefined;
  const s = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const out = {};
  const url = s(raw.url, 600);
  if (url) out.url = redactUrl(url, origin) || scrub(url).slice(0, 400);
  const method = s(raw.method, 12);
  if (method) out.method = method.toUpperCase().replace(/[^A-Z]/g, '');
  if (Number.isInteger(raw.status) && raw.status >= 0 && raw.status < 1000) out.status = raw.status;
  const statusText = s(raw.statusText, 60);
  if (statusText) out.statusText = scrub(statusText);
  if (raw.reqHeaders && typeof raw.reqHeaders === 'object') out.reqHeaders = redactHeaders(raw.reqHeaders);
  if (raw.resHeaders && typeof raw.resHeaders === 'object') out.resHeaders = redactHeaders(raw.resHeaders);
  const reqBody = s(raw.reqBody, NET_LIMITS.body * 2);
  if (reqBody !== undefined) out.reqBody = redactBody(reqBody, out.reqHeaders?.['content-type'] || raw.reqType);
  const resBody = s(raw.resBody, NET_LIMITS.body * 2);
  if (resBody !== undefined) out.resBody = redactBody(resBody, out.resHeaders?.['content-type'] || raw.resType);
  if (raw.error) out.error = scrub(String(raw.error)).slice(0, 200);
  return Object.keys(out).length ? out : undefined;
}
