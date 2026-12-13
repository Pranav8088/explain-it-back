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
| 2 Remove User mode | 2a COMPLETE (below). 2b docked workspace: NOT STARTED |
| 3 Rust foundation | COMPLETE for this machine (Windows x64). Linux/macOS: CI job added, NOT YET RUN |
| 4 Rust indexing | not started (3 is done) |
| 5 Runtime recorder | not started (does not need Rust; Node + browser) |
| 6 Browser to backend correlation | not started (needs 5) |
| 7 Trace storage | not started |
| 8 Unified harness | not started |
| 9 Debugger UI | not started |
| 10 Skills evaluation | not started |
| 11 Security | not started (new routes get tests as they land) |
| 12 Performance | not started |
| 13 Packaging | not started |
| 14 Acceptance | not started |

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

## Blockers
- None for Rust on this machine. The engine has only been built and run on Windows x64.

## Next exact action
Commit Phase 3. Then Phase 4 (Rust indexing, JS/TS first, parity tests against the JS indexer), or Phase 2b workspace UI. Order: 4 first, because 2b's panels need real data.
