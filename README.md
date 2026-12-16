# mikiwame

*Mikiwame (見極め) is Japanese for "discerning what is true".*

Understand and debug any codebase with AI, with answers that say how each claim is known. mikiwame indexes your repository, records what your app does when it runs, and shows the real path (click, handler, request, route, service, database) with `file:line` evidence. Every claim is labelled:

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

**Click investigation.** Press the record button, click something in your app, and get a card with the real flow: click, frontend function, request, backend route, middleware, controller, service, database, response, and what the page did next. It includes a request timeline, and each request expands to its URL, headers, body, response, duration and source locations. Headers and bodies are redacted in the browser and again on the server before storage. Each step shows what was **observed** and what the **code says**.

**Streaming, layered answers.** Answers appear as they are written (OpenAI-compatible and Anthropic providers). Each starts in plain English and goes deeper: simple explanation, how it works, technical details, why it is built this way. Any step of the card can be asked about, and follow-ups keep the recorded interaction as context.

**Evidence checks.** Before an answer is shown, a gate removes invented `file:line` citations, `[R#]` steps that do not exist, and runtime claims ("it returned 500", "it took 40 ms") that no recorded step supports. The "Evidence notes" under an answer are written by code, not by the model. This cannot prove an explanation is right, only that its factual claims are backed by the evidence it was given.

**Investigate, fix, verify.** `mikiwame investigate` ranks the likely cause of a failure from a recording (no AI). A fix is only a proposal: it is checked against your real files and shown as a diff. `verify` runs your tests before and after and reports "fixed" only if tests failed before and pass after; a fix that breaks passing tests is rolled back.

**Other tools.** `bugs` reviews your changes (pattern checks first, then AI confirmation, with `--fail-on` for CI). `ask` and `overview` answer questions about the whole repo. `explain <file> --quiz` asks you questions and grades your answers. `trace` records a Node app's execution.

## The internal engine

An optional Rust engine (`engine/`) does the heavy indexing. Today it provides:

- tree-sitter parsing for JavaScript, TypeScript and TSX;
- C# type and dependency-injection resolution (which implementation a call reaches through declared types and registrations).

Runtime analysis in the engine (per-method call stats, critical path, anomalies, diff between two runs) is under development and not part of a released version yet.

The engine ships as a prebuilt, checksum-verified binary for Windows x64 only. On other platforms, or if the binary is missing or fails, a JavaScript implementation is used and nothing is lost except speed. `mikiwame doctor` reports which is in use; `EXPLAIN_ENGINE=off` disables it. Build it yourself with `npm run engine:build` (needs Rust).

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
