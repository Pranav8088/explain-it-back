// Database schemas. Two files, on purpose:
//   knowledge.db  the code graph, chunks, full-text and vector index. Derived data: rebuilt when the schema changes.
//   memory.db     questions, answers and the evidence they were based on. Not derived: migrated, never dropped.

export const CODE_SCHEMA_VERSION = 1;
export const MEMORY_SCHEMA_VERSION = 2;

export const CODE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS generations (
  id INTEGER PRIMARY KEY, status TEXT NOT NULL, mode TEXT, started_at TEXT, finished_at TEXT,
  git_head TEXT, stats TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER, mtime_ms REAL, lang TEXT, lines INTEGER,
  kind TEXT, gen INTEGER);
CREATE TABLE IF NOT EXISTS skipped_files (path TEXT PRIMARY KEY, reason TEXT NOT NULL, size INTEGER, gen INTEGER);
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, qname TEXT, file TEXT, start_line INTEGER, end_line INTEGER,
  lang TEXT, signature TEXT, doc TEXT, parent_id TEXT, content_hash TEXT, roles TEXT, provenance TEXT NOT NULL,
  origin_file TEXT, gen INTEGER, data TEXT);
CREATE INDEX IF NOT EXISTS entities_name ON entities (name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS entities_file ON entities (file);
CREATE INDEX IF NOT EXISTS entities_origin ON entities (origin_file);
CREATE INDEX IF NOT EXISTS entities_kind ON entities (kind);
-- One row per relationship. An unresolved or ambiguous relationship keeps the name it was looking for
-- (target_name) and, if ambiguous, its candidates; its missing end is NULL. Never guessed.
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY, src TEXT, dst TEXT, type TEXT NOT NULL, target_name TEXT, direction TEXT NOT NULL DEFAULT 'out',
  status TEXT NOT NULL, provenance TEXT NOT NULL, confidence REAL NOT NULL, origin_file TEXT, line INTEGER,
  candidates TEXT, gen INTEGER, data TEXT);
CREATE INDEX IF NOT EXISTS edges_src ON edges (src, type);
CREATE INDEX IF NOT EXISTS edges_dst ON edges (dst, type);
CREATE INDEX IF NOT EXISTS edges_origin ON edges (origin_file);
CREATE INDEX IF NOT EXISTS edges_target ON edges (target_name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS edges_status ON edges (status);
CREATE TABLE IF NOT EXISTS bindings (file TEXT NOT NULL, local TEXT NOT NULL, spec TEXT, imported TEXT);
CREATE INDEX IF NOT EXISTS bindings_file ON bindings (file);
CREATE TABLE IF NOT EXISTS ui_facts (file TEXT NOT NULL, line INTEGER, text TEXT, text_lc TEXT, how TEXT);
CREATE INDEX IF NOT EXISTS ui_facts_text ON ui_facts (text_lc);
CREATE INDEX IF NOT EXISTS ui_facts_file ON ui_facts (file);
CREATE TABLE IF NOT EXISTS file_history (file TEXT NOT NULL, hash TEXT, date TEXT, subject TEXT);
CREATE INDEX IF NOT EXISTS file_history_file ON file_history (file);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY, entity_id TEXT, file TEXT, start_line INTEGER, end_line INTEGER, kind TEXT, name TEXT,
  text TEXT, content_hash TEXT NOT NULL, lang TEXT, origin_file TEXT, gen INTEGER, indexed_at TEXT);
CREATE INDEX IF NOT EXISTS chunks_entity ON chunks (entity_id);
CREATE INDEX IF NOT EXISTS chunks_origin ON chunks (origin_file);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5 (chunk_id UNINDEXED, name, path, terms, tokenize = 'porter unicode61');
CREATE TABLE IF NOT EXISTS vectors (chunk_id TEXT PRIMARY KEY, model TEXT NOT NULL, content_hash TEXT NOT NULL, vec BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS embedding_cache (model TEXT NOT NULL, content_hash TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (model, content_hash));
CREATE TABLE IF NOT EXISTS graphify_files (path TEXT PRIMARY KEY, digest TEXT, stale INTEGER DEFAULT 0);
`;

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, text TEXT NOT NULL, normalized TEXT NOT NULL, intent TEXT,
  lens TEXT, element_key TEXT, repo_id TEXT, created_at TEXT, last_asked_at TEXT, times_asked INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY, question_id INTEGER NOT NULL, repo_id TEXT, generation INTEGER, git_head TEXT, text TEXT,
  status TEXT NOT NULL, citation_status TEXT, confidence TEXT, confidence_score REAL, coverage TEXT, gaps TEXT,
  citations TEXT, model TEXT, created_at TEXT, verified_at TEXT, verified_by TEXT, stale_reason TEXT);
CREATE INDEX IF NOT EXISTS answers_question ON answers (question_id, status);
CREATE TABLE IF NOT EXISTS answer_evidence (
  answer_id INTEGER NOT NULL, role TEXT NOT NULL, ref TEXT, entity_id TEXT, file TEXT, start_line INTEGER,
  end_line INTEGER, content_hash TEXT);
CREATE INDEX IF NOT EXISTS answer_evidence_answer ON answer_evidence (answer_id);
CREATE INDEX IF NOT EXISTS answer_evidence_entity ON answer_evidence (entity_id);
CREATE TABLE IF NOT EXISTS question_concepts (question_id INTEGER NOT NULL, concept TEXT NOT NULL, entity_id TEXT);
CREATE INDEX IF NOT EXISTS question_concepts_q ON question_concepts (question_id);
CREATE TABLE IF NOT EXISTS question_vectors (question_id INTEGER PRIMARY KEY, model TEXT, vec BLOB);
-- v2: runtime evidence. What a real click did: method, sanitized path, status, timing. Never bodies, headers,
-- query strings or input values.
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY, repo_id TEXT, generation INTEGER, element_key TEXT NOT NULL, element TEXT, page TEXT,
  method TEXT, path TEXT, host TEXT, status INTEGER, ms INTEGER, route_id TEXT, match TEXT, observed_at TEXT);
CREATE INDEX IF NOT EXISTS observations_element ON observations (element_key, repo_id);
`;

/** Creates or upgrades the code store. Derived data, so an incompatible version is simply rebuilt. */
export function migrateCode(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  const v = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value || 0);
  if (v && v !== CODE_SCHEMA_VERSION) {
    const keep = Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key IN ('repo_id', 'last_generation')").all().map((r) => [r.key, r.value]));
    for (const { name, type } of db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'chunks_fts_%'").all()) {
      db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name}"`);
    }
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    for (const [k, val] of Object.entries(keep)) db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(k, val);
  }
  db.exec(CODE_SCHEMA);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(CODE_SCHEMA_VERSION));
  return { rebuilt: !!(v && v !== CODE_SCHEMA_VERSION) };
}

/** Creates or upgrades the memory store in place. Add numbered steps here; never drop user knowledge. */
export function migrateMemory(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  const v = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value || 0);
  if (v > MEMORY_SCHEMA_VERSION) throw new Error(`memory.db was written by a newer explain-it-back (schema ${v}); upgrade the package.`);
  db.exec(MEMORY_SCHEMA);
  // v1 -> v2: the observations table (created above by IF NOT EXISTS); nothing to move.
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(MEMORY_SCHEMA_VERSION));
}
