# Changelog

## 0.5.0-rc.0 (release candidate)

First public release candidate. Publish under the `next` tag; promote to `latest` after real-world use.

### Renamed
The project is now **toki** (package `toki`, command `toki`). The `explain` and `explain-it-back` commands still work. The npm name `toki` is already used by an unrelated package: choose a free name before publishing.

### Added
- **Investigate → fix → verify.** `explain investigate` ranks the likely cause of a failure from a recorded trace (no AI needed). `explain fix propose|show|apply|rollback` and `explain verify` apply a fix you approve and compare your test results before and after. The Traces view has a **Likely cause** panel and a **Propose a fix (AI)** flow with a diff, **Apply and run tests**, and **Roll back**.
- **AI consent.** Nothing is sent to an external AI provider until you approve it, per provider and scope (this question, this session, this project). Preview shows the redacted request. Revocation is immediate. A model on this machine needs no consent.
- **Data controls.** `explain data` lists what is stored in `.explain/`; `explain data delete <kind> --yes` removes it. Redacted markdown report export.
- Durable trace storage (`.explain/traces.db`) with retention limits and stale-evidence detection.
- Unified answer harness: runtime evidence cited as `[R#]`, a citation gate that removes invalid citations and unsupported runtime claims, controlled plain-language rules.
- Rust engine slice (JS/TS indexing) with packaged, checksum-verified binaries. A JavaScript implementation is used wherever the binary is missing, mismatched or fails.

### Security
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
