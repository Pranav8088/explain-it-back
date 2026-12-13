// Picks the trace store: durable SQLite next to the index when it can, otherwise the bounded in-memory one.
import { dirname, join, resolve } from 'node:path';
import { sqliteAvailable } from '../knowledge/sqlite.js';
import { createTraceStore } from './store.js';
import { createSqliteTraceStore } from './sqlite-store.js';

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };

/**
 * @param {object} o
 * @param {string|false|null} [o.path]   traces.db location; false/null = memory only
 * @param {() => Record<string,string>|undefined} [o.hashes]
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {(msg: string, err?: Error) => void} [o.warn]
 */
export function openTraceStore({ path, hashes, env = process.env, warn = () => {} } = {}) {
  const limits = { maxAgeDays: num(env.EXPLAIN_TRACE_RETENTION_DAYS), maxSpans: num(env.EXPLAIN_TRACE_MAX_SPANS), maxTraces: num(env.EXPLAIN_TRACE_MAX_TRACES) };
  for (const k of Object.keys(limits)) if (limits[k] === undefined) delete limits[k];
  if (path && sqliteAvailable()) {
    try {
      const store = createSqliteTraceStore({ path, hashes, ...limits });
      if (store.recovered) warn(`explain-it-back: the trace database was ${store.recovered.reason} and has been moved to ${store.recovered.movedTo}; a fresh one was created.`);
      return store;
    } catch (e) { warn('explain-it-back: the trace database could not be opened; recording to memory only (traces will not survive a restart)', e); }
  }
  return createTraceStore({ hashes, ...(limits.maxSpans ? { maxSpans: limits.maxSpans } : {}) });
}

export const defaultTracePath = (indexPath) => (indexPath ? join(dirname(resolve(indexPath)), 'traces.db') : null);
