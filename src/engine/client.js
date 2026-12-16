// Client for the Rust engine: one long-running child process, NDJSON requests and responses (protocol v1,
// see engine/crates/protocol). Responsibilities: handshake and version compatibility, request ids, timeouts,
// cancellation, progress events, crash detection with bounded automatic restarts, graceful shutdown.
// It never lets an engine problem escape as anything but an EngineError the caller can fall back from.
import { spawn } from 'node:child_process';
import { withoutProviderSecrets } from '../safe-env.js';
import { EventEmitter } from 'node:events';

export const PROTOCOL_VERSION = 1;
/** The oldest engine this client can work with. */
export const MIN_ENGINE_VERSION = '0.1.0';

/** kind: unavailable | incompatible | crashed | timeout | cancelled | remote | protocol */
export class EngineError extends Error {
  constructor(message, { kind, code, retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'EngineError';
    this.kind = kind;
    this.code = code || kind;
    this.retryable = retryable;
  }
}

const semver = (v) => String(v).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
export function versionAtLeast(have, want) {
  const a = semver(have);
  const b = semver(want);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}

export class EngineClient extends EventEmitter {
  #opts;
  #child = null;
  #state = 'stopped'; // stopped | starting | ready | failed
  #starting = null;
  #pending = new Map(); // id -> {resolve, reject, timer, onProgress, method}
  #seq = 0;
  #buf = '';
  #stderr = '';
  #restarts = []; // timestamps of automatic restarts
  #info = null; // hello result
  #failure = null;

  /**
   * @param {object} o
   * @param {string} o.binary                      path to explain-engine
   * @param {string[]} [o.args]                    arguments for it (tests use this to run a stand-in script)
   * @param {NodeJS.ProcessEnv} [o.env]            extra environment for the child
   * @param {number} [o.requestTimeoutMs=30000]    default per-request timeout
   * @param {number} [o.startTimeoutMs=5000]       how long the handshake may take
   * @param {number} [o.maxRestarts=3]             automatic restarts allowed per `restartWindowMs`
   * @param {number} [o.restartWindowMs=60000]
   */
  constructor(o) {
    super();
    if (!o?.binary) throw new TypeError('EngineClient needs {binary}');
    this.#opts = { requestTimeoutMs: 30_000, startTimeoutMs: 5_000, maxRestarts: 3, restartWindowMs: 60_000, ...o };
  }

  get state() { return this.#state; }
  get info() { return this.#info; }
  get failure() { return this.#failure; }
  get stderrTail() { return this.#stderr; }

  /** Starts the engine if needed and completes the handshake. Concurrent callers share one start. */
  start() {
    if (this.#state === 'ready') return Promise.resolve(this.#info);
    if (this.#starting) return this.#starting;
    if (this.#state === 'failed') return Promise.reject(this.#failure);
    this.#starting = this.#spawnAndHandshake().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #spawnAndHandshake() {
    this.#state = 'starting';
    const now = Date.now();
    this.#restarts = this.#restarts.filter((t) => now - t < this.#opts.restartWindowMs);
    if (this.#restarts.length > this.#opts.maxRestarts) {
      return this.#fail(new EngineError(`the engine crashed ${this.#restarts.length} times in ${this.#opts.restartWindowMs / 1000} s; not restarting it again`, { kind: 'unavailable', code: 'restart_limit' }));
    }
    this.#restarts.push(now);
    let child;
    try {
      child = spawn(this.#opts.binary, this.#opts.args || [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...withoutProviderSecrets(process.env), ...this.#opts.env } });
    } catch (e) {
      return this.#fail(new EngineError(`could not start the engine: ${e.message}`, { kind: 'unavailable', cause: e }));
    }
    this.#child = child;
    // An idle engine must never keep the host process alive (a CLI command or a test that used it would never exit).
    // A request in flight still does, through its own timeout timer; the engine ends by itself when its stdin closes.
    child.unref();
    child.stdin?.unref?.(); child.stdout?.unref?.(); child.stderr?.unref?.();
    this.#buf = '';
    this.#stderr = '';
    const spawned = new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => this.#onData(d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { this.#stderr = (this.#stderr + d).slice(-4096); });
    child.stdin.on('error', () => { /* the exit handler reports it */ });
    child.on('error', (e) => this.#onGone(child, e));
    child.on('exit', (code, signal) => this.#onGone(child, null, code, signal));
    try {
      await spawned;
    } catch (e) {
      return this.#fail(new EngineError(`could not start the engine (${e.code || e.message})`, { kind: 'unavailable', cause: e }));
    }
    let info;
    try {
      info = await this.#call('hello', { client: { name: 'explain-it-back' }, protocols: [PROTOCOL_VERSION] }, { timeoutMs: this.#opts.startTimeoutMs });
    } catch (e) {
      this.#killChild(child);
      return this.#fail(e instanceof EngineError && e.kind === 'remote' && e.code === 'unsupported_version'
        ? new EngineError(e.message, { kind: 'incompatible', code: 'unsupported_version' })
        : new EngineError(`the engine did not complete its handshake: ${e.message}`, { kind: 'unavailable', cause: e }));
    }
    if (info?.protocol !== PROTOCOL_VERSION) {
      this.#killChild(child);
      return this.#fail(new EngineError(`the engine speaks protocol ${info?.protocol}, this client needs ${PROTOCOL_VERSION}`, { kind: 'incompatible', code: 'protocol_mismatch' }));
    }
    if (!versionAtLeast(info.engine?.version, MIN_ENGINE_VERSION)) {
      this.#killChild(child);
      return this.#fail(new EngineError(`engine ${info.engine?.version} is older than the minimum ${MIN_ENGINE_VERSION}`, { kind: 'incompatible', code: 'engine_too_old' }));
    }
    this.#info = info;
    this.#state = 'ready';
    this.emit('ready', info);
    return info;
  }

  #fail(err) {
    this.#state = 'failed';
    this.#failure = err;
    this.emit('failed', err);
    throw err;
  }

  #killChild(child) {
    try { child.kill(); } catch { /* already gone */ }
  }

  #onData(chunk) {
    this.#buf += chunk;
    let nl;
    while ((nl = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, nl).trim();
      this.#buf = this.#buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch {
        // stdout carries protocol lines only; anything else is a bug in the engine, never a reason to crash here.
        this.emit('protocol-error', `non-JSON line from the engine: ${line.slice(0, 200)}`);
        continue;
      }
      this.#onMessage(msg);
    }
    if (this.#buf.length > 64 * 1024 * 1024) { // a runaway line with no newline
      this.#buf = '';
      this.emit('protocol-error', 'discarded an oversized engine output line');
    }
  }

  #onMessage(msg) {
    const p = msg && this.#pending.get(msg.id);
    if (!p) return; // a response to something already timed out or cancelled
    if (msg.event) { try { p.onProgress?.(msg.data); } catch { /* a progress handler must not break the engine link */ } return; }
    this.#pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else {
      const e = msg.error || {};
      p.reject(new EngineError(e.message || 'the engine reported an error', { kind: e.code === 'cancelled' ? 'cancelled' : 'remote', code: e.code, retryable: !!e.retryable }));
    }
  }

  #onGone(child, err, code, signal) {
    if (this.#child !== child) return; // an old process that was already replaced
    this.#child = null;
    const wasReady = this.#state === 'ready';
    if (this.#state !== 'failed') this.#state = 'stopped';
    const why = err ? err.message : `exit code ${code}${signal ? `, signal ${signal}` : ''}`;
    const detail = this.#stderr.trim() ? ` Last stderr: ${this.#stderr.trim().split('\n').slice(-3).join(' | ')}` : '';
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(new EngineError(`the engine stopped while "${p.method}" was running (${why}).${detail}`, { kind: 'crashed', retryable: true }));
      this.#pending.delete(id);
    }
    if (wasReady) this.emit('exit', { code, signal });
  }

  #call(method, params, { timeoutMs = this.#opts.requestTimeoutMs, signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.#child;
      if (!child || !child.stdin.writable) return reject(new EngineError('the engine is not running', { kind: 'unavailable' }));
      if (signal?.aborted) return reject(new EngineError('cancelled', { kind: 'cancelled' }));
      const id = ++this.#seq;
      const cleanup = () => { clearTimeout(entry.timer); signal?.removeEventListener('abort', onAbort); };
      const entry = {
        method, onProgress,
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
        timer: setTimeout(() => {
          this.#pending.delete(id);
          this.#sendCancel(id);
          entry.reject(new EngineError(`"${method}" did not finish within ${Math.round(timeoutMs / 1000)} s and was cancelled`, { kind: 'timeout', retryable: true }));
        }, timeoutMs),
      };
      const onAbort = () => {
        if (!this.#pending.delete(id)) return;
        this.#sendCancel(id);
        entry.reject(new EngineError('cancelled', { kind: 'cancelled' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, entry);
      try {
        child.stdin.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id, method, params: params ?? {} })}\n`);
      } catch (e) {
        this.#pending.delete(id);
        entry.reject(new EngineError(`could not send to the engine: ${e.message}`, { kind: 'crashed', retryable: true, cause: e }));
      }
    });
  }

  #sendCancel(target) {
    try {
      if (this.#child?.stdin.writable) this.#child.stdin.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id: `c${++this.#seq}`, method: 'cancel', params: { target } })}\n`);
    } catch { /* the engine is gone: nothing left to cancel */ }
  }

  /**
   * Sends a request, starting (or restarting) the engine first. A crash mid-request is reported, not retried:
   * the caller decides, because re-running a request is only safe for the caller to judge.
   * @param {string} method
   * @param {object} [params]
   * @param {{timeoutMs?: number, signal?: AbortSignal, onProgress?: (data: object) => void}} [o]
   */
  async request(method, params, o) {
    await this.start();
    return this.#call(method, params, o);
  }

  health(o) { return this.request('health', {}, { timeoutMs: 3000, ...o }); }

  /** Asks the engine to finish in-flight work and exit; kills it if it does not. Safe to call any time. */
  async stop({ graceMs = 2000 } = {}) {
    const child = this.#child;
    if (!child) { this.#state = 'stopped'; return; }
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id: 'bye', method: 'shutdown', params: { graceMs } })}\n`); child.stdin.end(); } catch { /* already closing */ }
    const timer = setTimeout(() => this.#killChild(child), graceMs + 1500);
    await exited;
    clearTimeout(timer);
    this.#state = 'stopped';
  }
}
