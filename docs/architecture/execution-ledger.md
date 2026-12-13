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
| 3 Rust foundation | BLOCKED on toolchain install (see Blockers) |
| 4 Rust indexing | not started (needs 3) |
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

## Blockers
- **Rust toolchain missing.** Needs `rustup` (stable) and, on Windows, MSVC build tools. Install attempt is the first step of Phase 3.

## Next exact action
Commit 2a. Then Phase 2b (docked, resizable workspace shell with real panels only), then Phase 3 toolchain install.
