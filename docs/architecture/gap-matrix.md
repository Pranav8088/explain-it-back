# Gap matrix against the product north star (2026-12-14)

Status words: **VERIFIED** (implemented and tested in this repo), **PARTIAL**, **MISSING**, **BLOCKED** (needs tooling or access I do not have), **ARCH** (needs an architecture change first).

| North-star requirement | Status | What exists / what is missing |
|---|---|---|
| Works with no API key, offline | **PARTIAL** | Verified without AI: indexing, call/route/frontend-API mapping, knowledge graph, recording, trace view, source inspector, stale detection, gap reports, evidence-only summary. Also verified: `explain investigate` and the Likely cause panel rank suspects from a trace with no model. |
| Source indexing, function map, API endpoints, frontend-to-backend | **VERIFIED** | JS regex indexer (many languages), knowledge graph with provenance, Rust tree-sitter slice (JS/TS only, not default). |
| Dependency graph, call hierarchy | **PARTIAL** | Static call edges with provenance exist; no graph visualisation view. |
| Static data-flow / control-flow | **MISSING** | Not started. |
| Runtime tracing, call trees, request correlation | **VERIFIED** (Node + browser) | Function-level spans with real file:line, browser-to-server joined traces, concurrent traces, async parentage. |
| Variable snapshots, conditional breakpoints | **PARTIAL** | Logpoints (never pause) capture chosen locals as shapes via the Node inspector, API only: no UI, no DAP. |
| Exception localisation | **VERIFIED** | Throw site file:line in traces; uncaught exceptions observed. |
| Executed vs not-executed path | **VERIFIED** | Four-state comparison (observed / instrumented but not run / not instrumented / unknown). |
| SQL/database mapping | **PARTIAL** | Data-access functions appear as spans; no driver-level SQL capture. |
| Language adapters / DAP | **MISSING / ARCH** | Only Node and browser. No adapter interface yet; DAP not investigated. |
| Test discovery and execution | **PARTIAL** | `npm test` from package.json only (detect, run, timeout, cancel, redacted output, before/after counts). No per-test discovery, no other runners. `investigate.test.mjs`. |
| Fix generation, before/after verification | **VERIFIED** (scoped) | AI proposal (consent-gated) or hand-written edits; preview, confirm, backup, atomic apply, rollback, auto-rollback on regression, before/after test comparison; UI + CLI + HTTP. Not done: generating a regression test. |
| Autonomous multi-step investigation, reports | **MISSING** | Not started. A report export of one trace + answer is not built either. |
| Trace replay | **PARTIAL** | Stored traces can be reopened and fed to the model read-only; no replay timeline, no success-vs-failure comparison. |
| Secret detection and masking | **VERIFIED** for index, prompts, traces, answers | Pattern-based; effectiveness not measured. |
| Header/cookie masking | **PARTIAL** | Headers and bodies are never captured at all (safer than masking); no allow-listed capture. |
| Explicit consent before sending code/traces to an AI provider | **VERIFIED** | Per provider+host, scopes once/session/project, preview of the redacted request, immediate revocation, local providers exempt. Covers questions and fix proposals. |
| Export and deletion controls | **VERIFIED** | `explain data` inventory, `data delete <kind|all> --yes`, redacted markdown report export (CLI + HTTP). |
| Provider abstraction, graceful provider failure | **VERIFIED** | Anthropic, OpenAI, Gemini, OpenAI-compatible; classified errors; gate degrades to sanitized/evidence-only. |
| Evidence labels and blocked invalid citations | **VERIFIED** | Gate removes invalid citations, unsupported runtime claims, absence claims. |
| Investigation workspace | **PARTIAL** | Explain, Traces (tree, waterfall, detail, source), Status. Missing: project explorer, dependency graph, API timeline view, variable inspector, root-cause report, test results, investigation object tying them together. |
| Benchmarks of indexing, ingest, overhead, memory, retrieval | **PARTIAL** | Measured (`benchmarks.md`). Not measured: AI investigation latency, citation accuracy, root-cause accuracy, false-positive rate, redaction effectiveness. |
| Demonstration on an unfamiliar repo with a hidden bug | **MISSING** | The strongest launch artifact. Needs fix + test-run + verify first. |
| Linux/macOS | **BLOCKED** | Only Windows x64 built and run; CI jobs written, never executed. |
| Independent security review | **BLOCKED** | Requires a third party. `security-review.md` is self-review only. |

## Roadmap change (first launch = honest scope)
1. **Before any release:** consent gate and data-sharing disclosure for AI providers (security, small).
2. Deterministic suspect ranking from a trace (offline investigation).
3. Investigation object + exportable report (evidence-linked).
4. Test discovery/execution and before/after trace comparison (the verification loop).
5. Hidden-bug demonstration repo, run with and without a key, and accuracy measurements.
Second release: adapter interface, DAP spike, driver-level SQL. Third: autonomous multi-step investigation.

## Status at 0.5.0-rc.0
See CHANGELOG.md. Still missing: Linux/macOS binaries and CI runs, static data-flow, DAP/other-language recording, driver-level SQL, autonomous multi-step investigation, regression-test generation, independent security review.
