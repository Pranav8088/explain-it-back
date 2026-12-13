# Repository audit: v0.4.0 → runtime-aware developer platform

Status: **Phase 1 deliverable (audit + roadmap). No production code changed.**
Date: 2026-12-14 · Branch: `release/0.4.0-validation` · Baseline: `npm test` 150 pass / 0 fail / 1 skipped;
`test/e2e/usability.e2e.mjs` 7/7 with the uncommitted saved-prompts work in `widget/`.

Rule used throughout: a feature is listed as working only where its execution path was read end to end or a
test exercises it. "Exists" is not "works".

---

## 1. Architecture map (as it is today)

```
                    ┌──────────────── widget/explain-widget.js (1300 lines, one custom element) ───────────────┐
browser page ──────▶│ chat panel · User/Dev modes · lenses · element picker · quiz · voice · saved prompts     │
                    │ widget/runtime.js: "Record a click" (fetch/XHR wrapper, 3 s) · "Map this screen"         │
                    └───────────────┬──────────────────────────────────────────────────────────────────────────┘
                                    │ JSON over HTTP (/explain/ask, /overview, /observe, /screen, /config …)
                    ┌───────────────▼─────────────── server/explain-server.js (472) ───────────────────────────┐
                    │ loopback + DNS-rebinding checks · dev token (constant time) · rate limit · 413 · static   │
                    └──────┬─────────────────────────────┬──────────────────────────────┬─────────────────────┘
                           │                             │                              │
        ┌──────────────────▼───────┐   ┌─────────────────▼─────────────────┐  ┌─────────▼──────────────────┐
        │ src/retrieve.js (432)    │   │ src/knowledge/* (≈2,900)          │  │ src/llm.js · provider.js   │
        │ JSON index, BM25, BFS    │   │ node:sqlite graph, provenance,     │  │ Anthropic/OpenAI/Gemini/   │
        │ user mode + Node 20 path │   │ FTS5, hash vectors, coverage,      │  │ OpenAI-compatible adapters │
        └──────────▲───────────────┘   │ citation validation, memory.db     │  │ prompts.js (lenses)        │
                   │                   └─────────────────▲─────────────────┘  └────────────────────────────┘
        ┌──────────┴─────────────────────────────────────┴───────┐
        │ src/indexer/* (1,115): regex extraction, 12+ languages │◀── cli/explain.js · commands.js · graph.js
        │ → .explain/index.json and .explain/knowledge.db        │     (init, index, serve, ask, bugs, doctor,
        └────────────────────────────────────────────────────────┘      knowledge …)
```

## 2. Subsystems

### 2.1 Indexer — `src/indexer/{build,extract,languages,graphify}.js`
- **Does:** regex extraction of symbols, imports, routes (20+ frameworks), client HTTP calls, UI strings/ids/handlers,
  docs, git history. Secret redaction at index time. Optional Graphify (tree-sitter) merge.
- **Defects:** regex, not a parser: nested/multi-line constructs, decorators and dynamic dispatch are missed or
  approximated. Graphify fills some gaps but is a Python side install.
- **Replacement candidate:** this is the strongest case for Rust (tree-sitter grammars compiled in, parallel parse).
  **Not justified yet by measurement** — see §4.

### 2.2 Knowledge engine — `src/knowledge/*`
- **Does (verified by tests):** SQLite store via `node:sqlite`, stable entity ids, edges with provenance
  (`extracted`, `import-resolved`, `framework-rule`, `unique-symbol`, `heuristic`, `unresolved`), ambiguous edges kept
  with candidates, incremental + atomic generations, FTS5, flow coverage per stage, citation validation
  (`valid | outside_evidence | invalid`), deterministic confidence, question memory with staleness.
- **Vectors:** `createHashEmbedder` is a hashed lexical embedder, honestly labelled as not neural. Flat scan
  (`vectors.js`, `maxScan 150_000`). Optional remote embedder.
- **Defects:** requires Node ≥ 22.5; Node 20 silently falls back to the older JSON path, so the product has two
  behaviours. Flat vector scan will not scale past ~10⁵ chunks.
- **Verdict:** this is good work and already implements most of brief Part 7. **Keep it.** The schema is the natural
  home for runtime traces (§3).

### 2.3 Duplicated functionality
| Duplicate | Where | Recommendation |
|---|---|---|
| Two retrieval stacks | `src/retrieve.js` vs `src/knowledge/retrieve.js` | Keep the knowledge one; reduce `retrieve.js` to the user-mode/Node 20 fallback, or drop Node 20. |
| Two Graphify mergers | `src/indexer/graphify.js` vs `src/knowledge/graphify.js` | One merger feeding the store. |
| Two index formats | `index.json` and `knowledge.db` | `knowledge.db` primary; `index.json` only if Node 20 stays supported. |

### 2.4 AI harness — `src/llm.js`, `src/provider.js`, `src/prompts.js`, `src/knowledge/validate.js`
- **Does:** provider-independent adapters (Anthropic, OpenAI, Gemini, any OpenAI-compatible incl. local), error
  classification, readiness probe, onboarding. Evidence package `E1..En` with token budget per model size. Post-answer
  citation check and computed confidence.
- **Against brief Part 8:** the "Evidence Intelligence Engine" largely exists (retrieval, graph traversal, coverage,
  citation validation, missing-evidence). Missing: (a) a **gate** — invalid citations are reported in the response,
  but the answer is still shown (to confirm in Phase 8 whether this is the right product choice); (b) any controlled
  language step; (c) runtime evidence as an input, because there is none (§3).

### 2.5 Server — `server/explain-server.js`, `server/static-files.js`
- **Security posture is good and tested** (`test/unit/server-security.test.mjs`, 367 lines): loopback Host check
  against DNS rebinding, proxy headers rejected for open dev mode, constant-time token compare, static handler refuses
  dot files / traversal / Windows aliases / the index and token files, 413 on oversized bodies, rate limit.
- **Gap:** no WebSocket/stream channel. Live trace streaming (Phase 5–6) will need SSE or WebSocket.

### 2.6 Widget — `widget/explain-widget.js`, `explain-widget.css`
- **Does:** a chat panel in shadow DOM. All features hang off one 1,300-line class.
- **Product defect (agrees with the brief):** the interface *is* the chat. Evidence is a collapsible under each
  message; there is no place to look at a trace, a source file or a request outside a chat bubble.
- **Interaction defects to fix in Phase 2:** to be enumerated with the e2e suite running; the existing tests cover
  Stop, New chat, Escape layering, composer lenses. Not yet audited: microphone recovery after permission denial,
  listener cleanup on `disconnectedCallback` for every `document` listener.
- **User vs Dev mode:** User mode is a real, documented, security-relevant capability ("never shows code", help docs
  only, `--no-source` index). Removing it is a product decision, not a cleanup. See decision D2.

### 2.7 "Runtime intelligence" — `widget/runtime.js`, `src/knowledge/runtime.js` — **the main finding**
What actually exists:
- After **one** click, the widget wraps `fetch`/`XMLHttpRequest` for **3 seconds** and keeps method, sanitized path,
  status and duration. The server matches each path to a route **by URL pattern** and stores it as an observation.
- That is the entire runtime layer. There is **no** function-level instrumentation, **no** backend instrumentation,
  **no** trace/span ids, **no** correlation between a browser request and server execution, **no** exceptions, no
  console errors, no source maps.
- Everything past the HTTP boundary in a "flow" answer (route → service → db) is **static graph**, correctly labelled
  verified/inferred by provenance. The code is honest about this ("recordings corroborate, never confirm"), but the
  product language ("trace the click") promises more than it observes.

So brief Parts 4–6 are not a refactor of existing code; they are new work.

### 2.8 Tests
151 unit tests (good coverage of server security, provenance, redaction, providers), 7 Playwright e2e files against
two demos, one retrieval eval with recall numbers. Demo shop is small (2 routes, in-memory store, no failure paths),
too small for the brief's Part 13 scenarios.

### 2.9 Packaging
Zero runtime dependencies, ~180 kB tarball, `files` whitelist (no `.env` leak). A built `explain-it-back-0.4.0.tgz`
sits in the repo root (git-ignored, harmless).

## 3. Proposed target, and what Rust is for

```
browser ── @explain/browser recorder ──┐  (W3C traceparent injected into the app's fetch/XHR)
                                       ├──▶ span events (NDJSON) ──▶ Node server ──▶ knowledge.db: traces, spans
Node app ── @explain/node recorder ────┘  (AsyncLocalStorage, http/route/fn wrappers,           │
            reads traceparent, emits spans with real file:line)                                 ▼
                                                              span ↔ entity correlation (file:line → entity id)
                                                              OBSERVED edges next to static edges
                                                                                                 ▼
                                               workspace UI: timeline · call tree · source · API · evidence
```

- **Evidence levels** map onto what already exists: `OBSERVED` = a span; `STATICALLY VERIFIED` = provenance
  `extracted/import-resolved/framework-rule`; `INFERRED` = `unique-symbol/heuristic/partial`; `UNKNOWN` = a coverage
  stage with nothing. A span never upgrades a static edge's provenance; it adds a separate `observed` record.
- **Recorder design:** wrapper-based instrumentation (route handlers, exported functions of chosen modules, `http`,
  `fetch`, a DB adapter), bounded ring buffer, async flush, sampling, allow-list redaction (values off by default:
  shapes/types/sizes only). No debugger pauses. `node:inspector` breakpoints only as an explicit, targeted action later.

## 4. Rust: recommendation

Measured today (`knowledge-engine-eval.md`, 3,000 synthetic files): full build **12.8 s**, incremental (30 files)
**0.5 s**, one retrieval **128 ms**. That is not a user-visible bottleneck at this size.

- **No Rust toolchain is installed on this machine** (`cargo`/`rustc` not found). Shipping prebuilt binaries means a
  CI cross-compile matrix and per-platform npm packages (`optionalDependencies`, the esbuild/biome pattern), with the
  Node fallback the brief already requires.
- **Recommendation:** do Rust where measurement shows a need, not first. Concretely: Phase 3 starts with a benchmark at
  30k and 100k files and a 100k-events/s span stream. If parsing (regex → tree-sitter accuracy) or span ingest is the
  limit, the engine starts there, behind the NDJSON protocol. Runtime tracing does **not** need Rust to exist: the
  recorders must live in the instrumented runtimes (browser JS, Node), not in Rust.

## 5. The 30 skills

Product runtime: **none**. They are coding-agent workflow packs for development time, not libraries the product
should load per request. None of them was fetched or audited here; doing so means cloning 30 third-party repos and
reading their licences, which I have not done. Recommendation: skip as a product concern; pick 2–3 for your own dev
workflow separately.

## 6. Roadmap (re-ordered by value; each phase ends with green unit + e2e)

| # | Phase | Deliverable | Acceptance |
|---|---|---|---|
| 1 | Audit | this document | reviewed |
| 2 | Span schema + Node recorder | `src/trace/` schema, ring buffer, redaction, AsyncLocalStorage, route + fn wrappers; demo shop instrumented; `traces`/`spans` tables in knowledge.db | real click on demo → spans from route to `db/store.js` with real file:line; redaction tests; overhead measured |
| 3 | Browser recorder + correlation | `traceparent` injection in the existing recorder; click → request → server spans joined by trace id | e2e: click "Subscribe" → one trace, browser + server spans, gaps listed |
| 4 | Workspace UI | developer workspace (timeline, call tree, source inspector, API, evidence panel) served by `explain serve`; widget becomes the in-page picker + launcher | every node clickable to real source; no node without evidence; e2e |
| 5 | Harness gate | runtime evidence in the package, gate on invalid citations, controlled-language rules + deterministic lint | tests for each gate rule |
| 6 | Benchmark → Rust decision | 30k/100k-file + event-stream benchmarks; Rust engine only where they show need | numbers in this folder |
| 7 | Replay, packaging, security review | trace replay (read-only), clean-install matrix, security pass on trace retention | CI matrix green |

## 7. Owner decisions (2026-12-14)
- **D1** Saved-prompts widget work: **committed** (`864b41c`) as the baseline.
- **D2** User mode: **remove.** Developer-only product. Removal covers the User/Dev switch, user-mode retrieval
  (`retrieveForUser`, `stripForUsers`), help-doc selection, `--no-source`, and their tests, done as one documented
  change, not silently.
- **D3** Order: **Rust engine first.** This replaces the order in §6. Phase 3 (Rust foundation) comes before the
  tracing phases. The benchmarks in §4 are still run, as the Rust engine's acceptance baseline rather than a gate on
  whether to start it.
- **D4** Workspace: **a larger in-page panel**, not a separate page. The panel needs a layout mode wide enough for
  timeline + source side by side (docked, resizable, full-height).

### Revised order
| # | Phase | Prerequisite |
|---|---|---|
| 2 | Remove User mode; stabilise widget; docked investigation panel shell | — |
| 3 | Rust engine foundation: crate, NDJSON protocol v1, health/version, Node client with timeout, cancel and JS fallback | Rust toolchain installed |
| 4 | Rust parsing/indexing (tree-sitter) writing the same `knowledge.db` schema; parity tests against the JS indexer | 3 |
| 5–6 | Node + browser recorders, correlation | 3 (span ingest goes through the engine) |
| 7+ | as in §6 | |
