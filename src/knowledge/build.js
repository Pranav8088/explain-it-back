// Incremental, atomic knowledge build.
//   1. scan: list files; unchanged size+mtime is skipped without reading; otherwise content hash decides
//   2. diff: added / changed / deleted, and renames (a deleted and an added path with the same content)
//   3. apply (ONE transaction): drop what changed files produced, insert their new facts
//   4. re-resolve only references a change can affect (names defined/removed, file set, routes, tables, deps)
//   5. Graphify facts for changed files; description chunks for entities whose relationships changed
//   6. embed only chunks whose content was never embedded before (content-addressed cache)
//   7. publish: current_generation moves at COMMIT. Any error or crash before that leaves the previous
//      generation fully intact (SQLite rolls the transaction back); the abandoned generation is marked failed.
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join, resolve as resolvePath } from 'node:path';
import { gitHead, gitHistory, listFiles, LOCKFILES, MAX_FILE_BYTES, SECRET_FILES, skipPath } from '../indexer/build.js';
import { findGraph } from '../indexer/graphify.js';
import { classify, extractFacts } from './facts.js';
import { importGraphify } from './graphify.js';
import { createResolver } from './resolve.js';
import { csharpPaths, csharpTypeHints } from '../engine/csharp.js';
import { engineResolver, extractViaEngine, finishFacts, knowledgeEngine } from './engine-facts.js';
import { transactionAsync } from './sqlite.js';
import { quantize } from './embed.js';
import { sha } from './util.js';

const MAX_SKIPPED_ROWS = 5000;
const DESCRIBED = new Set(['function', 'method', 'component', 'class', 'route', 'ui_event']);

function skipReason(path) {
  if (SECRET_FILES.test(path)) return 'secret file (never indexed)';
  if (LOCKFILES.test(path)) return 'lockfile';
  if (/\.min\.(js|css)$|\.map$/.test(path)) return 'minified or source map';
  if (/\.d\.ts$/.test(path)) return 'type declaration file';
  return 'dependency or build output folder';
}

export function repoIdFor(root) {
  let remote = '';
  try { remote = execFileSync('git', ['-C', root, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a git repo */ }
  return sha(remote.replace(/\.git$/, '').replace(/^https?:\/\/[^@]*@/, 'https://') || resolvePath(root).toLowerCase());
}

/** Scans the repository and works out what changed since the published generation. */
export function scan(code, root, { maxFiles = 200_000, full = false } = {}) {
  const known = code.fileRows();
  const skipped = [];
  const current = new Map(); // path -> {size, mtime, hash?, status}
  const extCount = {};
  let listed = 0;
  for (const path of listFiles(root)) {
    listed++;
    if (skipPath(path)) { if (!/(^|\/)(node_modules|\.git)\//.test(path)) skipped.push({ path, reason: skipReason(path) }); continue; }
    const cls = classify(path);
    if (!cls) { const ext = (path.match(/\.[^./]+$/)?.[0] || '(none)').toLowerCase(); extCount[ext] = (extCount[ext] || 0) + 1; if (skipped.length < MAX_SKIPPED_ROWS) skipped.push({ path, reason: `unsupported file type (${ext})` }); continue; }
    if (current.size >= maxFiles) { skipped.push({ path, reason: `over the --max-files limit (${maxFiles})` }); continue; }
    let st;
    try { st = statSync(join(root, path)); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.size > MAX_FILE_BYTES) { skipped.push({ path, reason: `too large (${Math.round(st.size / 1000)} kB > ${MAX_FILE_BYTES / 1000} kB)`, size: st.size }); continue; }
    const prev = known.get(path);
    if (!full && prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) { current.set(path, { size: st.size, mtime: st.mtimeMs, hash: prev.hash, status: 'unchanged' }); continue; }
    let raw;
    try { raw = readFileSync(join(root, path), 'utf8'); } catch { continue; }
    if (raw.slice(0, 8000).includes('\0')) { skipped.push({ path, reason: 'binary', size: st.size }); continue; }
    const lines = raw.split(/\r?\n/);
    if (lines.length > 3 && raw.length / lines.length > 300) { skipped.push({ path, reason: 'minified or generated (very long lines)', size: st.size }); continue; }
    const hash = sha(raw);
    const status = !prev ? 'added' : full || prev.hash !== hash ? 'changed' : 'unchanged';
    current.set(path, { size: st.size, mtime: st.mtimeMs, hash, status, touch: status === 'unchanged' });
  }
  const deleted = [...known.keys()].filter((p) => !current.has(p));
  const added = [...current].filter(([, v]) => v.status === 'added').map(([p]) => p);
  const changed = [...current].filter(([, v]) => v.status === 'changed').map(([p]) => p);
  // A deleted path and an added path with identical content: a rename (or move).
  const deletedByHash = new Map(deleted.map((p) => [known.get(p).hash, p]));
  const renamed = added.filter((p) => deletedByHash.has(current.get(p).hash)).map((p) => ({ from: deletedByHash.get(current.get(p).hash), to: p }));
  return { current, deleted, added, changed, renamed, skipped, unsupportedByExt: extCount, listed };
}

function describe(code, e) {
  const name = (id) => code.entity(id)?.qname || id;
  const out = code.edgesFrom(e.id).filter((x) => x.status === 'resolved' && x.type !== 'CONTAINS');
  const inc = code.edgesTo(e.id).filter((x) => x.status === 'resolved' && x.type !== 'CONTAINS');
  if (!out.length && !inc.length) return null;
  const list = (edges, type, end) => [...new Set(edges.filter((x) => x.type === type).map((x) => (end === 'dst' ? (x.dst.startsWith('table:') || x.dst.startsWith('env:') || x.dst.startsWith('ext:') ? x.dst.split(':').slice(1).join(':') : name(x.dst)) : name(x.src))))].slice(0, 12).join(', ');
  const parts = [`${e.kind} ${e.qname} (${e.file}:${e.start_line}).`];
  if (e.doc) parts.push(e.doc.slice(0, 300));
  const add = (label, text) => { if (text) parts.push(`${label}: ${text}.`); };
  add('Triggered by', list(inc, 'TRIGGERS', 'src'));
  add('Handles route', list(inc, 'ROUTES_TO', 'src'));
  add('Routes to', list(out, 'ROUTES_TO', 'dst'));
  add('Middleware', list(inc, 'HANDLES', 'src'));
  add('Calls', list(out, 'CALLS', 'dst'));
  add('Called by', list(inc, 'CALLS', 'src'));
  add('Sends HTTP requests to', list(out, 'REQUESTS', 'dst'));
  add('Requested by', list(inc, 'REQUESTS', 'src'));
  add('Reads tables', list(out, 'QUERIES', 'dst'));
  add('Writes tables', list(out, 'MODIFIES', 'dst'));
  add('Renders', list(out, 'RENDERS', 'dst'));
  add('Tested by', list(inc, 'TESTS', 'src'));
  add('Extends', list(out, 'EXTENDS', 'dst'));
  add('Implements', list(out, 'IMPLEMENTS', 'dst'));
  add('Uses configuration', list(out.filter((x) => x.dst?.startsWith('env:')), 'USES', 'dst'));
  return parts.join(' ');
}

/**
 * @param {object} o
 * @param {import('./store.js').CodeStore} o.code
 * @param {string} o.root
 * @param {object} o.embedder   {id, embed(texts)}; null = no vectors
 * @param {boolean} [o.full]    treat every file as changed
 * @param {string|null|false} [o.graph]  Graphify graph.json: path, null = auto-detect, false = never
 * @param {object} [o.hooks]   test hooks: afterFile(i), beforeCommit()
 * @param {object|null} [o.engine]  Rust engine client for fact extraction and resolution; undefined = the shared one when it can, null = JavaScript only
 */
export async function buildKnowledge({ code, root, embedder = null, full = false, maxFiles = 200_000, graph = null, git = true, log = () => {}, hooks = {}, engine }) {
  const t0 = Date.now();
  root = resolvePath(root);
  const abandoned = code.abandonUnfinished();
  if (abandoned) log(`Previous build was interrupted before publishing (${abandoned}); the last published knowledge was kept.`);
  if (code.rebuiltSchema) full = true;
  const s = scan(code, root, { maxFiles, full });
  const mode = full ? 'full' : 'incremental';
  const gen = code.startGeneration(mode, git ? gitHead(root) : null);
  const work = [...s.added, ...s.changed];
  const stats = { generation: gen, mode, files: { listed: s.listed, indexed: s.current.size, added: s.added.length, changed: s.changed.length, deleted: s.deleted.length, renamed: s.renamed.length, unchanged: s.current.size - work.length, skipped: s.skipped.length }, renamed: s.renamed.slice(0, 50), unsupportedByExt: s.unsupportedByExt, reresolved: 0, embeddings: { computed: 0, cached: 0, failed: 0, model: embedder?.id || null }, graphify: null };
  const nothingToDo = !work.length && !s.deleted.length && !full && code.currentGeneration() > 0;

  try {
    await transactionAsync(code.db, async () => {
      // Unchanged content with a new mtime: just remember the new mtime.
      for (const [p, v] of s.current) if (v.touch) code.touchFile(p, v.mtime);
      if (nothingToDo && !graph) {
        code.publish(gen, { ...code.counts(), ...stats, ms: Date.now() - t0, noChanges: true });
        return;
      }
      // Rust engine: syntax-tree facts for JS/TS/TSX/C# files (the JavaScript extractor stays the reference and the fallback).
      const kg = await knowledgeEngine({ client: engine });
      const rust = await extractViaEngine({ client: kg.client, root, paths: work, maxBytes: MAX_FILE_BYTES, log });
      stats.via = { extract: !kg.client ? 'js' : rust.facts.size ? (rust.facts.size === work.length ? 'rust' : 'mixed') : 'js', resolve: 'js', ...(kg.reason || rust.reason ? { fallbackReason: kg.reason || rust.reason } : {}) };
      const removedIds = new Set();
      const names = new Set();
      const routeSig = (rows) => rows.filter((r) => r.kind === 'route').map((r) => r.id).sort().join('|');
      let routesChanged = false;
      let tablesChanged = false;
      let depsChanged = false;
      const changedFiles = new Set(work);

      for (const path of s.deleted) {
        for (const r of code.entityNamesOfFile(path)) { removedIds.add(r.id); names.add(r.name); if (r.kind === 'route') routesChanged = true; if (r.kind === 'db_table') tablesChanged = true; if (r.kind === 'dependency') depsChanged = true; }
        code.removeFile(path);
        changedFiles.add(path);
      }
      let i = 0;
      for (const path of work) {
        const before = code.entityNamesOfFile(path);
        code.removeFileFacts(path);
        let raw;
        try { raw = readFileSync(join(root, path), 'utf8'); } catch { code.removeFile(path); continue; }
        const facts = rust.facts.has(path) ? finishFacts(rust.facts.get(path), raw) : extractFacts(path, raw);
        if (!facts) { code.removeFile(path); continue; }
        code.insertFacts(facts, gen);
        const v = s.current.get(path);
        code.upsertFile({ path, hash: sha(raw), size: v.size, mtime_ms: v.mtime, lang: facts.file.lang, lines: facts.file.lines, kind: facts.file.kind }, gen);
        const afterIds = new Set(facts.entities.map((e) => e.id));
        const key = (r) => `${r.name}|${r.kind}`;
        const beforeKeys = new Set(before.map(key));
        const afterKeys = new Set(facts.entities.map(key));
        for (const r of before) { if (!afterIds.has(r.id)) removedIds.add(r.id); if (!afterKeys.has(key(r))) names.add(r.name); }
        for (const e of facts.entities) if (!beforeKeys.has(key(e))) names.add(e.name);
        if (routeSig(before) !== routeSig(facts.entities)) routesChanged = true;
        if (before.some((r) => r.kind === 'db_table') || facts.entities.some((e) => e.kind === 'db_table')) tablesChanged = true;
        if (before.some((r) => r.kind === 'dependency') || facts.entities.some((e) => e.kind === 'dependency')) depsChanged = true;
        hooks.afterFile?.(++i, path);
      }
      const fileSetChanged = s.added.length > 0 || s.deleted.length > 0;
      const dirsChanged = code.syncDirectories([...s.current.keys()], gen, basename(root));

      // ---------- what needs (re)resolving ----------
      const todo = new Map();
      const add = (rows) => { for (const r of rows) if (r.target_name != null) todo.set(r.id, r); };
      add(code.pendingEdges());
      if (!full) {
        add(code.refsNamed([...names].filter(Boolean)));
        add(code.refsPointingAt([...removedIds]));
        if (fileSetChanged) {
          const stems = [...s.added, ...s.deleted].map((p) => p.split('/').pop().replace(/\.[^.]+$/, ''));
          if (stems.length > 50) add(code.refsOfType('IMPORTS'));
          else for (const r of code.refsOfType('IMPORTS')) if (stems.some((st) => String(r.target_name).includes(st))) todo.set(r.id, r);
          add(code.refsOfType('DOCUMENTS').filter((r) => r.data?.mention === 'path'));
        }
        if (routesChanged) add(code.refsOfType('REQUESTS'));
        if (tablesChanged) { add(code.refsOfType('QUERIES')); add(code.refsOfType('MODIFIES')); }
        if (depsChanged) add(code.refsOfType('USES').filter((r) => String(r.target_name).startsWith('pkg:')));
      }
      const touched = new Set();
      const apply = (resolver, rows) => {
        const changedOrigins = new Set();
        for (const ref of rows) {
          const before = `${ref.src}|${ref.dst}|${ref.status}|${ref.provenance}`;
          const r = resolver.resolve(ref);
          const data = { ...(ref.data || {}), ...(r.why ? { why: r.why } : {}), ...(r.virtual ? { virtual: true } : {}) };
          if (ref.direction === 'in') code.setResolution(ref.id, { ...r, src: r.src, dst: ref.dst, data }, gen);
          else code.setResolution(ref.id, { ...r, src: ref.src, data }, gen);
          const after = `${ref.direction === 'in' ? r.src : ref.src}|${ref.direction === 'in' ? ref.dst : r.dst}|${r.status}|${r.provenance}`;
          if (before !== after) {
            changedOrigins.add(ref.origin_file);
            for (const id of [ref.src, ref.dst, r.src, r.dst]) if (id) touched.add(id);
          }
        }
        return changedOrigins;
      };
      // Imports first: call resolution depends on what each file imports.
      // C#: the Rust engine reads declared types and DI registrations, so `_tokenService.GenerateToken()` reaches its real implementation.
      const allPaths = [...s.current.keys()];
      const typeHints = kg.client ? null : await csharpTypeHints({ root, paths: allPaths, log });
      if (typeHints) stats.typeResolvedCalls = typeHints.edges;
      // With the engine one round trip answers a batch; if it fails the same rows go through the JavaScript resolver.
      const resolverFor = async (rows, withTypes) => {
        if (kg.client && rows.length) {
          try {
            const r = await engineResolver({ client: kg.client, code, rows, root, csharpPaths: withTypes ? csharpPaths(allPaths) : [] });
            stats.via.resolve = 'rust';
            if (withTypes && r.typeResolved) stats.typeResolvedCalls = r.typeResolved;
            return r;
          } catch (e) { stats.via.fallbackReason = `resolve: ${e?.message || e}`; log(`engine resolution failed (${e?.message || e}); resolving in JavaScript`); }
        }
        return createResolver(code.catalog(), { typeHints: typeHints || (kg.client ? await csharpTypeHints({ root, paths: allPaths, log }) : null) });
      };
      const importRows = [...todo.values()].filter((r) => r.type === 'IMPORTS');
      const importChanged = apply(await resolverFor(importRows, false), importRows);
      if (!full) for (const f of importChanged) add(code.refsOfFile(f).filter((r) => r.type !== 'IMPORTS'));
      const rest = [...todo.values()].filter((r) => r.type !== 'IMPORTS');
      apply(await resolverFor(rest, true), rest);
      stats.reresolved = todo.size;

      // ---------- Graphify ----------
      const graphPath = graph === false ? null : graph || findGraph(root);
      if (graphPath) {
        try {
          stats.graphify = importGraphify(code, graphPath, { changedFiles, gen, root });
          if (stats.graphify.stale) log(`  graphify: ${stats.graphify.stale} files changed after graph.json was built; their Graphify facts are not used (run: graphify update .)`);
        } catch (e) { stats.graphify = { error: e.message }; log(`  graphify graph not imported: ${e.message}`); }
      }

      // ---------- description chunks: relationships in words ----------
      const describeIds = new Set(touched);
      for (const path of work) for (const r of code.entityNamesOfFile(path)) describeIds.add(r.id);
      if (full || dirsChanged) for (const k of DESCRIBED) for (const e of code.entitiesByKind(k)) describeIds.add(e.id);
      code.removeChunks(code.descriptionChunkIds([...describeIds]));
      const descs = [];
      for (const id of describeIds) {
        const e = code.entity(id);
        if (!e || !DESCRIBED.has(e.kind) || !e.file) continue;
        const text = describe(code, e);
        if (text) descs.push({ id: `desc:${e.id}`, entity_id: e.id, file: e.file, start_line: e.start_line, end_line: e.end_line, kind: 'description', name: e.qname, text, content_hash: sha(text), lang: e.lang, origin_file: e.origin_file });
      }
      code.insertChunks(descs, gen);

      // ---------- embeddings: only content never embedded before ----------
      if (embedder) {
        const missing = code.chunksWithoutVector(embedder.id);
        const need = [];
        for (const c of missing) {
          const text = `${c.kind} ${c.name || ''}\n${c.text}`;
          const key = sha(text);
          const hit = code.cachedEmbedding(embedder.id, key);
          if (hit) { code.setVector(c.id, embedder.id, c.content_hash, hit); stats.embeddings.cached++; } else need.push({ c, text, key });
        }
        try {
          for (let b = 0; b < need.length; b += 64) {
            const batch = need.slice(b, b + 64);
            const vecs = await embedder.embed(batch.map((x) => x.text));
            batch.forEach((x, j) => {
              const blob = quantize(vecs[j]);
              code.cacheEmbedding(embedder.id, x.key, blob);
              code.setVector(x.c.id, embedder.id, x.c.content_hash, blob);
            });
            stats.embeddings.computed += batch.length;
          }
        } catch (e) {
          // Deterministic fallback: lexical, symbol and graph retrieval still work without these vectors.
          stats.embeddings.failed = need.length - stats.embeddings.computed;
          stats.embeddings.error = e.message;
          log(`  embeddings unavailable (${e.message}); continuing with graph, lexical and symbol retrieval.`);
        }
        code.setMeta('embedder', embedder.id);
        code.pruneEmbeddingCache(embedder.id);
      }

      if (git && (work.length || s.deleted.length || full)) code.setHistory(gitHistory(root));
      code.setSkipped(s.skipped, gen);
      if (!code.meta('repo_id')) code.setMeta('repo_id', repoIdFor(root));
      code.setMeta('root_name', basename(root));
      hooks.beforeCommit?.();
      code.publish(gen, { ...code.counts(), ...stats, ms: Date.now() - t0 });
    });
  } catch (e) {
    // The transaction rolled back: readers still see the previous generation, unchanged.
    try { code.failGeneration(gen, e.message); } catch { /* the database itself may be unusable; next run marks it */ }
    throw e;
  }
  return { ...code.generation(gen).stats, generation: gen };
}
