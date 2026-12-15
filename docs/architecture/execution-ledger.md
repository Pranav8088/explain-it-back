# Execution ledger

Single source of truth for the autonomous transformation. Updated after every verified step.
Branch: `release/0.4.0-validation`. No pushes, no publishing. Owner decisions are final (see the mission text).

## Baseline (verified 2026-12-14)
- Git: clean apart from the audit doc; HEAD `864b41c` (saved prompts, already committed).
- `npm test`: 150 pass / 0 fail / 1 skipped. Usability e2e 7/7. Original audit confirmed accurate.
- Toolchain: node 22.21, npm 11.7, Playwright Chromium present. **No Rust (`cargo`/`rustc` absent).**

## Phase status
| Phase | Status |
|---|---|
| 1 Audit + baseline | COMPLETE (`audit-0.4.md`, this ledger) |
| 2 Remove User mode | 2a COMPLETE. 2b docked workspace: COMPLETE for Explain, Traces, Status. Not built: Data Flow, API Inspector, Architecture, Project Explorer, Debugger views (see Phase 9) |
| 3 Rust foundation | COMPLETE for this machine (Windows x64). Linux/macOS: CI job added, NOT YET RUN |
| 4 Rust indexing | PARTIAL: tree-sitter JS/TS/TSX symbols, imports, exports, call sites; streaming, cancellable, path-confined; parity tested. NOT the default path (only 1.2x-2.1x faster); no routes, UI facts, call resolution, incremental or knowledge.db writes |
| 5 Runtime recorder | Node side COMPLETE; browser side COMPLETE for click, fetch, XHR, errors and instrumented app JS (verified in real Chromium) |
| 6 Browser to backend correlation | COMPLETE for same-origin Node apps: browser click -> fetch -> server route -> service -> repository in ONE trace, verified in real Chromium |
| 7 Trace storage | COMPLETE for traces: durable SQLite (.explain/traces.db), retention, migrations, recovery, atomic batches, stale-evidence flag. NOT done: vector retrieval over runtime evidence; span<->knowledge-graph entity linking at read time (spans carry file:line; the source route returns the containing indexed symbol, the graph itself is not queried) |
| 8 Unified harness | COMPLETE for the specified gate; see Phase 8 below for what is and is not covered |
| 9 Debugger UI | PARTIAL: trace tree/detail/source/coverage/stale. Missing: call graph, data-flow, API inspector, success-vs-failure comparison, replay timeline, project explorer |
| 10 Skills evaluation | DONE as documentation (`skills-evaluation.md`); 5 of 30 verified by search, 25 explicitly unverified |
| 11 Security | self-review + tests done (`security-review.md`); no independent review |
| 12 Performance | PARTIAL: measured (`benchmarks.md`); one real optimisation (SQLite ingest 5.7x) |
| 13 Packaging | PARTIAL: engine packaged with checksum manifest, clean install from the real tarball verified on Windows x64; Linux/macOS CI jobs written, never run; NOT published |
| 14 Acceptance | PARTIAL: see gap-matrix.md. 270 unit + 8 browser suites + clean install pass; fix/test/verify loop, consent gate, hidden-bug demo missing |

## Phase 2a: User mode removed (verified)
Removed: `retrieveForUser`, `stripForUsers`, `userSystemPrompt`, help-doc allowlist (`DEFAULT_HELP_DOCS`, `globToRegExp`,
`loadConfig`, `explain.config.json` `helpDocs`), `--no-source`, `--help-docs`, `includeSource`, `docFilter`, the widget
User/Dev switch, the `mode` request field, `modes`/`devUnlocked` in `/config`. `INDEX_VERSION` 3 -> 4.
Changed: every route that reads the repo now requires access (token, or localhost open). `/config` returns `{access, unlocked}`.
Widget: locked state when not unlocked (no tools, no model call); page-only direct mode (no server) is kept.
Direct mode kept deliberately: it is a connection type (own API key, visible page only), not a user mode.
Tests: `user-mode.test.mjs` deleted; its still-valid prompt-injection tests moved to `prompt-safety.test.mjs`;
server tests now default to `dev: 'open'`; unauthenticated and foreign-host requests assert 403 and zero model calls.
Results: unit 140 pass / 0 fail / 1 skipped; e2e widget 7, devmode 8, knowledge 7, runtime 4, phase2 (all), composer 8, usability 7: all pass.

## Phase 3: Rust engine foundation (verified on Windows x64)
Toolchain: rustup-init downloaded from win.rustup.rs, SHA-256 matched rust-lang's published checksum; stable 1.100.1 (msvc), user-level.
Workspace `engine/`: `eib-protocol` (wire types, parse, bounded errors), `eib-engine` (dispatch, threads, cancel, drain, panic guard),
`explain-engine` (binary). The planned crates indexer/graph/trace/evidence/retrieval do not exist yet: they are added when their phase needs them.
Protocol v1: NDJSON, `{v,id,method,params}` -> `{v,id,ok,result|error{code,message,retryable}}`, progress events, 16 MiB line limit.
Methods: hello (version/capability handshake), health, cancel, shutdown (graceful, grace period then cancel). `diag.sleep`/`diag.panic`
exist only with EXPLAIN_ENGINE_DIAGNOSTICS=1 (used to test timeouts, cancel, progress and panic isolation on the real process).
Node: `src/engine/{binary,client,index}.js`: binary resolution (env off / env path / packaged `engine/bin/<plat>-<arch>/` / dev build), handshake and
compatibility (protocol 1, min engine 0.1.0), timeouts that also cancel in the engine, AbortSignal, progress, crash detection, restart budget
(3/min then "unavailable"), graceful stop, `runWithFallback` (JS path with `via` and `fallbackReason`; cancellation and engine-reported errors are not hidden).
Surfaced in `/config` (unlocked callers only) and `explain doctor`.
Design decision for Phase 4: the engine returns extracted facts; Node writes them into the existing knowledge.db in one transaction. One SQLite writer,
one schema, atomic publish stays where it is already tested. The engine never opens knowledge.db in this design.
Results: cargo test 8 pass; `npm test` 168 pass / 0 fail / 1 skipped (engine-protocol 11, engine-client 14, engine-status 3 are new).
Not verified: CI engine job on Linux/macOS (cannot run here); Node 20 and 24 with the engine tests.
Not done in Phase 3: the engine does no code intelligence yet.

## Phase 5 (Node side): execution recorder (verified)
`src/trace/`: ids (W3C), ring (bounded, drop-oldest), redact (capture levels off/basic/detailed/values; shapes by default; secrets and PII scrubbed),
schema (strict validation, provenance forced to "observed"), recorder (spans, AsyncLocalStorage context, sampling, async batched flush, failing sink never
reaches the app), instrument (source transform: wraps function bodies so each call is a span with the real file:line; same-line insertion so no line moves;
refuses any file whose output does not parse; preserves 'use strict'; skips generators, constructors, empty bodies, anonymous inline callbacks, and says so),
node (http/https server spans, fetch + http.request client spans, trace id only sent to this machine or listed hosts, uncaughtExceptionMonitor, inspector logpoints
that never pause), loader (ESM hook thread), install/register (`node --import explain-it-back/trace`), sink, store (in-memory, bounded, idempotent).
Server: POST trace/ingest, GET trace/list, trace/get, trace/coverage, POST trace/clear; same access rule as the code; own rate limit; 2 MB body cap.
CLI: `explain trace [--level ...] -- <command>`.
Trust rule: an inbound traceparent is only believed from a loopback peer with no proxy header; anyone else gets a fresh trace.
Verified with real processes: test/fixtures/trace-app (CJS + one ESM module) started with the preload, real HTTP, spans over HTTP to the real server:
 browser-style request joins one trace through route, service and repository; observed file:line equals the static index for every function span;
 validation failure shows the service was NOT reached; exception shows the throwing line; generator is reported as not instrumented; 20 concurrent requests
 give 20 clean traces; forwarded/remote callers cannot choose a trace id; secrets and emails never reach the store at any level.
Differential check: the whole existing unit suite, run with every project file instrumented at level "detailed" (about 530 functions), passes except
trace-node.test.mjs, which by design cannot install tracing twice. Evidence that the transform preserves behaviour at scale.
Results: `npm test` 210 pass / 0 fail / 1 skipped (trace-core 15, trace-instrument 9, trace-node 6, trace-e2e 12 new).
Known limits (not hidden): Node only; JavaScript only (no TypeScript source, no JSX); libraries in node_modules are not instrumented; database drivers are not
instrumented (DB work appears as the spans of the data-access functions); a hard kill loses the last unflushed batch (<= 250 ms); unhandledRejection is not
observed (listening would change Node's behaviour); the browser has no async context, see the browser design notes below when implemented.
Not measured yet: recording overhead (Phase 12).

## Phase 2b + browser recorder + Traces workspace (verified in real Chromium)
widget/trace.js (browser recorder: armed per click, restores everything, no bodies/headers/typed values, traceparent to same origin only, honest parentKnown),
widget/workspace.js (Traces and Status views, DOM built with textContent only), docked resizable panel (drag, keyboard, persisted, optional push-the-page),
tabs with arrow-key navigation, trace filter, tree with waterfall and keyboard navigation, step detail with parent/child links, exception throw site,
source window from the new `source` route (indexed files only, secrets never, symlink escape refused, redacted, stale detection, containing indexed symbol for the
static cross-check), coverage/gap disclosure, Status from /config + trace stats. Fixes found by tests: Clear wiped instrumentation manifests; list search only saw the root name.
demo: `npm run demo:traced` (backend instrumented by the preload, frontend JS served instrumented).
Results: `npm test` 216 pass / 0 fail / 1 skipped; all 8 e2e suites pass (widget 7, devmode 8, knowledge 7, runtime 4, phase2, composer 8, usability 7, workspace 13).
Known gaps: `explain serve --static` does not yet instrument the user's own frontend JS (only the demo does); no project explorer, data-flow, API inspector,
architecture or debugger views yet; light/dark tokens reused, no visual regression tests; mobile layout (bottom sheet) not browser-tested.

## Phase 7: durable trace storage (verified)
`src/trace/sqlite-store.js` (traces.db: traces, spans, manifests; WAL; one transaction per batch; quick_check on open; corrupt or newer-schema file moved aside
with a timestamp, never deleted, and reported; retention by age / trace count / total spans, env EXPLAIN_TRACE_RETENTION_DAYS / _MAX_SPANS / _MAX_TRACES; file mode 600 where
supported), `src/trace/open.js` (durable next to the index, memory fallback with a warning). Why a separate file from knowledge.db: the graph is derived and rebuildable;
recordings are not. Stale evidence: each span stores the file's content hash at recording time; when the index is rebuilt and the file differs, the span is reported stale
(API: span.stale, trace.staleSpans; UI: marker and warning). The same behavioural contract is run against both stores. Server closes the DB on shutdown.
Also fixed: openDatabase leaked a handle when a file was not a database (broke moving it aside on Windows).
Results: `npm test` 234 pass / 0 fail / 1 skipped (trace-store 18 new). workspace e2e 13/13.
Not done: no vector/semantic index over traces (vector retrieval stays on the code and docs, as the design says: vectors never prove execution).

## Phase 8: unified harness (verified)
`src/harness/`: classify (deterministic query understanding), runtime-evidence (picks the relevant recording or the one pinned in the workspace; cites steps as [R#];
four-state comparison of the static path with what ran; bounded to 40 citable steps keeping failures, requests and the slowest; stale and gap notes), language (the rule set,
and a linter for L1 length, L2 passive, L3 vague words, L6 contractions, L7 term mixing), gate (violations: invalid_citation, unknown_runtime_ref, unsupported_runtime_claim,
runtime_number_mismatch, contradicts_recording, unsupported_absence, secret; warnings: outside_evidence, unverified_identifier; ONE repair attempt, then removal, then an
evidence-only summary; notes are code-written and any the model writes are stripped), index (createHarness). One pipeline: KnowledgeEngine.answer gets harness + traceId hooks,
the server's JSON-index path and the CLI index path use the same harness. Answers that used a recording are never stored as reusable knowledge; questions about what happened
skip remembered answers. Confidence is capped at "medium" when the gate had to repair or remove. UI: the evidence panel shows the gate verdict, language percentage and a button
that opens the trace the answer was based on. Old tests that encoded "invented citations stay visible" were updated deliberately: the gate now removes them.
Verified with real components: real instrumented app + real recorder + real knowledge engine + real server, only the model scripted (so it can lie).
Results: `npm test` 261 pass / 0 fail / 1 skipped (harness 20, harness-e2e 6 new... counts include the absence-claims test); all 8 e2e suites pass.
Honest limits: runtime-claim detection is heuristic (English, past-tense verbs); it can remove a true static sentence phrased in the past tense; it cannot judge whether an
explanation is correct, only whether its factual claims are supported; the language linter is English-only and light (passive detection is pattern-based); "ASD-STE100" is
not claimed, the rules are inspired by it; the repair costs one extra model call when it triggers; unverified identifiers are warnings, not removals (library APIs are a
known false-positive source). Not done: a model-based second reviewer, per-provider tuning, contradiction detection between two different answers.

## Final state (2026-12-14)
Unit 270 pass / 0 fail / 1 skipped. Browser suites all pass (widget 7, devmode 8, knowledge 7, runtime 4, phase2, composer 8, usability 7, workspace 13). cargo 13 tests pass. Clean install from the tarball passes. Nothing pushed, nothing published. See `gap-matrix.md` for what the new product direction still requires.

## Blockers
- None for Rust on this machine. The engine has only been built and run on Windows x64.

## Next exact action
Commit. Then Phase 4 (a Rust slice with measured parity), 9 remaining views, 10 skills evaluation (documented), 11 security review (documented + tests), 12 benchmarks, 13 packaging, 14 final acceptance. (Phase 8 (unified harness: runtime evidence into answers, citation gate, controlled language), Phase 4 (Rust indexing), 9 remaining views, 10-14 (Rust indexing, JS/TS first, parity tests against the JS indexer), or Phase 2b workspace UI. Order: 4 first, because 2b's panels need real data.

## Release candidate 0.5.0-rc.0 (2026-12-15)
Added `src/investigate/{suspects,fix,verify,data,propose}.js`, server routes (`investigate/*`, `fix/*`, `tests/detect`, `data`, `data/delete`), CLI (`investigate`, `fix`, `verify`, `data`), the Likely cause / fix / verify panel in Traces, consent card reuse for fix proposals. Redaction gaps fixed (cookie in code, empty-user DSN, Slack webhook). Fixed a false-pass trap: a test run started inside another `node --test` inherits NODE_TEST_CONTEXT and reports success without running; it is now removed from the child environment.
README, CHANGELOG.md, SECURITY.md written; version 0.5.0-rc.0 (package.json and lock edited by hand; `npm version` not run). Nothing pushed or published.
