// The knowledge build through the Rust engine: fact extraction (`kg.extract`) and reference resolution (`kg.resolve`).
// The JavaScript implementations (facts.js, resolve.js) stay the reference and the fallback: when the engine is missing,
// older than these methods, switched off (EXPLAIN_KG_ENGINE=0) or fails, the build runs the JavaScript path unchanged.
// test/unit/knowledge-parity.test.mjs proves both give the same graph.
//
// Why Node still touches the facts: redaction. Secrets are removed from the text before anything is stored, and that
// implementation lives in one place (src/redact.js). The engine reads the raw file and answers with line numbers, not
// copies of the source; `finishFacts` takes the signature, the entity hashes and the chunk text from the REDACTED file.
import { getEngineClient } from '../engine/index.js';
import { redact } from '../indexer/extract.js';
import { sha } from './util.js';

/** Extensions `kg.extract` reads (JavaScript, TypeScript, TSX, C#). Everything else goes through facts.js. */
export const RUST_FACT_FILES = /\.(m?js|cjs|jsx|mts|cts|ts|tsx|cs)$/i;

/** The engine client when it can do the knowledge build, else null (and why). */
export async function knowledgeEngine({ client, env = process.env } = {}) {
  if (/^(0|off|false|no)$/i.test(env.EXPLAIN_KG_ENGINE || '')) return { client: null, reason: 'disabled (EXPLAIN_KG_ENGINE)' };
  const c = client === undefined ? getEngineClient() : client;
  if (!c) return { client: null, reason: 'no engine binary' };
  try {
    const info = await c.start();
    const caps = info?.capabilities || [];
    if (!caps.includes('kg.extract') || !caps.includes('kg.resolve')) return { client: null, reason: 'engine is older than kg.extract / kg.resolve' };
    return { client: c, reason: null };
  } catch (e) {
    return { client: null, reason: e?.message || String(e) };
  }
}

/**
 * Raw facts for `paths` (the ones the engine reads). Returns a Map path -> raw facts; a path missing from it is extracted in JavaScript.
 * Never throws for engine problems: returns {facts: empty, reason}.
 */
export async function extractViaEngine({ client, root, paths, maxBytes, signal, log = () => {} }) {
  const facts = new Map();
  const want = paths.filter((p) => RUST_FACT_FILES.test(p));
  if (!client || !want.length) return { facts, reason: want.length ? 'no engine' : null, ms: 0 };
  const t0 = Date.now();
  try {
    await client.request('kg.extract', { root, paths: want, ...(maxBytes ? { maxBytes } : {}) }, {
      signal, timeoutMs: 10 * 60_000,
      onProgress: (d) => { if (d?.kind === 'facts') for (const f of d.files) facts.set(f.file.path, f); },
    });
    return { facts, reason: null, ms: Date.now() - t0 };
  } catch (e) {
    if (e?.name === 'AbortError' || e?.kind === 'cancelled') throw e;
    log(`engine fact extraction failed (${e?.message || e}); extracting in JavaScript`);
    return { facts: new Map(), reason: e?.message || String(e), ms: Date.now() - t0 };
  }
}

/** Fills in everything that comes from the redacted text. Returns the facts in the shape CodeStore.insertFacts takes. */
export function finishFacts(rf, raw) {
  const text = redact(raw);
  const lines = text.split(/\r?\n/);
  const slice = (a, b) => lines.slice(a - 1, b).join('\n');
  for (const e of rf.entities) {
    e.signature = e.sig_line ? (lines[e.sig_line - 1] || '').trim().slice(0, 200) : '';
    e.content_hash = e.hash_lines ? sha(slice(e.hash_lines[0], e.hash_lines[1])) : sha(text);
    delete e.sig_line;
    delete e.hash_lines;
    if (e.doc) e.doc = redact(e.doc).slice(0, 500);
    if (e.kind === 'ui_event') {
      const label = redact(String(e.data.label));
      e.data.label = label;
      e.data.selectors = e.data.selectors.map((s) => redact(String(s)));
      e.name = `${e.data.event} ${label}`;
      e.qname = `${e.data.event}:${label}`;
    }
  }
  for (const u of rf.ui) u.text = redact(u.text);
  for (const c of rf.chunks) {
    const [a, b] = c.lines;
    c.text = c.members != null ? `${slice(a, b)}\n  members: ${c.members}` : slice(a, b);
    c.content_hash = sha(c.text);
    delete c.lines;
    delete c.members;
  }
  return rf;
}

// ---------- resolution ----------
/** The catalog the resolver reads, as compact arrays (see eib_knowledge::resolve::Catalog::from_json). */
export function catalogDump(code, { symbols = true } = {}) {
  const q = (sql) => code.q(sql).all();
  const kinds = symbols ? "kind NOT IN ('directory', 'repository', 'dependency', 'db_table')" : "kind IN ('file', 'test', 'documentation', 'config', 'markup')";
  return {
    files: q('SELECT path, kind FROM files').map((r) => [r.path, r.kind]),
    entities: q(`SELECT id, kind, file, parent_id, name, qname FROM entities WHERE ${kinds}`).map((r) => [r.id, r.kind, r.file, r.parent_id, r.name, r.qname]),
    bindings: q('SELECT file, local, spec, imported FROM bindings').map((r) => [r.file, r.local, r.spec, r.imported]),
    imported: q("SELECT src, dst FROM edges WHERE type = 'IMPORTS' AND status = 'resolved' AND src LIKE 'file:%'").map((r) => [r.src.slice(5), r.dst.slice(5)]),
    routes: code.entitiesByKind('route').map((r) => [r.id, r.file, r.data.method, r.data.path]),
    tables: q("SELECT id, name, file FROM entities WHERE kind = 'db_table'").map((r) => [r.id, r.name, r.file]),
    deps: q("SELECT id, name, file FROM entities WHERE kind = 'dependency'").map((r) => [r.id, r.name, r.file]),
  };
}

/**
 * A resolver with the same `resolve(ref)` as createResolver(), answered by the engine for `rows` in one round trip.
 * @returns {Promise<{resolve: (ref) => object, typeResolved: number}>}
 */
export async function engineResolver({ client, code, rows, root = null, csharpPaths = [], signal }) {
  const refs = rows.map((r) => ({ id: r.id, src: r.src, dst: r.dst, type: r.type, direction: r.direction, target_name: r.target_name, data: r.data || {}, provenance: r.provenance, origin_file: r.origin_file }));
  const csharp = csharpPaths.length && root ? { csharp: { root, paths: csharpPaths } } : {};
  const r = await client.request('kg.resolve', { ...catalogDump(code, { symbols: rows.some((x) => x.type !== 'IMPORTS') }), refs, ...csharp }, { signal, timeoutMs: 10 * 60_000 });
  const byId = new Map(r.results.map((x) => [x.id, x]));
  return {
    resolve: (ref) => byId.get(ref.id),
    typeResolved: r.stats?.csharp?.edges || 0,
    ms: r.stats?.ms || 0,
  };
}
