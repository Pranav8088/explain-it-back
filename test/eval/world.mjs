// Builds the small worlds the golden cases run in: a project on disk (a copy of the login fixture with a planted bug, or a
// tiny hand-written project), its code index, and a trace store holding hand-built recordings.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createTraceStore } from '../../src/trace/store.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/login-app/', import.meta.url));
export const T0 = 1_760_000_000_000;

/** A temp copy of the login fixture; `patch` maps a project-relative path to a function that edits its text. */
export function loginProject(patch = {}, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eib-evalw-'));
  cpSync(FIXTURE, root, { recursive: true, filter: (s) => !/traced\.mjs$/.test(s) });
  for (const [p, fn] of Object.entries(patch)) writeFileSync(join(root, p), fn(readFileSync(join(root, p), 'utf8')));
  for (const [p, text] of Object.entries(extra)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), typeof text === 'function' ? text() : text); }
  return project(root);
}

/** A project written from a map of path -> text. */
export function textProject(files) {
  const root = mkdtempSync(join(tmpdir(), 'eib-evalw-'));
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
  return project(root);
}

function project(root) {
  const index = buildIndex(root, { git: false });
  const find = (name) => index.symbols.find((s) => s.name === name);
  /** The static evidence items for the named functions (what retrieval would hand the model). */
  const items = (...names) => names.map(find).filter(Boolean).map((s) => ({ name: s.name, qname: s.name, file: s.file, start: s.line, end: s.end, kind: 'function', body: s.body }));
  return { root, index, find, items };
}

const hex = (prefix, n) => `${prefix}${n.toString(16)}`.padStart(16, '0').slice(-16);
export const TRACE_ID = (n = 1) => n.toString(16).padStart(32, 'a');

/**
 * One recording. Rows: {id, parent, kind, name, fn, file, line, dur, outcome, error, args, ret, attrs}; start times are
 * laid out one after another unless `at` is given. `manifests` say which files were instrumented.
 */
export function recording({ traceId = TRACE_ID(1), rows, manifests = [] }) {
  const store = createTraceStore();
  let t = T0;
  const spans = rows.map((r, i) => {
    const t0 = r.at !== undefined ? T0 + r.at : t;
    t = t0 + 1;
    return { type: 'span', traceId, spanId: hex('0', i + 1), parentId: r.parent ? hex('0', r.parent) : null, kind: r.kind || 'function', source: 'node', name: r.name, fn: r.fn, file: r.file, line: r.line, t0, durMs: r.dur ?? 3, outcome: r.outcome || 'ok', error: r.error, args: r.args, ret: r.ret, attrs: r.attrs, locationSource: r.file ? 'declared' : undefined };
  });
  const res = store.addBatch([...manifests.map((m) => ({ type: 'manifest', source: 'node', ...m })), ...spans]);
  if (res.rejected) throw new Error(`eval world: spans rejected ${JSON.stringify(res.reasons)}`);
  return { store, traceId };
}
