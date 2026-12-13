// Loads Node's built-in SQLite (node:sqlite, Node >= 22.5) without new dependencies.
// On older Node versions the knowledge engine reports itself unavailable and callers fall back to the JSON index.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let sqlite = null;
let loadError = null;

/** The node:sqlite module, or null when this Node version does not have it. */
export function loadSqlite() {
  if (sqlite || loadError) return sqlite;
  // node:sqlite prints one "ExperimentalWarning: SQLite is an experimental feature" on load. Silence only that one.
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message;
    if (/\bSQLite\b/.test(String(text || ''))) return undefined;
    return original.call(this, warning, ...rest);
  };
  try {
    sqlite = require('node:sqlite');
  } catch (e) {
    loadError = e;
  } finally {
    process.emitWarning = original;
  }
  return sqlite;
}

export const sqliteAvailable = () => !!loadSqlite();

export function unavailableReason() {
  return `The knowledge engine needs Node 22.5 or newer (built-in node:sqlite); this is Node ${process.versions.node}. ` +
    'Everything else keeps working with the JSON index.';
}

/** Opens (or creates) a database with settings suited to one writer and many readers. */
export function openDatabase(path) {
  const m = loadSqlite();
  if (!m) throw new Error(unavailableReason());
  const db = new m.DatabaseSync(path);
  try {
    // WAL: readers (the server) keep seeing the last committed generation while the indexer writes the next one.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;');
  } catch (e) {
    // A file that is not a database: release the handle, or the caller could not move the file aside (Windows locks it).
    try { db.close(); } catch { /* already closed */ }
    throw e;
  }
  return db;
}

/**
 * Runs fn inside one write transaction. Everything fn writes becomes visible at once, or (on any error,
 * or if the process dies before COMMIT) not at all.
 */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    if (out && typeof out.then === 'function') throw new Error('transaction(): use transactionAsync for async work');
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Like transaction(), for a body that awaits (e.g. remote embeddings). The connection must not be shared meanwhile. */
export async function transactionAsync(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = await fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}
