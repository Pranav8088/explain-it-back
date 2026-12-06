# Knowledge engine: architecture proposal

Status: **accepted, implemented in batches** (see "Delivery plan" at the end).
Scope: make Explain-It-Back keep its own persistent, evidence-grounded model of a repository, so that answers
come from retrieved evidence with visible provenance instead of from whatever an LLM makes of a pile of code.

The goal is **not** "no hallucinations". It is: evidence-grounded answers by default, unsupported claims detectable,
uncertainty and gaps visible, and no generated text trusted until its evidence has been checked.

---

## 1. What exists today (inspected before designing)

| Area | Today | Where |
|---|---|---|
| Indexing | One full scan per run. Regex extraction (12+ languages): symbols with body ranges and doc comments, imports, HTTP routes (20+ frameworks), client HTTP calls, UI strings/ids/handlers, markdown sections, git history per file. Secrets redacted. Capped at `--max-files 5000`. | `src/indexer/build.js`, `extract.js`, `languages.js` |
| Graph | Implicit: `calls: [from, to][]`, `files[].imports`, `routes[].handler`, `clientCalls[].route`. **No provenance on edges.** Call resolution: same file → imported file → *"if there are at most 2 candidates, take the first"*, i.e. an arbitrary guess stored as fact. | `build.js:193-208` |
| Graphify | Optional merge of a tree-sitter `graph.json`: confirms/adds symbols, adds call edges (**the EXTRACTED tag is dropped when merged into `calls`**), keeps rationale comments and other relations with their confidence, communities for the overview. Graphify also keeps a per-file `ast_hash` manifest and cache. | `src/indexer/graphify.js` |
| Vectors / embeddings | **None.** | — |
| Storage | One `.explain/index.json`, written in place (`writeFileSync`), so an interrupted write leaves a truncated file (the server keeps its last good copy, the CLI fails). Whole index held in memory. `JSON.stringify` has a ~512 MB string limit, so very large repos cannot be serialised at all. | `cli/commands.js:39-40` |
| Retrieval | In-memory BM25 over symbols/docs/routes, element location (id, test id, label, nearby headings), BFS over calls and client→route hops, ADR/doc selection, git history, optional static bug signals. Budget is in characters (28k). | `src/retrieve.js` |
| Answer handling | LLM answer returned as-is. No record of questions, no citation check, no staleness, no reuse. | `server/explain-server.js` |
| Change handling | `explain doctor` warns when the index is N commits behind HEAD. Otherwise a full re-run. | `cli/commands.js:432-436` |

What we keep: the extractors (they are good, broad and dependency-free), element location, the route/client
matching rules, Graphify as an optional precise source, the safety model (user mode never sees code, dev token,
redaction), the zero-runtime-dependency promise and every existing API.

## 2. Gaps against the requirements

1. Edges carry no provenance/confidence; one rule fabricates certainty (the "first of 2 candidates" pick).
2. No persistent store: every run is a full rebuild; nothing survives except a JSON snapshot.
3. No incremental indexing, no rename/delete awareness, no atomic publish.
4. No semantic retrieval layer; lexical only.
5. No question memory, no evidence pinning, so an old answer cannot be detected as stale.
6. No coverage model: a flow explanation that silently misses the route or the database looks the same as a complete one.
7. Token budgeting is character-based and not model-aware; small local models get the same 28k-char package.
8. Unindexed files are invisible (skipped silently: size, binary, minified, cap, secrets).

## 3. Proposed architecture

```
question ─▶ query analysis (intent, identifiers, routes, concepts)
              │
              ▼
   ┌──────────── hybrid retrieval (deterministic, no LLM) ────────────┐
   │ exact symbol / identifier   SQLite indexes                        │
   │ lexical (BM25)              SQLite FTS5 over code/doc chunks      │
   │ vector similarity           pluggable store, local embedder       │
   │ screen element / page URL   UI facts → TRIGGERS edges             │
   │ previously verified Q&A     memory store, only if evidence fresh  │
   └────────── reciprocal-rank fusion ─▶ seeds ──────────────────────┘
              │
              ▼
   graph expansion: TRIGGERS → CALLS → REQUESTS → ROUTES_TO → QUERIES/MODIFIES (+ HANDLES middleware,
   backward walk to entry points), each hop carrying provenance + confidence
              │
              ▼
   evidence & coverage validator: stages verified / inferred / missing / unresolved / not applicable,
   ambiguous edges, unindexed files, stale Graphify facts, budget omissions
              │
              ▼
   token-budgeted evidence package (E1..En, compact for small models) ─▶ LLM (Claude / OpenAI / local)
              │
              ▼
   citation validation (path:line and [E#] against the package and the current code)
              │
              ▼
   answer + citations + deterministic confidence + coverage + gaps ─▶ memory store (unverified)
                                                                 └─ promoted to verified only when a
                                                                    developer confirms AND citations are valid
                                                                    AND every pinned evidence hash is current
```

### 3.1 Storage: SQLite via Node's built-in `node:sqlite` (zero new dependencies)

| Option | Verdict |
|---|---|
| Keep JSON | Cannot be incremental, cannot be atomic cheaply, hits the V8 string limit on large repos. Rejected as the primary store; still written for backward compatibility. |
| `better-sqlite3` | Native addon: install failures on Windows/ARM without build tools, ~10 MB. Rejected. |
| A vector DB (Chroma, Qdrant, LanceDB, pgvector) | A second service or a heavy native dependency for a few hundred thousand vectors. Rejected; reachable later through the vector-store adapter. |
| **`node:sqlite` (built into Node ≥ 22.5)** | Zero install, transactions (atomic publish), WAL (readers never blocked), FTS5 (verified available: SQLite 3.50 in Node 22.21), B-tree indexes for graph walks. **Chosen.** |

Trade-off: `node:sqlite` is still flagged experimental in Node 22 (we silence only its one warning) and needs
Node ≥ 22.5. On Node 20 the knowledge engine reports itself unavailable and everything falls back to the existing
JSON index, so nothing breaks. All SQL lives in two store classes, so another backend can be added without touching
retrieval.

Two database files in `.explain/` (already git-ignored):

- **`knowledge.db`** — the code graph, chunks, FTS, vectors. Derived data: always rebuildable.
- **`memory.db`** — questions, answers, pinned evidence, verification. **Not** derived: survives `--full` rebuilds
  and schema changes of the code store. Separate file also means the server's writes (questions) never wait on the
  indexer's long write transaction.

### 3.2 Code graph schema (`knowledge.db`)

```
meta(key PK, value)                         schema_version, repo_id, current_generation, embedder
generations(id PK, status, started_at, finished_at, git_head, mode, stats JSON)
files(path PK, hash, size, mtime_ms, lang, lines, gen)
skipped_files(path PK, reason, size)        too large, binary, minified, secret, unsupported, over cap
entities(id PK, kind, name, qname, file, start_line, end_line, lang, signature, doc,
         parent_id, content_hash, roles JSON, provenance, gen, data JSON)
edges(id PK, src, dst NULL, type, dst_name, status, provenance, confidence,
      origin_file, line, candidates JSON, gen, data JSON)
ui_facts(file, line, text, how)             visible text / ids / test ids, for screen-element lookup
chunks(id PK, entity_id, file, start_line, end_line, kind, text, terms, content_hash, lang, gen)
chunks_fts  (FTS5: name, path, terms)       identifier-aware terms (createSubscription → create subscription)
vectors(chunk_id PK, model, content_hash, vec BLOB int8+scale)
embedding_cache(model, content_hash, vec)   PK(model, content_hash): unchanged or moved text is never re-embedded
```

**Entity ids are stable**: `sym:<file>#<Class.method>` (with `~2` for same-name siblings), not line numbers, so an
edit at the top of a file does not change the identity of everything below it.

**Entity kinds**: repository, directory, file, class, function, method, interface, type, variable, component,
ui_event, route, middleware/service/data-access as *roles* on code entities (a function can be both), db_table,
db_procedure, config, dependency, test, doc (documentation section), external (integration).

**Edge types**: CONTAINS, IMPORTS, CALLS, IMPLEMENTS, EXTENDS, RENDERS, HANDLES (middleware → route), TRIGGERS
(ui event → handler), REQUESTS (code → route), ROUTES_TO (route → handler), USES (file → dependency/integration),
QUERIES, MODIFIES, TESTS, DOCUMENTS.

**Provenance** (never collapsed; shown to the LLM and the user):

| provenance | meaning | default confidence | shown as |
|---|---|---|---|
| `extracted` | read directly from syntax at the cited line (definition, same-file call, literal route string, relative import) | 0.95 | verified |
| `import-resolved` | target found through the file's import statements | 0.9 | verified |
| `framework-rule` | router registration, exact method+URL match, file-based routing | 0.85 | verified |
| `framework-rule-partial` | suffix URL match (router mounted under a prefix), unknown HTTP method | 0.6 | inferred |
| `unique-symbol` | the only definition with that name in the repo, no import proves it | 0.65 | inferred |
| `heuristic` | naming/path conventions (e.g. `db/` ⇒ data access), inline handler attribution | 0.4 | inferred |
| `graphify-extracted` / `graphify-inferred` | imported from Graphify with its own tag and score | 1.0 / score | verified / inferred |
| `unresolved` | no target, or several candidates (`status = ambiguous`, candidates listed) | 0 | unresolved |

The current "first of two candidates" rule becomes `status = ambiguous` with both candidates recorded.

### 3.3 Incremental indexing and maintenance

1. **Scan**: list files (git-aware, as today); fast path on `size + mtime`, otherwise SHA-256 of the content.
2. **Diff** against `files`: added, changed, deleted; a deleted path and an added path with the same hash is a
   **rename** (recorded; its embeddings are reused through the content-addressed cache).
3. **Extract** only added/changed files with the existing extractors → entities, local edges, *references*
   (call names, import specs, client URLs, extends/implements names, JSX component names, SQL table names).
4. **Apply in one transaction**: delete everything whose `origin_file` is changed/deleted, insert the new facts.
5. **Re-resolve only what can have changed**: references from changed files; references (anywhere) whose target
   name was defined or removed in the changed files; import references affected by the file set changing; client
   requests when the route table changed.
6. **Chunks + FTS** for changed files; **description chunks** (who calls / is called / routes) only for entities whose
   edges changed. Embeddings: only chunks whose `content_hash` is not in `embedding_cache`.
7. **Publish**: set `current_generation` and the generation's stats, then `COMMIT`. A crash or error anywhere before
   the commit rolls everything back: readers keep seeing the previous generation (WAL snapshot), and the abandoned
   generation is marked `failed` on the next run. `--full` runs the same pipeline with every file treated as changed.
8. **Stale Graphify facts**: a file modified after `graph.json` was written does not get Graphify edges; the report
   says so and suggests `graphify update`.
9. **`--watch`**: debounced `fs.watch` → incremental build.

### 3.4 Vector layer

- Chunks: one per function/method (long ones split with overlap), class outlines, uncovered module-level code,
  doc sections, config files, routes, and **description chunks** that put discovered relationships into words
  ("createSubscription is called by subscribeRoute, calls insertSubscription, writes subscriptions").
  Questions and verified answers are embedded in the memory store.
- Metadata per vector: repo id, generation, file, symbol, kind, lines, language, content hash, entity id,
  provenance, timestamp (joined from `chunks`/`entities`, not duplicated).
- **Default embedder: local, deterministic, offline**: signed feature hashing of identifier sub-tokens, character
  trigrams and a small code-concept lexicon (login ≈ sign in ≈ authenticate ≈ session…), 256 dims, int8.
  Honest label: it is lexical-semantic, not a neural model. It never needs a key and never leaves the machine.
- **Optional neural embeddings** through any OpenAI-compatible `/embeddings` endpoint: Ollama
  (`nomic-embed-text`, local and private), LM Studio, OpenAI. Only used when explicitly configured
  (`EXPLAIN_EMBEDDINGS=openai`, `EXPLAIN_EMBED_BASE_URL`, `EXPLAIN_EMBED_MODEL`), since it sends code to that endpoint.
  On failure the build falls back to the local embedder and says so.
- **Vector store adapter** (`upsert / remove / search`): built-in flat store in SQLite (in-memory matrix per
  generation, cosine). Above ~150k chunks it switches to re-ranking the lexical + graph candidates instead of a
  full scan. An external ANN store can implement the same three methods.
- Vectors are one ranking signal among six; they never decide an answer on their own.

### 3.5 Question knowledge graph (`memory.db`)

```
questions(id PK, text, normalized, intent, lens, element_key, repo_id, created_at, last_asked_at, times_asked)
answers(id PK, question_id, generation, git_head, text, status, citation_status, confidence, confidence_score,
        coverage JSON, gaps JSON, model, reused_from, created_at, verified_at, verified_by, stale_reason)
answer_evidence(answer_id, ref, entity_id, file, start_line, end_line, content_hash, role)   role: item | edge | cited
question_concepts(question_id, concept, entity_id)
question_vectors(question_id PK, model, vec)
```

- `status`: `unverified` (every new LLM answer) → `verified` (developer confirmed **and** citations valid **and**
  all pinned evidence hashes current) / `rejected` / `stale` (pinned evidence changed or disappeared).
- **Reuse**: same normalized question + lens + screen element, `verified`, evidence still fresh → returned without an
  LLM call, labelled as reused. Similar (not identical) verified fresh answers are offered to the LLM as
  `<prior_verified_answer>`. Unverified, rejected or stale answers are never reused.
- Pinning by **content hash**, not by generation number, is what prevents an old but semantically similar answer from
  being served after the code changed, and keeps repository versions (branches, renames) from contaminating each other.

### 3.6 Coverage and gaps

For flow questions the validator reports each stage: UI entry, event handler, API request, backend route,
middleware, service, data access, response. A stage is **not applicable** when the repository has nothing of that
kind (no routes ⇒ no backend route stage; no UI files ⇒ no UI stages), so CLIs and libraries are not penalised.
Otherwise it is **verified**, **inferred**, **unresolved** (an ambiguous edge stops the path) or **missing**.
Gaps also list ambiguous edges on the path, unindexed files the path touches, stale Graphify facts and evidence
dropped for the token budget. Users can ask "what did you not find?", "which relationships are uncertain?",
"which files have not been indexed?", "what parts of this flow remain unexplained?" — answered deterministically
from the store, without an LLM (`explain knowledge …`, the widget's coverage panel, or the same questions in chat).

### 3.7 Small-model compatibility

- Context budget in **tokens**, per model: `EXPLAIN_CONTEXT_TOKENS`, else a profile (local OpenAI-compatible
  endpoints ⇒ 3,000 evidence tokens and the compact prompt; hosted models ⇒ 8,000).
- Packing order: path items in execution order with full code → remaining items as signatures only → omitted items
  listed in the gaps (never silently dropped).
- Evidence items are numbered (`E1…`), relationships are pre-computed and labelled verified/inferred/unresolved, so the
  model explains a graph instead of discovering one. Citations may be `path:line` or `[E3]`; both are validated.
- Confidence shown to the user is computed from coverage, edge provenance and citation validity, not self-reported
  by the model.

## 4. Migration and backward compatibility

- `explain index` keeps writing `.explain/index.json` (now atomically: temp file + rename) and additionally builds
  `knowledge.db` when `node:sqlite` is available. `--no-knowledge` skips it; `--full` forces a rebuild.
- `createExplainHandler({ index | indexPath })` behaves exactly as before. With a `knowledge.db` next to the index
  (or `knowledge:` passed in), developer-mode retrieval uses the engine and responses gain optional fields
  (`answerId`, `evidence: {confidence, coverage, gaps, citations, reused}`); existing fields are unchanged.
- `retrieveForDev` / `overviewContext` / `buildIndex` exports are unchanged.
- Schema versions are stored in both databases. The code store is rebuilt on a version change (derived data);
  the memory store is migrated in place.

## 5. Dependencies and performance

- New runtime dependencies: **none**. `node:sqlite` ships with Node ≥ 22.5.
- Unchanged files cost a `stat` on re-index. Changed files cost extraction + their own rows + targeted re-resolution.
  Embedding cost is proportional to *new content*, not to repository size.
- Memory: retrieval reads from SQLite with indexes; only the vector matrix is cached in memory (int8, ~260 bytes per
  chunk at 256 dims).
- Measured numbers (synthetic repos, this machine) are in `docs/architecture/knowledge-engine-eval.md`, produced by
  `npm run eval`.

## 6. Delivery plan (independently tested batches)

1. SQLite stores, schema, generations, atomic publish, interruption safety.
2. Knowledge graph builder: entities, references, provenance-aware resolution, incremental diff, renames, skipped files.
3. Graphify import with provenance and staleness.
4. Chunks, FTS5, local embedder, vector adapter, embedding cache.
5. Hybrid retrieval, graph paths, coverage, token-budgeted evidence package.
6. Question memory, citation validation, promotion, staleness, reuse, deterministic gap reports.
7. CLI, server and widget integration (backward compatible).
8. Design-system refactor of the widget (separate audit: `docs/css-audit.md`).
9. Evaluation harness (precision, recall, graph coverage, citation validation), docs.
