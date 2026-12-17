# mikiwame

*Mikiwame (見極め) is Japanese for "discerning what is true".*

A debugger that works by itself. mikiwame reads your code, decides where to look, watches your running app without pausing it, finds where a value first went wrong, and reports a verdict with evidence. It is not a chat assistant: chat is the smallest part. It shows the real path (click, handler, request, route, service, database) with `file:line` evidence, and every claim is labelled:

- **Observed**: it ran and was recorded (`[runtime]`).
- **Code says**: static analysis of the source; not proof it ran (`[code]`).
- **Inferred**: a judgement from the above (`[inferred]`).

It works without an AI key and offline: indexing, call and route maps, recorded traces, the likely-cause ranking, and applying and verifying a fix you wrote yourself. An AI key adds explanations and proposed fixes.

> Status: release candidate (`0.5.0-rc.0`). Install with `npm install --save-dev mikiwame@next`.

## Quick start

```bash
npm install --save-dev mikiwame
npx mikiwame start
```

Open **http://localhost:4500**. That is your running app (default port 3000) with the mikiwame chat icon on it. Nothing in your code changes.

```bash
npx mikiwame start --app 5173          # your app runs on another port
npx mikiwame start -- npm run dev      # start your app too
```

The first run indexes your code on your computer and asks for one thing: an AI key (Anthropic, OpenAI or Gemini; press Enter to skip). The key is saved to `.env`, which is added to `.gitignore`. `npx mikiwame doctor` checks the setup and says what to fix.

## What you get

**Autopilot (Node apps).** `npx mikiwame start -- npm run dev` starts your app with the Node inspector on (merged into `NODE_OPTIONS`; yours is never overwritten) and watches every response the proxy sees. When a request fails (status 500 by default; `--fail-on 400` includes client errors), mikiwame plans tracepoints from the code of that route, arms a watch, and captures the next time you retry it. It then finds where a value first changed (for example `email` was a string going into `authenticate` and is undefined coming out) and shows the verdict. Tracepoints never pause your app, only this computer is reachable, and nothing is replayed for you. `--no-debug` turns it off; `--inspect-port <n>` attaches to an app that is already running with `--inspect`. Apps in other languages get the static plan and the recorded evidence, but live watching is Node-only for now.

**Case file and dashboard.** Each investigation opens with a verdict: what went wrong, where, how sure mikiwame is, what was *not* observed, and what to do next. The full-page dashboard is at **http://localhost:4500/explain/app**: execution flow, API requests (headers, payload, response, redacted), source with the relevant line marked, a timeline from real span timing, evidence, and an AI explanation that starts simple and goes deeper. Everything shown is real data; a step that was not observed is shown as not observed.

**Watch by hand.** `mikiwame debug --attach 9229 --route "POST /api/login"` plans where to watch from the code of that route. `--watch file:line` names points yourself and always wins, like a breakpoint that never stops anything. Captured variables are shapes only (type, length, key names); variables named like secrets or personal data (password, token, email, ...) are captured by type alone, with no length and no value.

**Click investigation.** Press the record button, click something in your app, and get a card with the real flow: click, frontend function, request, backend route, middleware, controller, service, database, response, and what the page did next. Each request expands to its URL, headers, body, response, duration and source locations. Headers and bodies are redacted in the browser and again on the server before storage.

**Streaming, layered answers.** Answers appear as they are written (OpenAI-compatible and Anthropic providers). Each starts in plain English and goes deeper: simple explanation, how it works, technical details, why it is built this way. Any step can be asked about, and follow-ups keep the recorded interaction as context.

**Evidence checks.** Before an answer is shown, a gate removes invented `file:line` citations, `[R#]` steps that do not exist, and runtime claims that no recorded step supports. The "Evidence notes" under an answer are written by code, not by the model. This cannot prove an explanation is right, only that its factual claims are backed by the evidence it was given. An optional tool-using mode (`EXPLAIN_AGENT=tools|verdict|full`, off by default, costs extra model calls) lets the model fetch more evidence with read-only tools inside hard budgets. `npm run eval` runs a golden-case suite against a scripted model (offline); `npm run eval:live` runs it against your provider.

**Investigate, fix, verify.** `mikiwame investigate` ranks the likely cause of a failure from a recording (no AI) and opens with the verdict. A fix is only a proposal: it is checked against your real files and shown as a diff. `verify` runs your tests before and after and reports "fixed" only if tests failed before and pass after; a fix that breaks passing tests is rolled back.

**Other tools.** `bugs` reviews your changes (pattern checks first, then AI confirmation, with `--fail-on` for CI). `ask` and `overview` answer questions about the whole repo. `explain <file> --quiz` asks you questions and grades your answers. `trace` records a Node app's execution.

## The internal engine

The heavy work runs in a Rust engine (`engine/`), a separate process the Node side talks to over a small JSON protocol. Methods in the current engine:

| Method | What it does |
|---|---|
| `index.parse` | tree-sitter symbols, imports and calls for JavaScript, TypeScript, TSX |
| `kg.extract`, `kg.resolve` | knowledge-graph facts and reference resolution for JS/TS/TSX/C# from real syntax trees |
| `csharp.resolve` | which implementation a C# call reaches, through declared types and dependency-injection registrations |
| `plan.tracepoints` | follows the code from an entry point and picks where to watch and which variables to read |
| `inspect.watch` | attaches to a Node `--inspect` process and reads variables at those points without pausing it |
| `runtime.analyze`, `runtime.diff` | per-method call stats, critical path, anomalies, and the difference between two runs |
| `runtime.dataflow` | where a captured value first changed shape, disappeared or became null |
| `redact.text`, `redact.net`, `redact.keys` | the secret and personal-data redaction used before prompts and storage |

A JavaScript implementation of each of these exists and is used when the engine is missing, older, or fails; where both exist, parity tests run the same data through both and require identical output. The browser widget keeps its own redaction copy because it cannot call the engine. The engine is a prebuilt, checksum-verified binary for Windows x64 only; on other platforms live features that need it fall back to JavaScript or are unavailable and `mikiwame doctor` says which. `EXPLAIN_ENGINE=off` disables it, `EXPLAIN_KG_ENGINE=0` turns off only the knowledge-graph path. Build it yourself with `npm run engine:build` (needs Rust).

## Privacy and consent

- Nothing is sent to an AI provider until you approve it, per provider and scope (this question, this session, this project). Having a key set is not consent. Before the first send you see exactly what would be sent, already redacted. A model on your own machine (for example Ollama) needs no consent. `mikiwame consent revoke` stops sending immediately.
- The AI never changes running code without your approval. Fixes are proposals; applying one needs an explicit `--yes` (or the button), and `fix rollback` restores the originals.
- Secrets (keys, tokens, JWTs, cookies, passwords in connection strings, authorization headers) are masked before storage, logs, exports and model requests.
- Everything mikiwame stores lives in `<project>/.explain/` and is git-ignored. `mikiwame data` lists it; `mikiwame data delete <kind> --yes` removes it.
- The local server answers only this computer (or a developer token) and reads only files the index lists. Execution recording captures names, places, timing and errors by default; argument values are an explicit opt-in (`--level values`).

See [SECURITY.md](SECURITY.md). This is not a security certification.

## Commands

| Command | What it does |
|---|---|
| `start` | index, ask for a key once, serve your app with the chat icon |
| `init` | index and create a developer token; prints where to paste the widget |
| `doctor [--ping]` | check the setup and say what to fix |
| `index [dir]` | scan the repo and write `.explain/` (`--watch`, `--full`, `--graphify`) |
| `serve` | run the local server the widget talks to |
| `ask "<question>"` | question about the repo, with `--lens what\|how\|why\|design\|improve\|flow` |
| `overview` | architecture, key decisions, where to start, risks |
| `explain <file>` | explain one file (`--quiz`, `--stdin`, `--dry-run`) |
| `bugs [target]` | find bugs in changes, a branch (`--base main`), a file or a feature |
| `trace -- <cmd>` | run a Node app with execution recording |
| `investigate` | rank the likely cause of a failure from a recording |
| `fix propose\|show\|apply\|rollback` | review, apply and undo a fix |
| `verify <fix-id> --yes` | run tests before and after a fix |
| `knowledge status\|gaps\|uncertain\|unindexed\|stale` | inspect the knowledge graph |
| `consent`, `provider`, `data` | consent, AI key, stored data |

`npx mikiwame help --all` lists every option. Add `--dry-run` to `ask`, `explain` and `bugs` to see exactly what would be sent. AI settings come from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `OPENAI_BASE_URL` for any OpenAI-compatible server (Ollama: `http://localhost:11434/v1`); `EXPLAIN_MODEL` picks the model.

Indexing works for any language. Execution recording supports Node.js and the browser. The knowledge graph needs Node 22.5+ (it uses the built-in SQLite). Details: [docs/architecture/knowledge-engine.md](docs/architecture/knowledge-engine.md).

## Requirements

- Node 20 or newer. No runtime npm dependencies.
- Optional: Node 22.5+ for the knowledge graph; Rust to build the engine; `pip install graphifyy` for a richer code map (`index --graphify`).

## Troubleshooting

- **"Failed to fetch" with Next.js dev behind `mikiwame start`.** Fixed in the current code. The proxy now presents your app as `localhost:<port>`, as a browser does, so hot reload connects and the page no longer reloads mid-question. Upgrade if you see this.
- **The chat icon does not appear.** Open the mikiwame port (4500), not your app's own port, and check your app is running on the port given by `--app`.
- **Answers are empty or fail.** Run `npx mikiwame doctor --ping` to test the key and model.
- **`.explain/` is stale.** Run `npx mikiwame index`; `doctor` also reports files edited since indexing.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Run `npm test` for unit tests and `npm run test:e2e` for browser tests (first time: `npx playwright install chromium`). Test sample apps live under `test/fixtures/` and `demo/` and are not part of the package. Templates for AI-written code ("why notes") are in [`templates/`](templates/).

MIT licensed.
