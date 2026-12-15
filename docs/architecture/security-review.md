# Security and privacy review (Phase 11)

Scope: everything added or changed in this work. Method: reading the code paths and writing tests that attack them. A test existing is not a claim of completeness. **No external penetration test was done.**

| Area | State | Evidence |
|---|---|---|
| Localhost / DNS rebinding | Every route that reads code, traces or source needs access: a token, or `open` mode which requires a loopback Host and refuses proxy headers. The new `trace/*` and `source` routes use the same check. | `server-security`, `trace-source` (foreign Host refused), `trace-e2e` (ingest refused for foreign Host) |
| Authentication | Constant-time token compare, wrong tokens rate-limited (unchanged). User mode removed: no anonymous tier remains. | `server-security`, `server`, `knowledge-server` |
| Credential separation | The browser holds only the developer token (this tab's sessionStorage, never localStorage); AI keys stay on the server and are never stored in the browser (unsafe direct mode keeps one in memory only). The recorder token is only sent to the configured ingest URL. | `widget` e2e, `devmode` e2e |
| Request validation | JSON only, size caps (200 kB questions, 2 MB ingest), batch cap 2,000 events, per-trace cap 5,000, strict span schema, unknown fields dropped, provenance forced to `observed`. | `trace-core`, `trace-e2e`, `trace-store` |
| Static file / source exposure | The `source` route serves only indexed files, never secret files or `node_modules`, refuses traversal, absolute paths, drive letters, NUL and symlink escapes; text is redacted; stale files flagged. | `trace-source` (13 attack cases) |
| Engine path handling | `index.parse` confines every path to the root after resolving symlinks; secret-looking names are never opened; binary and oversized files skipped with a reason. | `engine-parse` |
| Runtime payload leakage | No argument or return values by default. `detailed` records shapes only. `values` is explicit opt-in and scrubs secrets, tokens, emails and long numbers, and keys that look sensitive are never shown. The server re-scrubs everything it receives. Query strings are never recorded; path ids and tokens are masked. | `trace-core`, `trace-e2e` (password never leaves the app process), `workspace` e2e (typed email absent from storage) |
| Trust of external trace ids | An inbound `traceparent` is believed only from a loopback peer with no proxy header; otherwise a fresh trace is used. Trace ids are only sent to this machine or listed hosts. | `trace-node`, `trace-e2e` |
| Trace retention | Bounded in memory; on disk: 14 days, 2,000 traces, 500,000 spans by default, configurable by environment; "Clear" in the UI; database file mode 600 where the OS supports it. `.explain/` is git-ignored. | `trace-store` |
| Database safety | One transaction per batch; integrity check on open; corrupt or newer databases are moved aside, never deleted or misread; migrations tested. | `trace-store` |
| Engine process | Runs as the user, no network access of its own, reads only under the given root, logs to stderr only, one bad request cannot crash it (panic isolation, bounded lines). A packaged binary is only run if its SHA-256 matches the release manifest. | `engine-protocol`, `engine-client` |
| Command execution | `explain trace` runs the command the developer typed, with `NODE_OPTIONS` extended by one `--import`. Instrumentation rewrites project source in memory only; files on disk are never modified. | `trace-instrument`, clean-install |
| Cross-origin | Unchanged: an explicit `--cors` origin; JSON content type required so other sites cannot drive the API with simple requests. | `server-security` |
| AI output | The gate removes invented citations, unsupported runtime claims and credential-like text before anything is shown; notes are code-written. | `harness`, `harness-e2e` |

## Remaining risks (not fixed)
- **Recorded data is sensitive by nature** (route names, file paths, error messages, timings). It is access-controlled and bounded, but anyone with the developer token can read it.
- **Open mode trusts the local machine.** Another local user or process on the same machine can call it. Use a token on shared machines.
- **Instrumented code runs inside your app**; a bug in the transform could change behaviour. Mitigated by refusing any output that does not parse, line-preserving edits, and a differential test over about 530 functions, but not proven in general.
- **The recorder cannot see inside libraries** and sends spans over plain HTTP to localhost.
- **The `values` capture level** relies on pattern-based scrubbing; an unusual secret format can slip through. Keep it off in shared environments.
- **Heuristic claim detection** in the gate is English-only and can miss a false statement phrased unusually.
- **Browser recorder** patches `fetch`/XHR only while armed; a page that replaces `fetch` during recording could interfere (it only restores its own wrapper).
- Engine binaries are only built and verified for Windows x64 here.

## Release-candidate additions (0.5.0-rc.0)
| Area | State | Evidence |
|---|---|---|
| Fix application | Paths validated (relative, no `.git`/`node_modules`/`.explain`, no secret or lock files), symlink escape refused, secret-looking text refused, hash check against the previewed file, atomic write, all-or-nothing, backup before write, rollback refuses a file edited later. Needs `confirm: true`. | `investigate.test.mjs` |
| Test execution | Command is `npm test` from package.json only (never from a request). Developer access + `confirm` required. Output redacted and capped; timeout and cancel kill the process tree. `NODE_TEST_CONTEXT` is removed so a nested run cannot report a false pass. | `investigate.test.mjs` |
| AI fix proposal | Goes through the same consent gate and redaction as questions; preview sends nothing; a proposal is validated against real files, so an invented anchor or a secret/path-escape edit changes nothing. | `investigate.test.mjs`, `investigate.e2e.mjs` |
| Masking gaps found and fixed | Cookie in code (`headers["cookie"] = "…"`), DSN with empty user (`redis://:pw@host`), Slack webhook URL. | `redaction.test.mjs` |
| Data controls | `explain data` inventory, per-kind delete with confirmation, redacted report export. | `investigate.test.mjs` |
Remaining: verification executes project code with the user's permissions (by design); backups are verbatim copies of changed files.
