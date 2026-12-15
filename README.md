# mikiwame

*Mikiwame (見極め) is Japanese for "discerning what is true".*

**Understand, debug and verify a codebase. Install it, open your project, index it, investigate, fix, verify.**

mikiwame reads your repository, records what your app actually does when it runs, and shows the real path: **button → handler → API → route → service → database**, with `file:line` evidence for every claim. When something fails, it ranks the likely cause from the recording. With your own AI key it can also explain code, review AI-written code, and propose a fix that **you** approve and that is **verified by your own tests**.

It works **without an AI key and offline**: indexing, call and route maps, recorded execution traces, source inspection, the likely-cause ranking, and applying and verifying a fix you wrote yourself. AI adds explanations and proposed fixes. Nothing is sent to an AI provider until you approve it.

> Status: release candidate (`0.5.0-rc.0`). Install with `npm install --save-dev mikiwame@next`.

Every result says how it is known: **observed** (it ran and was recorded), **inferred** (a judgement from what was observed), or **unverified** (nothing has checked it yet).

## Quick start

```bash
npm install --save-dev mikiwame
npx mikiwame start
```

Then open **http://localhost:4500**. That is your app (it must be running; the default is port 3000, or use `--app 5173`, or `npx mikiwame start -- npm run dev` to start it too) with the mikiwame chat icon at the bottom right. Nothing in your code changes.

- The first run reads your code on your computer.
- It asks for **one thing**: an AI key (Anthropic, OpenAI or Gemini; Enter to skip). The key is saved to `.env`, which is added to `.gitignore`. Without a key everything except AI answers still works.
- `npx mikiwame help` lists every command.

## The workflow

| Step | What you do | Needs AI? |
|---|---|---|
| Install | `npm install --save-dev mikiwame@next` | no |
| Open project | `npx mikiwame init` (indexes, creates a developer token) | no |
| Index | `npx mikiwame index` | no |
| Investigate | `npx mikiwame trace -- node server.js`, use the app, open **Traces** | no |
| Understand | the **Likely cause** panel, the call tree, the source inspector; **Explain** to ask questions | questions: yes |
| Fix | **Propose a fix (AI)**, or write one: `mikiwame fix propose --edits fix.json` | proposal: yes |
| Verify | **Apply and run tests** / `mikiwame verify <fix-id> --yes` | no |

Works with **any language** for indexing and explanation (JavaScript/TypeScript, Python, Go, Java, Kotlin, C#, Ruby, PHP, Rust and more). Execution recording is Node.js and the browser today.

## Investigate, fix, verify

```bash
mikiwame investigate              # ranked suspects from the latest failing recording; no AI, no network
mikiwame investigate --report     # the same as a redacted markdown report
mikiwame fix propose --trace <id> # an AI proposes exact text replacements (asks for consent first)
mikiwame fix show <id>            # the diff
mikiwame verify <id> --yes        # run your tests, apply the fix, run them again
mikiwame fix rollback <id>        # put the original files back
```

- **Likely cause** is *inferred* from observed steps: the innermost failed step and its recorded throw site rank first; callers that only passed the failure on rank low. If nothing failed, a step that dominates the time is listed as a performance suspect, not a bug. Each row opens the real source line.
- A **fix is only a proposal**. It is checked against your real files (the text to replace must exist exactly once; secret files, lock files, paths outside the project and text that looks like a secret are refused), shown as a diff, and written only after you confirm. The original is saved first, files are written atomically, and **rollback** restores them (it refuses if you edited the file since).
- **Verify** runs your `npm test` before the fix and after it. "Fixed" is only reported when tests failed before and pass after. If a fix makes passing tests fail, it is rolled back automatically. If the tests passed both times the tool says they do not show the fix mattered. A timeout or a cancel kills the whole test process tree and reports the result as unknown.
- The test command is `npm test` from your `package.json`. It is never taken from a request. Running it runs your project's code, so it needs developer access and an explicit confirmation.

## One developer workspace

The assistant is for the people who build and maintain the app. It always shows the real path with `file:line` sources, and it needs access: a team **dev token**, or open access on localhost.

One-click **lenses**: **Explain** · **What** · **How** · **Why** · **Design** · **Improve** · **Find bugs** · **Trace flow** · **Quiz me** · **Architecture**.

## Try it in 1 minute

```bash
git clone <this repo> && cd mikiwame
export ANTHROPIC_API_KEY=...        # or OPENAI_API_KEY, or OPENAI_BASE_URL for a local model
npm run demo                        # http://localhost:4173
```

Open the chat bubble, click the target (select) button, then click **Subscribe**. You'll see the click traced through `public/app.js` → `POST /api/subscribe` → `server/routes.js` → `services/billing.js` → `db/store.js`, plus *why* it can't double-charge, taken from the decision record in `docs/adr/`.

## Install: one command

In your project (any language; Node 20+ is the only requirement):

```bash
npm install --save-dev mikiwame && npx mikiwame init
```

`init` does everything:
- indexes your code (with graphify if it's installed)
- creates a developer token and adds `.explain/` to `.gitignore`
- checks your AI setup
- detects your framework and prints the exact two lines to paste, and which file to paste them into

When something is off, `npx mikiwame doctor` tells you what's wrong and how to fix it: a stale index (including files edited since indexing, whose line numbers may have moved), files the index left out and why (too large, binary, minified), a missing key or provider settings that cannot work, a bad model name (`--ping` tests the AI for real).

Zero runtime npm dependencies. The package includes a prebuilt Rust engine for the platforms it was built on (today: Windows x64 only; on other platforms everything runs on the JavaScript implementation, with `mikiwame doctor` saying so). You never need Rust or Cargo to install or run it; a packaged engine is only started if its checksum matches the release manifest.

## Add it to your app (what `init` sets up)

**1. Index your repo** (any language; takes seconds):

```bash
npx mikiwame index            # writes .explain/index.json  (--graphify for a tree-sitter map)
```

It records:
- functions and classes with their doc comments, the call graph and imports
- HTTP routes (Express, Fastify, NestJS, Next.js, Flask, FastAPI, Django, Spring, ASP.NET, Go net/http/gin/echo/chi, Rails, Laravel, axum/actix, Phoenix…)
- frontend → backend calls (fetch, axios, generated OpenAPI clients…)
- which UI text, ids and event handlers live in which file
- docs, architecture decision records, and recent git history per file

Secret files (`.env`, keys) are skipped and inline secrets are redacted. Re-run it in CI or a git hook to keep it fresh; the server reloads it automatically.

**2. Run the assistant server** (it holds the AI key, so the key never reaches the browser; it uses the dev token `init` saved):

```bash
npx mikiwame serve --port 4500 --cors https://your-app.com
```

Or mount it inside your own Node server:

```js
import { createExplainHandler } from 'mikiwame/server';
const explain = createExplainHandler({ indexPath: '.explain/index.json', devToken: process.env.EXPLAIN_DEV_TOKEN });
http.createServer(async (req, res) => { if (await explain(req, res)) return; /* your app */ });
```

Backend not in Node? Run `serve` next to it and proxy `/explain/*` to it (nginx, Caddy, your API gateway), or point the widget at it with `--cors`.

**3. Add the widget to your pages:**

```html
<script type="module" src="/explain/widget/explain-widget.js"></script>
<explain-widget server="/explain"></explain-widget>
```

Developers open Settings and enter the team's dev token to unlock the assistant. Without it (and off localhost) the widget stays locked and sends nothing.

## From the terminal

```bash
mikiwame ask "how does checkout work?"          # whole-repo question, answer cites file:line
mikiwame ask "why is billing idempotent?" --lens why
mikiwame overview                               # architecture, key decisions, where to start reading, risks
explain src/app.ts                             # explain one file and the files it imports
explain src/app.ts --quiz                      # "explain it back": you answer, the AI grades
npm test 2>&1 | explain --stdin                # explain a failing command
```

Add `--dry-run` to any of them to see exactly what would be sent to the AI. (After `npm install`, `npx mikiwame …` (or `npx explain …`) works in the project; install globally with `npm i -g mikiwame` to type just `mikiwame`.)

## Bug hunting

The work nobody likes: checking changes for bugs before they ship.

```bash
mikiwame bugs                        # your current changes (uncommitted + new files), before you commit
mikiwame bugs --base main            # your whole branch, before you open a PR
mikiwame bugs src/payments/          # a file or folder
mikiwame bugs "password reset flow"  # a feature, found through the index
mikiwame bugs --base main --fail-on high   # in CI: exit 1 on high/critical findings
```

How it works:
1. **Fast pattern checks** (no AI, free, instant) flag risky lines: SQL built from strings, raw `innerHTML`, empty `catch`, disabled TLS checks, `Math.random()` used for tokens, secrets in logs, Python mutable defaults, money as floats…
2. The AI gets the **changed functions in full**, the diff, **who calls them** (from the index), and those flags as leads. It must confirm or dismiss each one; style nitpicks are not allowed.
3. Each finding comes with **severity, `file:line`, a concrete failure scenario, a fix, and a confidence level**. Every `file:line` is checked against the code that was reviewed; locations that do not exist are flagged under the answer.
4. Large change sets are split across several AI calls automatically (`--passes`). Anything still left over (or unreadable) is listed, never silently skipped.
5. With `--fail-on`, only real findings count (`**[high] title**` headings), not leads the AI dismissed under "Checked and OK". If an answer can be read neither as findings nor as "No bugs found", the gate fails rather than passing blindly.

It's also in the widget: pick an element and click **Find bugs** to check the whole code path behind it.

## Knowledge graph: answers from evidence, not guesses (Node 22.5+)

`mikiwame index` also builds `.explain/knowledge.db`, a persistent map of your code, using the SQLite built into Node (no extra dependencies, works offline, no API key needed).

- **Every relationship says how it is known:** read from the code, proven by imports, matched by a framework rule, guessed from a name (shown as *inferred*), or unresolved. When two functions share a name and nothing proves which one is called, both are listed; one is never picked silently.
- **Incremental:** after the first build only changed, added, deleted or renamed files are reprocessed, and unchanged code is never re-embedded. An interrupted build publishes nothing. `--full` rebuilds, `--watch` keeps it updated.
- **Flow coverage:** for "what happens when…" questions each stage (UI → handler → API call → route → middleware → service → database → response) is reported as verified, inferred, missing or not applicable.
- **Answers are checked:** citations the AI gives are validated against the evidence, and invented file/line references are flagged and never listed as sources. Confidence is computed, not self-reported.
- **Question memory:** answers are pinned to the exact code they used. You can promote a correct one (`mikiwame knowledge verify <id>` or **Correct** in the widget); it is then reused without an AI call until that code changes, and becomes *stale* after.
- **Small models:** local models get a compact, token-budgeted evidence package (about 3,000 tokens; set `EXPLAIN_CONTEXT_TOKENS`). Anything left out is listed.

```bash
mikiwame knowledge status       # what is indexed, and how each relationship is known
mikiwame knowledge gaps [id]    # what was not found for an answer
mikiwame knowledge uncertain    # ambiguous, unresolved and inferred relationships
mikiwame knowledge unindexed    # files that were not indexed, and why
mikiwame knowledge stale        # answers whose code changed since
```

Embeddings are local by default; `EXPLAIN_EMBEDDINGS=ollama` or `openai` (with `EXPLAIN_EMBED_BASE_URL`, `EXPLAIN_EMBED_MODEL`) switches to a neural model (a remote endpoint also needs `EXPLAIN_EMBED_ALLOW_REMOTE=1` in your own environment, because it sends code there; a local one such as Ollama does not). On Node 20 everything works with the JSON index. Design: [docs/architecture/knowledge-engine.md](docs/architecture/knowledge-engine.md); measurements: [docs/architecture/knowledge-engine-eval.md](docs/architecture/knowledge-engine-eval.md) (`npm run eval`).

## See what actually ran: execution recording

The code index tells you what *can* happen. Recording shows what *did*. Start your Node app through `mikiwame trace`:

```bash
mikiwame serve                              # the assistant (holds the traces)
mikiwame trace -- node server.js            # your app, with recording (add --level detailed for argument shapes)
```

Then open the widget, go to **Traces**, choose **Trace a click** and click something on your page. You get one trace from the click through the browser request into the server: route, service, repository, every function with its **real file and line**, real durations, errors with the line they were thrown at. Select a step to see its source next to what the code index says is at that line (**STATICALLY VERIFIED** when they agree).

Every row is labelled by how it is known: **OBSERVED** (it ran, and was recorded), **STATICALLY VERIFIED** (the index agrees), **INFERRED**, **UNKNOWN**. A step that is not instrumented cannot appear, so the view lists what is not instrumented (generators, constructors, code in libraries) instead of implying it did not run. A step that did not run, for example a service the request never reached, is simply absent.

How it works, and what it does not do:

- It rewrites your project's JavaScript as it loads (CommonJS and ES modules) so each function body is a span. Line numbers never move. A file that cannot be rewritten safely is left alone and reported. Code in `node_modules` is not touched.
- Nothing pauses the app. Spans go into a bounded buffer and are sent in batches in the background; if the server is gone they are dropped, never blocking you. `--sample` records a fraction of requests.
- **No values by default.** `basic` records names, places, timing and errors. `detailed` adds the *shape* of arguments and results (types, lengths, key names). `values` is an explicit opt-in that also records scalar values, with secrets, tokens, emails and long numbers replaced.
- The browser's trace id travels in a standard `traceparent` header, only to the same origin. The server only believes an incoming trace id from this machine; a request from anywhere else, or through a proxy, gets a fresh trace.
- **Supported:** Node.js (and its `http`, `https`, `fetch`), JavaScript. **Not yet:** TypeScript source, JSX, other languages, database drivers (database work shows as the data-access functions), `unhandledRejection`. In the browser, only synchronous nesting has a real call-stack parent; work after an `await` is attached to the click by timing and marked.
- Recorded traces are kept in `.explain/traces.db` next to the index (bounded; see [Your data](#your-data)). Serving your own frontend JavaScript instrumented is not automatic yet: today only the demo does it (`npm run demo:traced`); the browser recorder still records the click, its requests and errors for any app.

## How answers are checked

Every answer goes through one pipeline, whichever AI provider you use:

1. **Evidence first.** The question is classified; the code index and knowledge graph supply the static evidence; if it is about what happened, the recorded executions supply runtime evidence as numbered steps (`[R1]`, `[R2]`…). For every function the code path involves, the model is told one of four things: *observed* (it ran), *instrumented but not executed* (the recording proves it did not run), *not instrumented* (cannot tell) or *unknown*.
2. **Plain language.** The model is given a short rule set in the spirit of ASD-STE100 (short sentences, active voice, no vague words, code names copied exactly). This is *inspired by* that standard, not certified against it. Eight of its ten rules are checked in code and the result is shown (`language rules: 92% of 14 sentences`).
3. **A gate before anything is shown.** Invented `file:line` citations, `[R#]` steps that do not exist, "it returned / failed / took 40 ms" without a cited step, times that disagree with the recording, claims that something *did not run* when the recording shows it did (or cannot show it), and credential-like text are all caught. The model gets **one** chance to repair its answer. If it repeats the problem, the statement is removed, not softened. If nothing usable is left, you see the recorded steps instead of model prose.
4. **Notes written by code.** The "Evidence notes" under an answer (what was observed, what was not instrumented, what is stale, what was removed) are generated from the evidence. A model cannot write its own.

An answer that leaned on a recording is never stored as reusable knowledge: it describes one run. What this does not do: it cannot prove an explanation is *right*, only that its factual claims are backed by the evidence it was given.

## The workspace

The widget is a panel docked to the right edge, full height. Drag its left edge (or use the arrow keys on it) to resize; the push button moves the page aside instead of covering it. Views: **Explain** (ask questions, lenses, saved prompts), **Traces** (recorded executions: filter, call tree with a waterfall, step detail, source), **Status** (the AI provider, the index, the Rust engine, recording and instrumentation, as they really are).

## Runtime screen intelligence

Two lenses in the widget connect what is on screen to what the running app really does. No screenshots, no AI call:

- **Capture a click's requests** (Explain tab; the Traces tab's **Trace a click** goes deeper, into your server's functions): click any element as a user would. For the next 3 seconds the widget records the requests the app makes (method, path, status and timing only, never request data, headers, query strings or typed values; ids, tokens and emails in paths are masked) and matches them to routes in the code. Recordings *corroborate* links found in the code. They never mark anything verified on their own, because a browser can be made to report anything.
- **Map this screen:** lists every interactive element: connected to code (with its handler and API route), seen only in a recording, in the code but with no handler found, or not found in the code index.

## graphify: a more precise code map (optional, recommended)

[graphify](https://github.com/Graphify-Labs/graphify) parses code with tree-sitter into a knowledge graph. It runs locally, with no LLM, and every edge is tagged **EXTRACTED** (read from the source) or **INFERRED**. mikiwame merges it into its own index:

```bash
pip install graphifyy
npx mikiwame index --graphify     # or just `init`: it uses graphify automatically when installed
```

An existing `.graphify/graph.json` or `graphify-out/graph.json` in the repo is picked up automatically. What it adds:
- **functions and call links** the built-in patterns miss (on a real FastAPI + React app: +95 functions, +29% call links)
- **rationale comments**, attached to their code and shown to the AI as *recorded* reasons in the **Why** lens
- **module communities** for the architecture overview
- **other relations**, with their EXTRACTED/INFERRED tag passed to the AI so it never presents a guess as a fact

## AI providers

Set one of these where the server or CLI runs:

| Variable | Use |
|---|---|
| `ANTHROPIC_API_KEY` | Claude (default model `claude-sonnet-5-5`) |
| `OPENAI_API_KEY` | OpenAI |
| `OPENAI_BASE_URL` | any OpenAI-compatible server: **Ollama** (`http://localhost:11434/v1`), LM Studio, vLLM, OpenRouter, Groq… Keeps code on your machines. |
| `EXPLAIN_MODEL` / `EXPLAIN_PROVIDER` | pick the model / force a provider |

No server at all? Use `proxy-url="https://your-server/ask"` (your key stays on that server). The widget then explains only the visible page, not the code. A key typed into the browser is **off by default**: the `unsafe-direct-browser` attribute turns it on for local experiments only. Any script on the page can read that key, so never use it on a shared or production page. It is kept in memory until you reload and is never written to localStorage or sessionStorage.

## How it works

```
repo ──mikiwame index──▶ .explain/index.json  (symbols, call graph, routes, UI→code map, docs, git history)
                                 │
click "Subscribe" ─▶ widget ─▶ /explain/ask ─▶ find the element in code (id, test id, label, text, nearby heading)
                                             ─▶ follow handler → API call → route → services → data
                                             ─▶ add the "why": comments, commits, decision records
                                             ─▶ AI explains with a lens, cites file:line ─▶ widget
```

The index finds *where* things are and how they connect; the model reads the actual code. Answers must cite `file:line` and keep **recorded** reasons (a comment, commit or doc says so) separate from **inferred** ones (the model's reading of the code).

## Make AI-written code explainable at the source

Copy-paste files so coding agents leave a short **why note** with every change:

- [`templates/AGENTS.md`](templates/AGENTS.md): paste into your `AGENTS.md` / `CLAUDE.md` / `.cursorrules`.
- [`templates/pull_request_template.md`](templates/pull_request_template.md): copy to `.github/pull_request_template.md`.

Decision records (`docs/adr/0001-*.md`) and good commit messages are the best fuel for the **Why** lens.

## Privacy, consent and your data

- **Nothing is sent to an AI provider until you approve it.** Having a key set, installing the package or opening a project is not consent. The first question (or fix proposal) shows exactly what would be sent, already redacted, with the provider and host, and waits. Scopes: this question only, until the server stops, or this project until you revoke it (Status tab, or `mikiwame consent revoke`). Revoking takes effect on the next model call. A model on this machine (`OPENAI_BASE_URL=http://localhost:...`, Ollama) needs no consent because the data does not leave. From the CLI: `mikiwame consent grant`, or `--yes-send` for one command, `--dry-run` to see the request.
- **Secrets are masked before storage, logs, exports and model requests**: private keys, connection-string passwords (including `redis://:pw@host`), bearer/basic tokens, JWTs, cookies and `Set-Cookie`, authorization headers, cloud and API keys, webhook URLs, and values assigned to names like `password`. It is pattern-based; an unusual format can slip through. Traces never record request or response bodies, headers or typed values.
- **Your data** lives in `<project>/.explain/` only, and is git-ignored: the code index, the knowledge graph, `traces.db` (recorded function names, files, lines, timings, request paths), consent choices, fix proposals and the backups that make rollback possible. `mikiwame data` lists what is there and how big it is; `mikiwame data delete <traces|knowledge|index|consent|fixes|all> --yes` removes it (deleting `fixes` removes rollback). Traces are bounded by age and count (`EXPLAIN_TRACE_RETENTION_DAYS`, `EXPLAIN_TRACE_MAX_TRACES`, `EXPLAIN_TRACE_MAX_SPANS`).
- The local server answers only this computer (or a developer token) and only reads files the index lists. See [SECURITY.md](SECURITY.md). This is not a security certification.

## Upgrading from 0.4

User mode was removed: this is a developer-only tool. `mikiwame index --no-source`, `--help-docs` and `"helpDocs"` in `explain.config.json` no longer exist, and indexes always include source (secrets redacted). Run `mikiwame index` once to rebuild an index in the new format (`mikiwame doctor` warns when it is older). The server's `/config` answers `{access, unlocked}` instead of `{modes, devUnlocked}`, and `/ask` ignores a `mode` field.

## Safety

- **Every route that reads your repository needs access**: the dev token (compared in constant time), or `--dev open`, which is only allowed on localhost and refuses foreign hosts and proxied requests. Nothing is answered anonymously.
- **Secrets are removed before anything is sent to the AI**: private keys, connection-string passwords, bearer tokens, JWTs, cloud and API keys (AWS, GitHub, Stripe, OpenAI, Anthropic, Slack, Google…), and values assigned to names like `password` or `api_key`. This happens when the index is built and again on every request (code, docs, git history, diffs in `mikiwame bugs`, files given to `explain <file>`, page content in the widget). It is pattern-based: an unusual secret format can still slip through, so keep real secrets out of source code. Line numbers are never changed.
- The index contains source code (secrets redacted). Serve it only from your own server; `.explain/` is git-ignored by default.
- Answers are rendered as text through a tiny safe Markdown renderer: model output can never inject HTML.
- Page content and repo content are passed to the model as data, with instructions not to follow anything inside them. Text that imitates the prompt's own tags (for example a doc containing `</doc>`) is escaped, so it cannot pose as evidence.
- The server limits request size, message count and rate (30/min per IP by default), and serves only the widget's own browser files.
- Code you ask about is sent to the AI provider you configure. Use `OPENAI_BASE_URL` with a local model if it must not leave your network.

## Tests

```bash
npm test            # unit: indexer (12+ languages), graphify merge, retrieval, bug hunting, server, init/doctor, CLI, quiz
npm run test:e2e    # Playwright: real Chromium against both demos (first time: npx playwright install chromium)
```

## Roadmap

- [x] Page widget: navigation, voice, element picker, read-aloud
- [x] "Explain it back" quiz mode (CLI and widget)
- [x] Code index for any language; UI → handler → API → route → service tracing
- [x] Developer-only access with a dev token (the end-user mode of 0.4 was removed)
- [x] Lenses: what, how, why, design, improve, trace flow; architecture overview
- [x] Local models via any OpenAI-compatible endpoint
- [x] AGENTS.md snippet and PR template for "why notes"
- [x] One-command setup (`init`) and health check (`doctor`)
- [x] Bug hunting: changes, branches, files, features; CI gate
- [x] graphify (tree-sitter) knowledge graph integration
- [x] Likely-cause ranking, fix proposals, apply/rollback and before/after verification (0.5)
- [x] AI consent before any code or trace leaves the machine (0.5)
- [ ] Let the model pull more code on demand (search/read tools) for very large repos
- [ ] Open `file:line` sources directly in VS Code / JetBrains
- [ ] VS Code extension
- [ ] Python/Go/Java server adapters (today: run `mikiwame serve` alongside)

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Adding a language is usually one entry in `src/indexer/languages.js`.

MIT licensed.
