// Turns tracing on in THIS process: recorder, HTTP instrumentation, source instrumentation for CJS and ESM.
// `node --import mikiwame/trace app.js` does this from the environment (see register.js).
import http from 'node:http';
import https from 'node:https';
import Module from 'node:module';
import { MessageChannel } from 'node:worker_threads';
import { relativeIfTraceable } from './loader.js';
import { instrument } from './instrument.js';
import { captureProcessErrors, createLogpoints, instrumentClients, instrumentServers, nodeContext } from './node.js';
import { createRecorder } from './recorder.js';
import { httpSink } from './sink.js';
import { acceptControl } from '../investigate/runtime-ai.js';

/**
 * @param {object} o
 * @param {string} [o.root]            project root; only files inside it are instrumented
 * @param {'off'|'basic'|'detailed'|'values'} [o.level]
 * @param {number} [o.sampleRate]
 * @param {string} [o.sinkUrl]         the explain server's ingest URL
 * @param {string} [o.token]           developer token for the ingest route
 * @param {(batch: object[]) => any} [o.sink]  replaces the HTTP sink (tests)
 * @param {string[]} [o.exclude]       project-relative folders to leave alone
 * @param {string[]} [o.propagateHosts] hosts (besides this machine) that may receive the trace id
 * @param {boolean} [o.sourceHooks=true] instrument project source as it loads (false: HTTP-level spans only)
 * @param {boolean} [o.adaptive=true]  let the explain server ask for closer OBSERVATION of suspect functions (a capture level up to `detailed`,
 *                                     at most 5 logpoints that read variable shapes and never pause). Never changes behaviour. false: off.
 */
export function installTracing({ ignorePaths, root = process.cwd(), level = 'basic', sampleRate = 1, sinkUrl, token, sink, exclude = [], propagateHosts = [], bufferSize, flushIntervalMs, sourceHooks = true, adaptive = true } = {}) {
  if (globalThis.__eib) throw new Error('mikiwame tracing is already installed in this process');
  const context = nodeContext();
  let applyHint = () => {};
  const recorder = createRecorder({ source: 'node', context, level, sampleRate, pid: process.pid, bufferSize, flushIntervalMs, sink: sink || (sinkUrl ? httpSink(sinkUrl, { token, ...(adaptive ? { onControl: (h) => applyHint(h) } : {}) }) : undefined) });
  const undo = [];
  globalThis.__eib = recorder;
  undo.push(() => { delete globalThis.__eib; });
  undo.push(instrumentServers({ recorder, context, http, https, ...(ignorePaths ? { ignorePaths } : {}) }));
  undo.push(instrumentClients({ recorder, propagateHosts, http, https }));
  undo.push(captureProcessErrors({ recorder }));

  if (sourceHooks) {
    // CommonJS: rewrite the source just before Node compiles it.
    const origCompile = Module.prototype._compile;
    Module.prototype._compile = function compile(content, filename) {
      const rel = typeof filename === 'string' ? relativeIfTraceable(root, filename, exclude) : null;
      if (rel) {
        const out = instrument(content, rel);
        recorder.manifest({ file: rel, functions: out.functions, skipped: out.skipped, whole: out.whole });
        content = out.code;
      }
      return origCompile.call(this, content, filename);
    };
    undo.push(() => { if (Module.prototype._compile === compile) Module.prototype._compile = origCompile; });
    // ESM: hooks run on a separate thread and report their manifests over a port.
    const { port1, port2 } = new MessageChannel();
    port1.on('message', (m) => recorder.manifest(m));
    port1.unref();
    Module.register(new URL('./loader.js', import.meta.url), { data: { port: port2, root, exclude }, transferList: [port2] });
    undo.push(() => port1.close());
  }
  const onBeforeExit = () => { recorder.flush().catch(() => {}); };
  process.on('beforeExit', onBeforeExit);
  undo.push(() => process.off('beforeExit', onBeforeExit));
  const logpoints = createLogpoints({ recorder });
  // The server's hint, re-checked here (this process never trusts it), applied quietly: nothing is printed or shown.
  const tried = new Set();
  applyHint = (hint) => {
    const ok = acceptControl(hint, { activeLogpoints: logpoints.list().length });
    if (!ok) return;
    if (ok.level && LEVEL_ORDER.indexOf(ok.level) > LEVEL_ORDER.indexOf(recorder.level) && recorder.level !== 'off') recorder.setLevel(ok.level); // only ever raised
    for (const lp of ok.logpoints) {
      const k = `${lp.file}:${lp.line}`;
      if (tried.has(k)) continue;
      tried.add(k);
      logpoints.set(lp).catch(() => { /* the file may not be loaded yet or the line may not hold code: observation is best effort */ });
    }
  };
  return {
    recorder, logpoints, context,
    async uninstall() { await logpoints.close(); await recorder.close(); for (const f of undo.reverse()) f(); },
  };
}

const LEVEL_ORDER = ['off', 'basic', 'detailed', 'values'];
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** The same, configured from environment variables (what `mikiwame trace` sets for the process it starts). */
export function installFromEnv(env = process.env) {
  if (env.EXPLAIN_TRACE_LEVEL === 'off') return null;
  return installTracing({
    root: env.EXPLAIN_TRACE_ROOT || process.cwd(),
    level: env.EXPLAIN_TRACE_LEVEL || 'basic',
    sampleRate: num(env.EXPLAIN_TRACE_SAMPLE, 1),
    sinkUrl: env.EXPLAIN_TRACE_SINK || undefined,
    token: env.EXPLAIN_TRACE_TOKEN || undefined,
    exclude: list(env.EXPLAIN_TRACE_EXCLUDE),
    propagateHosts: list(env.EXPLAIN_TRACE_PROPAGATE),
    ...(env.EXPLAIN_TRACE_IGNORE !== undefined ? { ignorePaths: list(env.EXPLAIN_TRACE_IGNORE) } : {}),
    bufferSize: num(env.EXPLAIN_TRACE_BUFFER, undefined),
    adaptive: env.EXPLAIN_TRACE_ADAPTIVE !== 'off',
  });
}
