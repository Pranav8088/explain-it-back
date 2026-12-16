# Changelog

## Unreleased

### Fixed
- **"Failed to fetch" on every question when used with `mikiwame start` in front of Next.js dev.** The proxy presented your app with `Origin: http://127.0.0.1:<port>`. Next 16 answers a hot-reload WebSocket from that origin with a bare `Unauthorized`, so hot reload never connected, Next then reloaded the page, and the reload cancelled the question in flight. The proxy now addresses the app as `localhost:<port>`, as a browser does. Regression test included.
- A slow model is no longer cut off while it is still writing: for streamed answers the time limit applies to silence, not total time.

### Added
- **Streaming answers.** Answers appear as they are written (OpenAI-compatible and Anthropic providers). Errors are specific ("cannot reach the assistant server", "the connection dropped while the answer was being written") instead of a bare "Failed to fetch".
- **Click investigation.** The record button now traces a click and shows an investigation card: the real flow (click, frontend function, request, backend route, middleware, controller, service, database, response, what the page did next), a request timeline, and each request expandable to its URL, headers, body, response, duration and source locations. Every step says how it is known: Observed, Code says (static analysis, not proof it ran) or Not observed. Passwords, tokens, cookies, keys and personal data are redacted in the browser and again on the server before anything is stored.
- **Layered AI answers.** One answer that starts in plain English and goes deeper (simple explanation, how it works, technical details, why it is built this way), with each claim labelled `[runtime]`, `[code]` or `[inferred]`. Any step of the card can be asked about, and follow-ups keep the recorded interaction as context.
- A small sample sign-in app (middleware, controller, service, repository) at `test/fixtures/login-app/`, used only by the e2e test of the click investigation. It is a test fixture and not shipped.

### Changed
- Package contents: only `docs/architecture/knowledge-engine.md` is published from `docs/`; internal audit notes stay in the repository.

## 0.5.0-rc.0 (release candidate)

First public release candidate. Publish under the `next` tag; promote to `latest` after real-world use.

### Renamed
The project is now **mikiwame** (見極め, "to discern"): package `mikiwame`, command `mikiwame`. The short command `explain` still works.

### Added
- **`mikiwame start`**: one command. Indexes on first run, asks for an AI key once (optional), and serves your running app through a local proxy that adds the chat icon. No code changes, hot reload keeps working.
- **Investigate → fix → verify.** `mikiwame investigate` ranks the likely cause of a failure from a recorded trace (no AI needed). `mikiwame fix propose|show|apply|rollback` and `mikiwame verify` apply a fix you approve and compare your test results before and after. The Traces view has a **Likely cause** panel and a **Propose a fix (AI)** flow with a diff, **Apply and run tests**, and **Roll back**.
- **AI consent.** Nothing is sent to an external AI provider until you approve it, per provider and scope (this question, this session, this project). Preview shows the redacted request. Revocation is immediate. A model on this machine needs no consent.
- **Data controls.** `mikiwame data` lists what is stored in `.explain/`; `mikiwame data delete <kind> --yes` removes it. Redacted markdown report export.
- Durable trace storage (`.explain/traces.db`) with retention limits and stale-evidence detection.
- Unified answer harness: runtime evidence cited as `[R#]`, a citation gate that removes invalid citations and unsupported runtime claims, controlled plain-language rules.
- Rust engine slice (JS/TS indexing) with packaged, checksum-verified binaries. A JavaScript implementation is used wherever the binary is missing, mismatched or fails.

### Security
- A project `.env` can no longer redirect requests or start programs: only provider keys, provider/model and a local base URL are read from it; everything else is ignored and reported. (Before, a cloned repo's `.env` could set `OPENAI_BASE_URL`, `EXPLAIN_ENGINE_PATH` or `NODE_OPTIONS`.)
- Consent is stored in your home folder, not in the project, so a repository cannot pre-grant it.
- Browser-direct mode is off unless the page sets `unsafe-direct-browser`; the browser never stores an API key.
- Provider keys are no longer passed to the project's tests, the Rust engine or graphify.
- Remote embeddings need `EXPLAIN_EMBED_ALLOW_REMOTE=1`; the "local" check can no longer be fooled by `localhost.evil.com`.
- More secret masking: database passwords containing `@`, short quoted passwords, plain-word passwords in YAML/.env.
- The packaged engine is built with path remapping so it carries no builder's user name.
- Secret masking now also covers cookies held in code (`headers["cookie"] = "…"`), connection strings with an empty user (`redis://:pw@host`) and Slack webhook URLs.
- Fix application refuses: paths outside the project, symlinks leaving it, `.git`, `node_modules`, `.explain`, secret files, lock files, text that looks like a secret, and any file changed since the proposal.
- The test command is never taken from a network request.

### Known limitations
- A prebuilt engine binary is shipped for **Windows x64 only**. Linux and macOS use the JavaScript implementation (same results, slower on very large repositories).
- Execution recording supports Node.js and the browser. No Python, Java or Go recording yet.
- Verification runs `npm test`; other test runners need an `npm test` script.
- Pattern-based secret masking can miss unusual formats. Not a security certification; see SECURITY.md.
- Not yet run on Linux or macOS by the maintainers; CI jobs for them are written but unexecuted.

## 0.4.0
Developer-only workspace, knowledge graph, execution recording. See git history.
