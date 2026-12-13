// The engine as the rest of the product sees it: one shared client, honest status, and a fallback path.
// Rule: the JavaScript implementation stays the reference. When the Rust engine is missing, disabled, incompatible
// or crashes, callers get the JavaScript result and are told which path produced it (`via`) and why.
import { resolveEngineBinary } from './binary.js';
import { EngineClient, EngineError, MIN_ENGINE_VERSION, PROTOCOL_VERSION, versionAtLeast } from './client.js';

export { EngineClient, EngineError, MIN_ENGINE_VERSION, PROTOCOL_VERSION, resolveEngineBinary, versionAtLeast };

let shared = null;
let sharedKey = '';

/** The shared client, or null (with the reason in engineStatus()) when no binary can be found. */
export function getEngineClient({ env = process.env, resolve = resolveEngineBinary } = {}) {
  const found = resolve({ env });
  const key = found.path || `none:${found.reason}`;
  if (shared && sharedKey === key) return shared;
  if (shared) shared.stop().catch(() => {});
  shared = null;
  sharedKey = key;
  if (!found.path) return null;
  shared = new EngineClient({ binary: found.path, env: { EXPLAIN_ENGINE_SOURCE: found.source } });
  shared.binarySource = found.source;
  shared.binaryPath = found.path;
  return shared;
}

/** What is known right now. Does not start the engine. */
export function engineStatus({ env = process.env, resolve = resolveEngineBinary } = {}) {
  const found = resolve({ env });
  if (!found.path) return { available: false, state: 'unavailable', reason: found.reason };
  const c = shared && sharedKey === found.path ? shared : null;
  if (c?.state === 'failed') return { available: false, state: 'failed', reason: c.failure.message, source: found.source };
  return {
    available: true,
    state: c?.state || 'stopped',
    source: found.source,
    ...(c?.info ? { version: c.info.engine.version, protocol: c.info.protocol, pid: c.info.pid } : {}),
  };
}

/**
 * Runs `method` on the engine, or `fallback()` in JavaScript when the engine cannot be used.
 * Cancellation and remote (engine-reported) errors are NOT fallback cases: the engine worked and said no.
 * @returns {Promise<{value: any, via: 'rust'|'js', fallbackReason?: string}>}
 */
export async function runWithFallback({ method, params, fallback, client = getEngineClient(), ...opts }) {
  if (!client) return { value: await fallback(), via: 'js', fallbackReason: engineStatus().reason || 'no engine client was given' };
  try {
    return { value: await client.request(method, params, opts), via: 'rust' };
  } catch (e) {
    if (e instanceof EngineError && ['unavailable', 'incompatible', 'crashed', 'timeout'].includes(e.kind)) {
      return { value: await fallback(), via: 'js', fallbackReason: e.message };
    }
    throw e;
  }
}

export async function stopEngine() {
  if (shared) { const c = shared; shared = null; sharedKey = ''; await c.stop(); }
}
