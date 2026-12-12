// All SQL lives here. CodeStore = the code graph (knowledge.db); MemoryStore = questions and answers (memory.db).
// Retrieval, building and reporting only call these methods, so another backend can replace SQLite.
import { migrateCode, migrateMemory } from './schema.js';
import { openDatabase, transaction } from './sqlite.js';
import { json, now, parse, splitTerms } from './util.js';
import { makePathResolver } from './resolve.js';

const VIRTUAL = /^(table|env|ext):/;
const ENTITY_COLS = 'id, kind, name, qname, file, start_line, end_line, lang, signature, doc, parent_id, content_hash, roles, provenance, origin_file, gen, data';
const rowEntity = (r) => (r ? { ...r, roles: parse(r.roles, {}), data: parse(r.data, {}) } : null);
const rowEdge = (r) => (r ? { ...r, candidates: parse(r.candidates, null), data: parse(r.data, {}) } : null);

export class CodeStore {
  /** @param {string} path  file path, or ':memory:' */
  constructor(path) {
    this.path = path;
    this.db = openDatabase(path);
    this.rebuiltSchema = migrateCode(this.db).rebuilt;
    this.st = new Map();
  }
  q(sql) {
    let s = this.st.get(sql);
    if (!s) { s = this.db.prepare(sql); this.st.set(sql, s); }
    return s;
  }
  close() { try { this.db.close(); } catch { /* already closed */ } }

  // ---------- meta & generations ----------
  meta(key) { return this.q('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; }
  setMeta(key, value) { this.q('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value == null ? null : String(value)); }
  currentGeneration() { return Number(this.meta('current_generation') || 0); }
  generation(id) { const g = this.q('SELECT * FROM generations WHERE id = ?').get(id); return g ? { ...g, stats: parse(g.stats, {}) } : null; }
  generations(limit = 20) { return this.q('SELECT * FROM generations ORDER BY id DESC LIMIT ?').all(limit).map((g) => ({ ...g, stats: parse(g.stats, {}) })); }
  /** Records a new generation as "building" (committed on its own, so a crash leaves a trace). */
  startGeneration(mode, gitHead) {
    // Generation ids never go back, even across schema rebuilds, so old answers stay comparable.
    const next = Math.max(Number(this.meta('last_generation') || 0), this.q('SELECT COALESCE(MAX(id), 0) AS m FROM generations').get().m) + 1;
    transaction(this.db, () => {
      this.q('INSERT INTO generations (id, status, mode, started_at, git_head) VALUES (?, ?, ?, ?, ?)').run(next, 'building', mode, now(), gitHead);
      this.setMeta('last_generation', next);
    });
    return next;
  }
  /** Generations left "building" by a crashed or interrupted run never became visible: mark them failed. */
  abandonUnfinished() {
    return this.q("UPDATE generations SET status = 'failed', error = COALESCE(error, 'interrupted before publishing'), finished_at = COALESCE(finished_at, ?) WHERE status = 'building'").run(now()).changes;
  }
  failGeneration(id, error) { this.q("UPDATE generations SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(String(error).slice(0, 500), now(), id); }
  /** Inside the build transaction: the switch that makes the new generation visible at COMMIT. */
  publish(id, stats) {
    this.q("UPDATE generations SET status = 'published', finished_at = ?, stats = ? WHERE id = ?").run(now(), json(stats), id);
    this.setMeta('current_generation', id);
  }

  // ---------- files ----------
  fileRows() { return new Map(this.q('SELECT * FROM files').all().map((r) => [r.path, r])); }
  filePaths() { return this.q('SELECT path FROM files').all().map((r) => r.path); }
  file(path) { return this.q('SELECT * FROM files WHERE path = ?').get(path) || null; }
  upsertFile(f, gen) { this.q('INSERT OR REPLACE INTO files (path, hash, size, mtime_ms, lang, lines, kind, gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(f.path, f.hash, f.size ?? null, f.mtime_ms ?? null, f.lang ?? null, f.lines ?? null, f.kind ?? null, gen); }
  touchFile(path, mtime) { this.q('UPDATE files SET mtime_ms = ? WHERE path = ?').run(mtime, path); }
  skipped() { return this.q('SELECT * FROM skipped_files ORDER BY reason, path').all(); }
  setSkipped(list, gen) {
    this.q('DELETE FROM skipped_files').run();
    const ins = this.q('INSERT OR REPLACE INTO skipped_files (path, reason, size, gen) VALUES (?, ?, ?, ?)');
    for (const s of list) ins.run(s.path, s.reason, s.size ?? null, gen);
  }

  /** Removes everything a file produced: entities, references/edges, UI facts, bindings, chunks, vectors. */
  removeFileFacts(path) {
    const ids = this.q('SELECT id FROM entities WHERE origin_file = ?').all(path).map((r) => r.id);
    this.q('DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE origin_file = ?)').run(path);
    this.q('DELETE FROM vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE origin_file = ?)').run(path);
    this.q('DELETE FROM chunks WHERE origin_file = ?').run(path);
    this.q('DELETE FROM entities WHERE origin_file = ?').run(path);
    this.q('DELETE FROM edges WHERE origin_file = ?').run(path);
    this.q('DELETE FROM ui_facts WHERE file = ?').run(path);
    this.q('DELETE FROM bindings WHERE file = ?').run(path);
    return ids;
  }
  removeFile(path) { const ids = this.removeFileFacts(path); this.q('DELETE FROM files WHERE path = ?').run(path); return ids; }

  /** Inserts one file's facts. Local edges are stored resolved; references are stored pending resolution. */
  insertFacts(facts, gen) {
    const insE = this.q(`INSERT OR REPLACE INTO entities (${ENTITY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of facts.entities) insE.run(e.id, e.kind, e.name ?? null, e.qname ?? null, e.file ?? null, e.start_line ?? null, e.end_line ?? null, e.lang ?? null, e.signature ?? null, e.doc ?? null, e.parent_id ?? null, e.content_hash ?? null, json(e.roles || {}), e.provenance || 'extracted', e.origin_file ?? null, gen, json(e.data || {}));
    const insEdge = this.q('INSERT INTO edges (src, dst, type, target_name, direction, status, provenance, confidence, origin_file, line, candidates, gen, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const e of facts.edges) insEdge.run(e.src, e.dst, e.type, null, 'out', 'resolved', e.provenance, e.confidence ?? confidence(e.provenance), facts.file.path, e.line ?? null, null, gen, json(e.data || null));
    for (const r of facts.refs) insEdge.run(r.src ?? null, r.dst ?? null, r.type, r.target_name, r.direction || 'out', 'pending', r.provenance || 'unresolved', 0, facts.file.path, r.line ?? null, null, gen, json({ ...(r.data || {}), ...(r.provenance ? { declaredProvenance: r.provenance } : {}) }));
    const insUi = this.q('INSERT INTO ui_facts (file, line, text, text_lc, how) VALUES (?, ?, ?, ?, ?)');
    for (const u of facts.ui) insUi.run(facts.file.path, u.line, u.text, u.text.toLowerCase(), u.how || null);
    const insB = this.q('INSERT INTO bindings (file, local, spec, imported) VALUES (?, ?, ?, ?)');
    for (const b of facts.imports || []) insB.run(facts.file.path, b.local, b.spec, b.imported);
    this.insertChunks(facts.chunks, gen);
  }

  insertChunks(chunks, gen) {
    const ins = this.q('INSERT OR REPLACE INTO chunks (id, entity_id, file, start_line, end_line, kind, name, text, content_hash, lang, origin_file, gen, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const fts = this.q('INSERT INTO chunks_fts (rowid, chunk_id, name, path, terms) VALUES (?, ?, ?, ?, ?)');
    const t = now();
    for (const c of chunks) {
      this.q('DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE id = ?)').run(c.id);
      const info = ins.run(c.id, c.entity_id, c.file, c.start_line ?? null, c.end_line ?? null, c.kind, c.name ?? null, c.text, c.content_hash, c.lang ?? null, c.origin_file ?? null, gen, t);
      fts.run(info.lastInsertRowid, c.id, splitTerms(c.name).join(' '), splitTerms(c.file).join(' '), splitTerms(`${c.text}`).join(' '));
    }
  }
  removeChunks(ids) {
    for (const id of ids) {
      this.q('DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE id = ?)').run(id);
      this.q('DELETE FROM vectors WHERE chunk_id = ?').run(id);
      this.q('DELETE FROM chunks WHERE id = ?').run(id);
    }
  }
  descriptionChunkIds(entityIds) {
    const out = [];
    for (const id of entityIds) for (const r of this.q("SELECT id FROM chunks WHERE entity_id = ? AND kind = 'description'").all(id)) out.push(r.id);
    return out;
  }
  chunk(id) { return this.q('SELECT * FROM chunks WHERE id = ?').get(id) || null; }
  chunksForEntity(id) { return this.q('SELECT * FROM chunks WHERE entity_id = ? ORDER BY start_line').all(id); }
  chunksWithoutVector(model) { return this.q('SELECT c.id, c.content_hash, c.text, c.name, c.kind FROM chunks c LEFT JOIN vectors v ON v.chunk_id = c.id AND v.model = ? WHERE v.chunk_id IS NULL').all(model); }
  staleVectorCount(model) { return this.q('SELECT COUNT(*) AS n FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE v.model = ? AND v.content_hash <> c.content_hash').get(model).n; }

  // ---------- vectors ----------
  cachedEmbedding(model, hash) { return this.q('SELECT vec FROM embedding_cache WHERE model = ? AND content_hash = ?').get(model, hash)?.vec || null; }
  cacheEmbedding(model, hash, vec) { this.q('INSERT OR REPLACE INTO embedding_cache (model, content_hash, vec) VALUES (?, ?, ?)').run(model, hash, vec); }
  setVector(chunkId, model, hash, vec) { this.q('INSERT OR REPLACE INTO vectors (chunk_id, model, content_hash, vec) VALUES (?, ?, ?, ?)').run(chunkId, model, hash, vec); }
  allVectors(model) { return this.q('SELECT chunk_id, vec FROM vectors WHERE model = ?').all(model); }
  vectorsFor(ids, model) { return ids.map((id) => this.q('SELECT chunk_id, vec FROM vectors WHERE chunk_id = ? AND model = ?').get(id, model)).filter(Boolean); }
  pruneEmbeddingCache(model, keep = 200_000) {
    // Content-addressed: entries for vanished content are only worth keeping while they may come back (reverts, renames).
    const n = this.q('SELECT COUNT(*) AS n FROM embedding_cache').get().n;
    if (n > keep) this.q('DELETE FROM embedding_cache WHERE rowid IN (SELECT e.rowid FROM embedding_cache e LEFT JOIN chunks c ON c.content_hash = e.content_hash WHERE c.id IS NULL LIMIT ?)').run(n - keep);
  }

  // ---------- entities & edges ----------
  entity(id) { return rowEntity(this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE id = ?`).get(id)); }
  entitiesByName(name, kinds) {
    const rows = this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE name = ? COLLATE NOCASE`).all(name).map(rowEntity);
    return kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  }
  entitiesInFile(file) { return this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE file = ? ORDER BY start_line`).all(file).map(rowEntity); }
  entitiesByKind(kind, limit = 100000) { return this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE kind = ? LIMIT ?`).all(kind, limit).map(rowEntity); }
  entityNamesOfFile(path) { return this.q('SELECT id, name, kind FROM entities WHERE origin_file = ?').all(path); }
  /** Innermost function/method/route in `file` around `line`. */
  enclosing(file, line) {
    return rowEntity(this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE file = ? AND start_line <= ? AND end_line >= ? AND kind IN ('function', 'method', 'component', 'route') ORDER BY (end_line - start_line) ASC LIMIT 1`).get(file, line, line));
  }
  edgesFrom(id, types) { return this.q('SELECT * FROM edges WHERE src = ?').all(id).map(rowEdge).filter((e) => !types || types.includes(e.type)); }
  edgesTo(id, types) { return this.q('SELECT * FROM edges WHERE dst = ?').all(id).map(rowEdge).filter((e) => !types || types.includes(e.type)); }
  pendingEdges() { return this.q("SELECT * FROM edges WHERE status = 'pending'").all().map(rowEdge); }
  edgesByIds(ids) { return ids.map((id) => rowEdge(this.q('SELECT * FROM edges WHERE id = ?').get(id))).filter(Boolean); }
  refsNamed(names, types) {
    const out = [];
    for (const n of names) for (const r of this.q("SELECT * FROM edges WHERE target_name = ? COLLATE NOCASE AND status <> 'pending'").all(n)) if (!types || types.includes(r.type)) out.push(rowEdge(r));
    return out;
  }
  refsOfType(type) { return this.q('SELECT * FROM edges WHERE type = ? AND target_name IS NOT NULL').all(type).map(rowEdge); }
  refsOfFile(path) { return this.q('SELECT * FROM edges WHERE origin_file = ? AND target_name IS NOT NULL').all(path).map(rowEdge); }
  refsPointingAt(ids) {
    const out = [];
    for (const id of ids) {
      for (const r of this.q("SELECT * FROM edges WHERE dst = ? AND direction = 'out' AND target_name IS NOT NULL").all(id)) out.push(rowEdge(r));
      for (const r of this.q("SELECT * FROM edges WHERE src = ? AND direction = 'in' AND target_name IS NOT NULL").all(id)) out.push(rowEdge(r));
    }
    return out;
  }
  setResolution(edgeId, r, gen) {
    this.q('UPDATE edges SET src = COALESCE(?, src), dst = ?, status = ?, provenance = ?, confidence = ?, candidates = ?, gen = ?, data = ? WHERE id = ?')
      .run(r.src ?? null, r.dst ?? null, r.status, r.provenance, r.confidence, json(r.candidates), gen, json(r.data || {}), edgeId);
  }
  /** Lookups the resolver needs, over the graph as it stands inside the current transaction. */
  catalog() {
    const paths = this.filePaths();
    const kindOf = new Map(this.q('SELECT path, kind FROM files').all().map((r) => [r.path, r.kind]));
    const resolvePath = makePathResolver(paths);
    const byBase = new Map();
    for (const p of paths) { const b = p.split('/').pop(); (byBase.get(b) || byBase.set(b, []).get(b)).push(p); }
    const symCache = new Map();
    let routes = null;
    const markup = (f) => kindOf.get(f) === 'markup' || /\.(html?|vue|svelte|astro|erb|ejs|hbs|njk|cshtml|razor)$/i.test(f);
    return {
      entity: (id) => (id && !VIRTUAL.test(id) ? this.entity(id) : null),
      symbolsByName: (name) => {
        if (!symCache.has(name)) {
          symCache.set(name, this.q("SELECT id, kind, file, parent_id, name, qname FROM entities WHERE name = ? COLLATE NOCASE AND kind IN ('function', 'method', 'component', 'class', 'interface', 'type', 'variable')").all(name)
            .filter((r) => r.name === name)
            .map((r) => ({ ...r, parentName: r.kind === 'method' && r.qname.includes('.') ? r.qname.split('.').slice(-2, -1)[0] : null })));
        }
        return symCache.get(name);
      },
      importedFiles: (file) => this.q("SELECT dst FROM edges WHERE src = ? AND type = 'IMPORTS' AND status = 'resolved'").all(`file:${file}`).map((r) => r.dst.slice(5)),
      bindings: (file) => this.q('SELECT local, spec, imported FROM bindings WHERE file = ?').all(file),
      resolvedSpec: (file, spec) => resolvePath(spec, file, { markup: markup(file) })?.path || null,
      resolveSpec: (spec, file) => resolvePath(spec, file, { markup: markup(file) }),
      routes: () => (routes ||= this.entitiesByKind('route').map((r) => ({ id: r.id, file: r.file, method: r.data.method, path: r.data.path }))),
      tablesByName: (name) => this.q("SELECT id, name, file FROM entities WHERE kind = 'db_table' AND name = ? COLLATE NOCASE").all(name),
      depsByName: (name) => this.q("SELECT id, name, file FROM entities WHERE kind = 'dependency' AND name = ?").all(name),
      filesBySuffix: (suffix) => (byBase.get(suffix.split('/').pop()) || []).filter((p) => p === suffix || p.endsWith('/' + suffix)),
    };
  }

  // ---------- directories ----------
  syncDirectories(paths, gen, repoName) {
    const want = new Set(['.']);
    for (const p of paths) { let d = p; while ((d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '.') !== '.') want.add(d); }
    const have = new Set(this.q("SELECT id FROM entities WHERE kind = 'directory'").all().map((r) => r.id.slice(4)));
    let changed = !this.q("SELECT 1 FROM entities WHERE id = 'repo'").get();
    for (const d of have) if (!want.has(d)) { this.q('DELETE FROM entities WHERE id = ?').run(`dir:${d}`); changed = true; }
    for (const d of want) {
      if (have.has(d)) continue;
      changed = true;
      this.q(`INSERT OR REPLACE INTO entities (${ENTITY_COLS}) VALUES (?, 'directory', ?, ?, ?, NULL, NULL, NULL, '', '', ?, NULL, '{}', 'extracted', '<dirs>', ?, '{}')`).run(`dir:${d}`, d === '.' ? repoName : d.split('/').pop(), d, d, d === '.' ? 'repo' : `dir:${d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '.'}`, gen);
    }
    if (changed) {
      this.q(`INSERT OR REPLACE INTO entities (${ENTITY_COLS}) VALUES ('repo', 'repository', ?, ?, '', NULL, NULL, NULL, '', '', NULL, NULL, '{}', 'extracted', '<dirs>', ?, '{}')`).run(repoName, repoName, gen);
      this.q("DELETE FROM edges WHERE origin_file = '<dirs>'").run();
      const ins = this.q("INSERT INTO edges (src, dst, type, direction, status, provenance, confidence, origin_file, gen) VALUES (?, ?, 'CONTAINS', 'out', 'resolved', 'extracted', 0.95, '<dirs>', ?)");
      ins.run('repo', 'dir:.', gen);
      for (const d of want) if (d !== '.') ins.run(`dir:${d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '.'}`, `dir:${d}`, gen);
    }
    return changed;
  }

  // ---------- UI facts / history ----------
  uiFactsByText(texts) {
    const out = [];
    for (const t of texts) for (const r of this.q('SELECT file, line, text FROM ui_facts WHERE text_lc = ?').all(t)) out.push(r);
    return out;
  }
  uiTextsOfFile(file) { return this.q('SELECT text_lc FROM ui_facts WHERE file = ?').all(file).map((r) => r.text_lc); }
  uiEventsNear(file, line, span = 3) { return this.q(`SELECT ${ENTITY_COLS} FROM entities WHERE file = ? AND kind = 'ui_event' AND start_line >= ? AND start_line <= ? ORDER BY start_line`).all(file, line, line + span).map(rowEntity); }
  setHistory(byFile) {
    this.q('DELETE FROM file_history').run();
    const ins = this.q('INSERT INTO file_history (file, hash, date, subject) VALUES (?, ?, ?, ?)');
    for (const [file, list] of byFile) for (const c of list) ins.run(file, c.hash, c.date, c.subject);
  }
  history(file, limit = 4) { return this.q('SELECT hash, date, subject FROM file_history WHERE file = ? LIMIT ?').all(file, limit); }

  // ---------- search ----------
  /** BM25 over identifier-aware terms. `terms` are already split; any of them may match. */
  fts(terms, limit = 40) {
    const words = [...new Set(terms.map((t) => t.replace(/[^a-z0-9_]/gi, '')).filter((t) => t.length > 1))].slice(0, 24);
    if (!words.length) return [];
    const match = words.map((w) => `"${w}"`).join(' OR ');
    try {
      return this.q('SELECT c.id, c.entity_id, c.file, c.kind, bm25(chunks_fts, 0, 4.0, 1.5, 1.0) AS score FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?').all(match, limit);
    } catch { return []; }
  }

  // ---------- stats & reports ----------
  counts() {
    const one = (sql, ...a) => this.q(sql).get(...a)?.n ?? 0;
    const byKind = Object.fromEntries(this.q('SELECT kind, COUNT(*) AS n FROM entities GROUP BY kind').all().map((r) => [r.kind, r.n]));
    const byType = Object.fromEntries(this.q("SELECT type, COUNT(*) AS n FROM edges WHERE status = 'resolved' GROUP BY type").all().map((r) => [r.type, r.n]));
    const byProvenance = Object.fromEntries(this.q("SELECT provenance, COUNT(*) AS n FROM edges WHERE status = 'resolved' AND origin_file <> '<dirs>' GROUP BY provenance").all().map((r) => [r.provenance, r.n]));
    return {
      files: one('SELECT COUNT(*) AS n FROM files'),
      skipped: one('SELECT COUNT(*) AS n FROM skipped_files'),
      entities: one('SELECT COUNT(*) AS n FROM entities'),
      edges: one("SELECT COUNT(*) AS n FROM edges WHERE status = 'resolved'"),
      ambiguous: one("SELECT COUNT(*) AS n FROM edges WHERE status = 'ambiguous'"),
      unresolved: one("SELECT COUNT(*) AS n FROM edges WHERE status = 'unresolved'"),
      chunks: one('SELECT COUNT(*) AS n FROM chunks'),
      vectors: one('SELECT COUNT(*) AS n FROM vectors'),
      byKind,
      byType,
      byProvenance,
    };
  }
  capabilities() {
    const c = this.counts();
    const has = (k) => (c.byKind[k] || 0) > 0;
    const markup = this.q("SELECT COUNT(*) AS n FROM files WHERE kind = 'markup'").get().n;
    const roles = (role) => this.q('SELECT COUNT(*) AS n FROM entities WHERE roles LIKE ?').get(`%"${role}"%`).n;
    return {
      ui: has('ui_event') || markup > 0 || has('component'),
      routes: has('route'),
      clientRequests: (c.byType.REQUESTS || 0) > 0 || this.q("SELECT COUNT(*) AS n FROM edges WHERE type = 'REQUESTS'").get().n > 0,
      middleware: (c.byType.HANDLES || 0) > 0 || this.q("SELECT COUNT(*) AS n FROM edges WHERE type = 'USES' AND data LIKE '%middleware%'").get().n > 0,
      services: roles('service') > 0,
      data: has('db_table') || (c.byType.QUERIES || 0) + (c.byType.MODIFIES || 0) > 0 || roles('data_access') > 0,
    };
  }
  uncertainEdges(limit = 50, { ids } = {}) {
    const rows = ids
      ? [...ids].flatMap((id) => this.q("SELECT * FROM edges WHERE (src = ? OR dst = ?) AND (status IN ('ambiguous', 'unresolved') OR provenance IN ('unique-symbol', 'heuristic', 'framework-rule-partial', 'graphify-inferred'))").all(id, id))
      : this.q("SELECT * FROM edges WHERE status IN ('ambiguous', 'unresolved') OR (status = 'resolved' AND provenance IN ('unique-symbol', 'heuristic', 'framework-rule-partial', 'graphify-inferred') AND origin_file <> '<dirs>') ORDER BY CASE status WHEN 'ambiguous' THEN 0 WHEN 'unresolved' THEN 1 ELSE 2 END, confidence LIMIT ?").all(limit);
    const seen = new Set();
    return rows.map(rowEdge).filter((e) => !seen.has(e.id) && seen.add(e.id)).slice(0, limit);
  }
  graphifyFiles() { return new Map(this.q('SELECT path, digest, stale FROM graphify_files').all().map((r) => [r.path, r])); }
  setGraphifyFile(path, digest, stale) { this.q('INSERT OR REPLACE INTO graphify_files (path, digest, stale) VALUES (?, ?, ?)').run(path, digest, stale ? 1 : 0); }
  clearGraphify(path) {
    this.q("DELETE FROM edges WHERE origin_file = ? AND provenance LIKE 'graphify-%'").run(`graphify:${path}`);
    this.q("DELETE FROM entities WHERE origin_file = ?").run(`graphify:${path}`);
    this.q('DELETE FROM graphify_files WHERE path = ?').run(path);
  }
}

function confidence(p) { return { extracted: 0.95, 'import-resolved': 0.9, 'framework-rule': 0.85, heuristic: 0.4 }[p] ?? 0.5; }

export class MemoryStore {
  constructor(path) {
    this.path = path;
    this.db = openDatabase(path);
    migrateMemory(this.db);
    this.st = new Map();
  }
  q(sql) {
    let s = this.st.get(sql);
    if (!s) { s = this.db.prepare(sql); this.st.set(sql, s); }
    return s;
  }
  close() { try { this.db.close(); } catch { /* already closed */ } }

  upsertQuestion(q) {
    const t = now();
    const found = this.q('SELECT id FROM questions WHERE key = ?').get(q.key);
    if (found) {
      this.q('UPDATE questions SET last_asked_at = ?, times_asked = times_asked + 1, text = ? WHERE id = ?').run(t, q.text, found.id);
      return found.id;
    }
    return Number(this.q('INSERT INTO questions (key, text, normalized, intent, lens, element_key, repo_id, created_at, last_asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(q.key, q.text, q.normalized, q.intent ?? null, q.lens ?? null, q.elementKey || null, q.repoId || null, t, t).lastInsertRowid);
  }
  question(id) { return this.q('SELECT * FROM questions WHERE id = ?').get(id) || null; }
  questionByKey(key) { return this.q('SELECT * FROM questions WHERE key = ?').get(key) || null; }
  questions(limit = 50) { return this.q('SELECT q.*, (SELECT status FROM answers a WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1) AS last_status FROM questions q ORDER BY last_asked_at DESC LIMIT ?').all(limit); }
  insertAnswer(a) {
    return Number(this.q('INSERT INTO answers (question_id, repo_id, generation, git_head, text, status, citation_status, confidence, confidence_score, coverage, gaps, citations, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.questionId, a.repoId || null, a.generation ?? null, a.gitHead || null, a.text, 'unverified', a.citationStatus, a.confidence, a.confidenceScore, json(a.coverage), json(a.gaps), json(a.citations), a.model || null, now()).lastInsertRowid);
  }
  addEvidence(answerId, rows) {
    const ins = this.q('INSERT INTO answer_evidence (answer_id, role, ref, entity_id, file, start_line, end_line, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(answerId, r.role, r.ref ?? null, r.entity_id ?? null, r.file ?? null, r.start_line ?? null, r.end_line ?? null, r.content_hash ?? null);
  }
  addConcepts(questionId, rows) {
    this.q('DELETE FROM question_concepts WHERE question_id = ?').run(questionId);
    const ins = this.q('INSERT INTO question_concepts (question_id, concept, entity_id) VALUES (?, ?, ?)');
    for (const r of rows) ins.run(questionId, r.concept, r.entity_id ?? null);
  }
  concepts(questionId) { return this.q('SELECT concept, entity_id FROM question_concepts WHERE question_id = ?').all(questionId); }
  setQuestionVector(questionId, model, vec) { this.q('INSERT OR REPLACE INTO question_vectors (question_id, model, vec) VALUES (?, ?, ?)').run(questionId, model, vec); }
  questionVectors(model) { return this.q('SELECT question_id, vec FROM question_vectors WHERE model = ?').all(model); }
  answer(id) {
    const a = this.q('SELECT * FROM answers WHERE id = ?').get(id);
    return a ? { ...a, coverage: parse(a.coverage, null), gaps: parse(a.gaps, []), citations: parse(a.citations, null) } : null;
  }
  evidence(answerId) { return this.q('SELECT * FROM answer_evidence WHERE answer_id = ?').all(answerId); }
  latestAnswer(questionId, statuses) {
    const rows = this.q('SELECT id, status FROM answers WHERE question_id = ? ORDER BY id DESC').all(questionId);
    const hit = rows.find((r) => !statuses || statuses.includes(r.status));
    return hit ? this.answer(hit.id) : null;
  }
  answersWithStatus(statuses, limit = 10000) {
    return this.q('SELECT id FROM answers ORDER BY id DESC LIMIT ?').all(limit).map((r) => this.answer(r.id)).filter((a) => statuses.includes(a.status));
  }
  setStatus(id, status, { reason = null, by = null } = {}) {
    if (status === 'verified') this.q('UPDATE answers SET status = ?, verified_at = ?, verified_by = ?, stale_reason = NULL WHERE id = ?').run(status, now(), by, id);
    else this.q('UPDATE answers SET status = ?, stale_reason = ? WHERE id = ?').run(status, reason, id);
  }
  /** Runtime evidence for one element; only the newest `keep` rows per element are kept. */
  addObservations({ repoId, generation, elementKey, element, page, rows, keep = 50 }) {
    const t = now();
    this.transaction(() => {
      const ins = this.q('INSERT INTO observations (repo_id, generation, element_key, element, page, method, path, host, status, ms, route_id, match, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const el = json({ id: element.id, testId: element.testId, text: element.text, ariaLabel: element.ariaLabel, tag: element.tag });
      // A click that made no request is recorded too (as a row without a method), so "nothing happened" is evidence.
      for (const r of rows.length ? rows : [{}]) ins.run(repoId || null, generation ?? null, elementKey, el, page || null, r.method || null, r.path || null, r.host || null, r.status ?? null, r.ms ?? null, r.route?.id || null, r.match || null, t);
      this.q('DELETE FROM observations WHERE element_key = ? AND id NOT IN (SELECT id FROM observations WHERE element_key = ? ORDER BY id DESC LIMIT ?)').run(elementKey, elementKey, keep);
    });
  }
  observationsFor(elementKey, repoId, limit = 20) {
    return this.q('SELECT * FROM observations WHERE element_key = ? AND (repo_id = ? OR ? IS NULL) AND method IS NOT NULL ORDER BY id DESC LIMIT ?').all(elementKey, repoId ?? null, repoId ?? null, limit);
  }
  counts() {
    const byStatus = Object.fromEntries(this.q('SELECT status, COUNT(*) AS n FROM answers GROUP BY status').all().map((r) => [r.status, r.n]));
    return { questions: this.q('SELECT COUNT(*) AS n FROM questions').get().n, answers: this.q('SELECT COUNT(*) AS n FROM answers').get().n, byStatus };
  }
  transaction(fn) { return transaction(this.db, fn); }
}
