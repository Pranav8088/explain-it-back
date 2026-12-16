// Redaction through the Rust engine, with the JavaScript implementation as the reference and the fallback.
// The engine does the work (one implementation, batched: a whole prompt is one round trip); when it is missing,
// older than these methods, or fails for any reason, the SAME text goes through the JavaScript functions instead.
// The two are proven identical by test/unit/redact-parity.test.mjs, so which one ran never changes what leaves the machine.
//
// Browser code does not use this file: the widget keeps its own copy of src/redact.js (it cannot call Rust).
import { redactSecrets, sensitiveNames } from '../redact.js';
import { scrubPII } from '../trace/redact.js';
import { cleanNet } from '../trace/net.js';
import { getEngineClient } from './index.js';

const TIMEOUT_MS = 15_000;

/** The engine's answer, or null whenever the caller must use JavaScript. Never throws. */
async function ask(method, params, client) {
  try {
    const c = client === undefined ? getEngineClient() : client;
    if (!c) return null;
    const info = await c.start();
    if (!info?.capabilities?.includes(method)) return null;
    return await c.request(method, { ...params, sensitiveNames: sensitiveNames() }, { timeoutMs: TIMEOUT_MS });
  } catch {
    return null;
  }
}

// A lone surrogate cannot travel as JSON to the engine; such text is handled in JavaScript.
const wellFormed = (s) => typeof s === 'string' && (typeof s.isWellFormed !== 'function' || s.isWellFormed());

/**
 * `redactSecrets` (mode "secrets") or `scrub` = secrets then personal data (mode "scrub") over a batch of texts.
 * @param {string[]} texts
 * @param {{mode?: 'secrets'|'scrub', client?: object|null}} [o]
 * @returns {Promise<{texts: string[], counts: number[], via: 'rust'|'js'}>}
 */
export async function redactTextsViaEngine(texts, { mode = 'secrets', client } = {}) {
  const js = () => {
    const r = texts.map((t) => redactSecrets(t));
    return { texts: r.map((x) => (mode === 'scrub' ? scrubPII(x.text) : x.text)), counts: r.map((x) => x.count), via: 'js' };
  };
  if (!Array.isArray(texts) || !texts.length || !texts.every(wellFormed)) return js();
  const r = await ask('redact.text', { texts, mode }, client);
  const ok = r && Array.isArray(r.texts) && Array.isArray(r.counts) && r.texts.length === texts.length && r.counts.length === texts.length && r.texts.every((t) => typeof t === 'string');
  return ok ? { texts: r.texts, counts: r.counts, via: 'rust' } : js();
}

/**
 * `redactPrompt` for a model request: the system prompt and every string message in one batch.
 * @returns {Promise<{request: object, count: number, via: 'rust'|'js'}>} the redacted request and how many secrets it held
 */
export async function redactPromptViaEngine(request, o = {}) {
  const slots = []; // where each batched text goes back
  const texts = [];
  if (typeof request.system === 'string') { slots.push(-1); texts.push(request.system); }
  if (Array.isArray(request.messages)) request.messages.forEach((m, i) => { if (m && typeof m.content === 'string') { slots.push(i); texts.push(m.content); } });
  const r = texts.length ? await redactTextsViaEngine(texts, o) : { texts: [], counts: [], via: 'js' };
  // The shape redactPrompt returns: both keys always present, other message fields untouched.
  const out = {
    ...request,
    system: slots[0] === -1 ? r.texts[0] : request.system,
    messages: Array.isArray(request.messages) ? request.messages.slice() : request.messages,
  };
  slots.forEach((slot, j) => { if (slot !== -1) out.messages[slot] = { ...request.messages[slot], content: r.texts[j] }; });
  return { request: out, count: r.counts.reduce((a, b) => a + b, 0), via: r.via };
}

// The wire form of a captured request, or null when only the reference can handle it (headers that are not a plain object).
function toWire(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const w = {};
  for (const k of ['url', 'method', 'statusText', 'reqBody', 'resBody']) if (typeof raw[k] === 'string') w[k] = raw[k];
  if (typeof raw.status === 'number') w.status = raw.status;
  for (const k of ['reqHeaders', 'resHeaders']) {
    const h = raw[k];
    if (!h || typeof h !== 'object') continue;
    if (Array.isArray(h) || (typeof h.forEach === 'function' && typeof h.get === 'function')) return null;
    w[k] = Object.entries(h).map(([name, v]) => [name, String(v)]); // Object.entries order, which a JSON object cannot carry
  }
  if (raw.reqType !== undefined) w.reqType = String(raw.reqType);
  if (raw.resType !== undefined) w.resType = String(raw.resType);
  if (raw.error) w.error = String(raw.error);
  const strings = [...Object.values(w).filter((v) => typeof v === 'string'), ...['reqHeaders', 'resHeaders'].flatMap((k) => (w[k] || []).flat())];
  return strings.every(wellFormed) ? w : null;
}

const assemble = (r) => {
  const out = {};
  const headers = (pairs) => { const h = {}; for (const [k, v] of pairs) h[k] = v; return h; };
  if (r.url !== undefined) out.url = r.url;
  if (r.method !== undefined) out.method = r.method;
  if (r.status !== undefined) out.status = r.status;
  if (r.statusText !== undefined) out.statusText = r.statusText;
  if (r.reqHeaders !== undefined) out.reqHeaders = headers(r.reqHeaders);
  if (r.resHeaders !== undefined) out.resHeaders = headers(r.resHeaders);
  if (r.reqBody !== undefined) out.reqBody = r.reqBody;
  if (r.resBody !== undefined) out.resBody = r.resBody;
  if (r.error !== undefined) out.error = r.error;
  return out;
};

/**
 * `cleanNet` over a batch of captured requests. Entries the engine declines (URLs outside the subset it parses) or that
 * only the reference can read are cleaned in JavaScript, one by one.
 * @returns {Promise<{nets: Array<object|undefined>, via: 'rust'|'js'|'mixed'}>}
 */
export async function cleanNetsViaEngine(raws, { origin = 'http://localhost', client } = {}) {
  const jsAll = () => ({ nets: raws.map((r) => cleanNet(r, origin)), via: 'js' });
  const wires = raws.map((r) => { try { return toWire(r); } catch { return null; } });
  const idx = wires.flatMap((w, i) => (w ? [i] : []));
  if (!idx.length || typeof origin !== 'string') return jsAll();
  const r = await ask('redact.net', { nets: idx.map((i) => wires[i]), origin }, client);
  if (!r || !Array.isArray(r.nets) || r.nets.length !== idx.length) return jsAll();
  const answered = new Map(idx.map((i, j) => [i, r.nets[j]]));
  let rust = 0;
  const nets = raws.map((raw, i) => {
    const x = answered.get(i);
    if (x === undefined || (x && x.decline)) return cleanNet(raw, origin);
    rust++;
    return x === null ? undefined : assemble(x);
  });
  return { nets, via: rust === raws.length ? 'rust' : rust ? 'mixed' : 'js' };
}

/** `isSecretName` and `isSensitiveKey` for a batch of names. */
export async function keyFlagsViaEngine(names, { client } = {}) {
  const r = await ask('redact.keys', { names }, client);
  return r && Array.isArray(r.secret) && Array.isArray(r.sensitive) ? { secret: r.secret, sensitive: r.sensitive, via: 'rust' } : null;
}
