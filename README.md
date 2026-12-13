# explain-it-back

**An open-source assistant that explains how your app actually works, right on the screen.**

AI now writes much of the code we ship. It works, but often nobody on the team can say *how* it works, *why* it was built that way, or what breaks if it changes. Freshers can't catch up, and senior developers spend their days answering "where is this handled?".

explain-it-back is a chat bubble, like the support widgets companies already use, but it reads your codebase. Click any button on screen and it shows the real path: **button → event handler → API call → backend route → service → database**. It explains **what** the code does, **how** each step works, **why** it is built that way (from comments, commits and design docs, never invented), the **design and engineering decisions**, and **how to make it better**. Then it can quiz you (**"explain it back"**) so the understanding sticks.

Works with **any language**: JavaScript/TypeScript, Python, Go, Java, Kotlin, C#, Ruby, PHP, Rust, C/C++, Swift, Dart, Elixir and more, in any mix.

## Two modes

| | **User mode** (everyone) | **Developer mode** (your team) |
|---|---|---|
| For | customers, new users, support | freshers, new hires, reviewers, seniors in unfamiliar code |
| Answers from | your help docs + the visible page | the code behind the screen, git history, design docs |
| Shows code? | **never** (not even when asked) | yes, with `file:line` sources |
| Access | open | a team **dev token**, or open on localhost |

Developer mode has one-click **lenses**: **Explain** · **What** · **How** · **Why** · **Design** · **Improve** · **Find bugs** · **Trace flow** · **Quiz me** · **Architecture**.

## Try it in 1 minute

```bash
git clone <this repo> && cd explain-it-back
export ANTHROPIC_API_KEY=...        # or OPENAI_API_KEY, or OPENAI_BASE_URL for a local model
npm run demo                        # http://localhost:4173
```

Open the chat bubble, switch to **Dev**, click the target (select) button, then click **Subscribe**. You'll see the click traced through `public/app.js` → `POST /api/subscribe` → `server/routes.js` → `services/billing.js` → `db/store.js`, plus *why* it can't double-charge, taken from the decision record in `docs/adr/`.

## Install: one command

In your project (any language; Node 20+ is the only requirement):

```bash
npm install --save-dev explain-it-back && npx explain-it-back init
```

`init` does everything:
- indexes your code (with graphify if it's installed)
- creates a developer token and adds `.explain/` to `.gitignore`
- checks your AI setup
- detects your framework and prints the exact two lines to paste, and which file to paste them into

When something is off, `npx explain doctor` tells you what's wrong and how to fix it: a stale index (including files edited since indexing, whose line numbers may have moved), files the index left out and why (too large, binary, minified), a missing key or provider settings that cannot work, a bad model name (`--ping` tests the AI for real).

Zero runtime dependencies, about 160 kB.

## Add it to your app (what `init` sets up)

**1. Index your repo** (any language; takes seconds):

```bash
npx explain-it-back index            # writes .explain/index.json  (--graphify for a tree-sitter map)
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
npx explain-it-back serve --port 4500 --cors https://your-app.com
```

Or mount it inside your own Node server:

```js
import { createExplainHandler } from 'explain-it-back/server';
const explain = createExplainHandler({ indexPath: '.explain/index.json', devToken: process.env.EXPLAIN_DEV_TOKEN });
http.createServer(async (req, res) => { if (await explain(req, res)) return; /* your app */ });
```

Backend not in Node? Run `serve` next to it and proxy `/explain/*` to it (nginx, Caddy, your API gateway), or point the widget at it with `--cors`.

**3. Add the widget to your pages:**

```html
<script type="module" src="/explain/widget/explain-widget.js"></script>
<explain-widget server="/explain"></explain-widget>
```

Developers open Settings and enter the team's dev token to unlock Dev mode. Everyone else only sees User mode.

## From the terminal

```bash
explain ask "how does checkout work?"          # whole-repo question, answer cites file:line
explain ask "why is billing idempotent?" --lens why
explain overview                               # architecture, key decisions, where to start reading, risks
explain src/app.ts                             # explain one file and the files it imports
explain src/app.ts --quiz                      # "explain it back": you answer, the AI grades
npm test 2>&1 | explain --stdin                # explain a failing command
```

Add `--dry-run` to any of them to see exactly what would be sent to the AI. (After `npm install`, `npx explain …` works in the project; install globally with `npm i -g explain-it-back` to type just `explain`.)

## Bug hunting

The work nobody likes: checking changes for bugs before they ship.

```bash
explain bugs                        # your current changes (uncommitted + new files), before you commit
explain bugs --base main            # your whole branch, before you open a PR
explain bugs src/payments/          # a file or folder
explain bugs "password reset flow"  # a feature, found through the index
explain bugs --base main --fail-on high   # in CI: exit 1 on high/critical findings
```

How it works:
1. **Fast pattern checks** (no AI, free, instant) flag risky lines: SQL built from strings, raw `innerHTML`, empty `catch`, disabled TLS checks, `Math.random()` used for tokens, secrets in logs, Python mutable defaults, money as floats…
2. The AI gets the **changed functions in full**, the diff, **who calls them** (from the index), and those flags as leads. It must confirm or dismiss each one; style nitpicks are not allowed.
3. Each finding comes with **severity, `file:line`, a concrete failure scenario, a fix, and a confidence level**. Every `file:line` is checked against the code that was reviewed; locations that do not exist are flagged under the answer.
4. Large change sets are split across several AI calls automatically (`--passes`). Anything still left over (or unreadable) is listed, never silently skipped.
5. With `--fail-on`, only real findings count (`**[high] title**` headings), not leads the AI dismissed under "Checked and OK". If an answer can be read neither as findings nor as "No bugs found", the gate fails rather than passing blindly.

It's also in the widget: in Dev mode, pick an element and click **Find bugs** to check the whole code path behind it.

## Knowledge graph: answers from evidence, not guesses (Node 22.5+)

`explain index` also builds `.explain/knowledge.db`, a persistent map of your code, using the SQLite built into Node (no extra dependencies, works offline, no API key needed).

- **Every relationship says how it is known:** read from the code, proven by imports, matched by a framework rule, guessed from a name (shown as *inferred*), or unresolved. When two functions share a name and nothing proves which one is called, both are listed; one is never picked silently.
- **Incremental:** after the first build only changed, added, deleted or renamed files are reprocessed, and unchanged code is never re-embedded. An interrupted build publishes nothing. `--full` rebuilds, `--watch` keeps it updated.
- **Flow coverage:** for "what happens when…" questions each stage (UI → handler → API call → route → middleware → service → database → response) is reported as verified, inferred, missing or not applicable.
- **Answers are checked:** citations the AI gives are validated against the evidence, and invented file/line references are flagged and never listed as sources. Confidence is computed, not self-reported.
- **Question memory:** answers are pinned to the exact code they used. You can promote a correct one (`explain knowledge verify <id>` or **Correct** in the widget); it is then reused without an AI call until that code changes, and becomes *stale* after.
- **Small models:** local models get a compact, token-budgeted evidence package (about 3,000 tokens; set `EXPLAIN_CONTEXT_TOKENS`). Anything left out is listed.

```bash
explain knowledge status       # what is indexed, and how each relationship is known
explain knowledge gaps [id]    # what was not found for an answer
explain knowledge uncertain    # ambiguous, unresolved and inferred relationships
explain knowledge unindexed    # files that were not indexed, and why
explain knowledge stale        # answers whose code changed since
```

Embeddings are local by default; `EXPLAIN_EMBEDDINGS=ollama` or `openai` (with `EXPLAIN_EMBED_BASE_URL`, `EXPLAIN_EMBED_MODEL`) switches to a neural model. On Node 20 everything works with the JSON index. Design: [docs/architecture/knowledge-engine.md](docs/architecture/knowledge-engine.md); measurements: [docs/architecture/knowledge-engine-eval.md](docs/architecture/knowledge-engine-eval.md) (`npm run eval`).

## Runtime screen intelligence (developer mode)

Two lenses in the widget connect what is on screen to what the running app really does. No screenshots, no AI call:

- **Record a click:** click any element as a user would. For the next 3 seconds the widget records the requests the app makes (method, path, status and timing only, never request data, headers, query strings or typed values; ids, tokens and emails in paths are masked) and matches them to routes in the code. Recordings *corroborate* links found in the code. They never mark anything verified on their own, because a browser can be made to report anything.
- **Map this screen:** lists every interactive element: connected to code (with its handler and API route), seen only in a recording, in the code but with no handler found, or not found in the code index.

## graphify: a more precise code map (optional, recommended)

[graphify](https://github.com/Graphify-Labs/graphify) parses code with tree-sitter into a knowledge graph. It runs locally, with no LLM, and every edge is tagged **EXTRACTED** (read from the source) or **INFERRED**. explain-it-back merges it into its own index:

```bash
pip install graphifyy
npx explain-it-back index --graphify     # or just `init`: it uses graphify automatically when installed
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

No server at all? The widget still works on any page with each user's own key (in Settings) or `proxy-url="https://your-server/ask"`. It then explains only the visible page, not the code.

## How it works

```
repo ──explain index──▶ .explain/index.json  (symbols, call graph, routes, UI→code map, docs, git history)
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

## What end users can see (user mode)

User mode only uses docs you list as **help docs**. By default that is the root `README` plus everything under `docs/help/` and `help/`. Every other doc — decision records, runbooks, `CONTRIBUTING.md`, internal notes, `.txt` files — is developer-only. Code blocks and HTML comments are removed from help docs before they reach the AI.

To choose your own list, commit an `explain.config.json` at the repo root (it replaces the defaults, so leave `README` out if yours is developer-facing):

```json
{ "helpDocs": ["docs/user-guide/**", "FAQ.md"] }
```

or pass `explain index --help-docs "docs/user-guide/**,FAQ.md"`. `explain index` prints which docs user mode may quote.

**Upgrading from 0.3 or earlier:** older indexes have no help-doc list, so user mode answers from the visible page only until you run `explain index` again (`explain doctor` warns about this). If your user docs live somewhere other than the defaults, add `explain.config.json` first.

## Safety

- **User mode never sends code to the AI**, only the help docs above and the visible page. Developer mode requires the dev token (compared in constant time) unless the server is in `--dev open` mode, which is only allowed on localhost.
- **Secrets are removed before anything is sent to the AI**: private keys, connection-string passwords, bearer tokens, JWTs, cloud and API keys (AWS, GitHub, Stripe, OpenAI, Anthropic, Slack, Google…), and values assigned to names like `password` or `api_key`. This happens when the index is built and again on every request (code, docs, git history, diffs in `explain bugs`, files given to `explain <file>`, page content in the widget). It is pattern-based: an unusual secret format can still slip through, so keep real secrets out of source code. Line numbers are never changed.
- The index contains source code (secrets redacted). Serve it only from your own server; `.explain/` is git-ignored by default. `explain index --no-source` builds a code-free index for user-mode-only deployments.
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
- [x] Two modes: user help / developer code explanations, with dev token
- [x] Lenses: what, how, why, design, improve, trace flow; architecture overview
- [x] Local models via any OpenAI-compatible endpoint
- [x] AGENTS.md snippet and PR template for "why notes"
- [x] One-command setup (`init`) and health check (`doctor`)
- [x] Bug hunting: changes, branches, files, features; CI gate
- [x] graphify (tree-sitter) knowledge graph integration
- [ ] Let the model pull more code on demand (search/read tools) for very large repos
- [ ] Open `file:line` sources directly in VS Code / JetBrains
- [ ] VS Code extension
- [ ] Python/Go/Java server adapters (today: run `explain serve` alongside)

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Adding a language is usually one entry in `src/indexer/languages.js`.

MIT licensed.
