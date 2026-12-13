// W3C Trace Context ids and header, usable in Node and in the browser.
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
function rand(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}
const ZERO32 = '0'.repeat(32);
const ZERO16 = '0'.repeat(16);

export const newTraceId = () => { let id; do id = hex(rand(16)); while (id === ZERO32); return id; };
export const newSpanId = () => { let id; do id = hex(rand(8)); while (id === ZERO16); return id; };
export const isTraceId = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s) && s !== ZERO32;
export const isSpanId = (s) => typeof s === 'string' && /^[0-9a-f]{16}$/.test(s) && s !== ZERO16;

/** `00-<trace>-<span>-<flags>` -> {traceId, spanId, sampled}, or null if it is not a valid version-00 header. */
export function parseTraceparent(h) {
  if (typeof h !== 'string' || h.length !== 55) return null;
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(h);
  if (!m || !isTraceId(m[1]) || !isSpanId(m[2])) return null;
  return { traceId: m[1], spanId: m[2], sampled: (parseInt(m[3], 16) & 1) === 1 };
}
export const formatTraceparent = ({ traceId, spanId, sampled = true }) => `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
