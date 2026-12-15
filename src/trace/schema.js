// The span record: one finished unit of work that REALLY ran. Spans are observed evidence; nothing here is inferred.
// Everything arriving over the network is re-validated by validateSpan() and nothing is trusted: sizes are capped,
// ids and enums are checked, unknown fields are dropped.
import { isSpanId, isTraceId } from './ids.js';
import { scrub } from './redact.js';
import { cleanNet } from './net.js';

export const SCHEMA_VERSION = 1;
export const KINDS = new Set(['http.server', 'http.client', 'function', 'dom.event', 'exception', 'logpoint', 'browser.nav']);
export const OUTCOMES = new Set(['ok', 'error', 'unfinished']);
export const SOURCES = new Set(['node', 'browser']);
const MAX_ATTRS = 24;

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
const num = (v, lo, hi) => (Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

function cleanAttrs(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return undefined;
  const out = {};
  for (const k of Object.keys(a).slice(0, MAX_ATTRS)) {
    const v = a[k];
    const key = k.replace(/[^\w.:-]/g, '').slice(0, 40);
    if (!key) continue;
    if (typeof v === 'string') out[key] = scrub(v).slice(0, 200);
    else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (typeof v === 'boolean') out[key] = v;
    else if (v && typeof v === 'object') { try { const j = JSON.stringify(v); if (j.length <= 2000) out[key] = JSON.parse(scrub(j)); } catch { /* skip */ } }
  }
  return out;
}

/** @returns {{ok: true, span: object} | {ok: false, reason: string}} */
export function validateSpan(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not an object' };
  if (raw.type !== 'span') return { ok: false, reason: 'type must be "span"' };
  if (!isTraceId(raw.traceId)) return { ok: false, reason: 'bad traceId' };
  if (!isSpanId(raw.spanId)) return { ok: false, reason: 'bad spanId' };
  if (raw.parentId != null && !isSpanId(raw.parentId)) return { ok: false, reason: 'bad parentId' };
  if (!KINDS.has(raw.kind)) return { ok: false, reason: 'unknown kind' };
  if (!SOURCES.has(raw.source)) return { ok: false, reason: 'unknown source' };
  const name = str(raw.name, 200);
  if (!name) return { ok: false, reason: 'missing name' };
  const t0 = num(raw.t0, 1e12, 1e13); // epoch milliseconds, 2001..2286
  if (t0 === undefined) return { ok: false, reason: 'bad t0' };
  const durMs = num(raw.durMs, 0, 86_400_000);
  const outcome = OUTCOMES.has(raw.outcome) ? raw.outcome : 'ok';
  const span = {
    v: SCHEMA_VERSION, type: 'span', traceId: raw.traceId, spanId: raw.spanId, parentId: raw.parentId || null,
    kind: raw.kind, source: raw.source, name, t0, durMs: durMs ?? 0, outcome,
    provenance: 'observed', // set here, never taken from the sender
  };
  if (raw.parentKnown === false) span.parentKnown = false;
  const file = str(raw.file, 300);
  if (file) span.file = file.replace(/\\/g, '/');
  const line = num(raw.line, 1, 10_000_000);
  if (line !== undefined) span.line = Math.floor(line);
  if (raw.locationSource === 'declared' || raw.locationSource === 'index') span.locationSource = raw.locationSource;
  const fn = str(raw.fn, 120);
  if (fn) span.fn = fn;
  const pid = num(raw.pid, 0, 2 ** 31);
  if (pid !== undefined) span.pid = pid;
  const attrs = cleanAttrs(raw.attrs);
  if (attrs && Object.keys(attrs).length) span.attrs = attrs;
  if (raw.error && typeof raw.error === 'object') {
    span.error = { name: str(raw.error.name, 60) || 'Error', message: scrub(str(raw.error.message, 300) || '') };
    const ef = str(raw.error.file, 200);
    if (ef) { span.error.file = ef.replace(/\\/g, '/'); const el = num(raw.error.line, 1, 10_000_000); if (el !== undefined) span.error.line = Math.floor(el); }
  }
  if (Array.isArray(raw.args)) span.args = raw.args.slice(0, 8).map((a) => cleanAttrs({ a })?.a).filter(Boolean);
  if (raw.ret && typeof raw.ret === 'object') span.ret = cleanAttrs({ r: raw.ret })?.r;
  // What a request looked like (headers, bodies), redacted again here: the sender is never trusted.
  if (raw.kind === 'http.client' && raw.net) { const net = cleanNet(raw.net); if (net) span.net = net; }
  return { ok: true, span };
}

/** A manifest says which functions of a file were instrumented (and which were not, and why): the coverage record. */
export function validateManifest(raw) {
  if (!raw || raw.type !== 'manifest' || typeof raw.file !== 'string') return { ok: false, reason: 'bad manifest' };
  const functions = (Array.isArray(raw.functions) ? raw.functions : []).slice(0, 2000).map((f) => ({ name: str(f?.name, 120), line: num(f?.line, 1, 1e7), endLine: num(f?.endLine, 1, 1e7) })).filter((f) => f.name && f.line);
  const skipped = (Array.isArray(raw.skipped) ? raw.skipped : []).slice(0, 200).map((s) => ({ reason: str(s?.reason, 160) || 'unknown', line: num(s?.line, 1, 1e7), name: str(s?.name, 120) }));
  return { ok: true, manifest: { type: 'manifest', source: SOURCES.has(raw.source) ? raw.source : 'node', file: raw.file.slice(0, 300).replace(/\\/g, '/'), functions, skipped, whole: str(raw.whole, 200) || undefined } };
}
