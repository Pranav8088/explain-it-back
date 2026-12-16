# Contributing

Thanks for helping people understand the code they ship. No build step, no runtime dependencies: Node 20+ is enough.

```bash
npm test                                   # fast unit tests
npx playwright install chromium && npm run test:e2e   # browser tests
npm run demo                               # try it by hand (needs an AI key for answers)
```

## Where things live

| Path | What it does |
|---|---|
| `src/indexer/languages.js` | per-language patterns: symbols, imports, comment style |
| `src/indexer/extract.js` | per-file extraction: symbol bodies, routes, frontend API calls, UI strings/handlers, secret redaction |
| `src/indexer/build.js` | walks the repo, resolves imports, links calls, routes and frontend calls; writes the index |
| `src/retrieve.js` | screen element → code, flow tracing, keyword search (BM25), context for each mode |
| `src/prompts.js` | system prompts: the developer lenses and the architecture overview |
| `server/explain-server.js` | HTTP handler: auth (dev token), validation, rate limit, retrieval + AI call |
| `widget/explain-widget.js` | the `<explain-widget>` web component (no framework) |
| `cli/` | `explain` command |
| `demo/shop/` | small full-stack demo app used by the e2e tests (not shipped) |
| `test/fixtures/login-app/` | tiny sign-in sample app used only to test the click investigation (not shipped) |
| `engine/` | optional Rust engine (tree-sitter, C# resolution); `npm run engine:build`, `npm run engine:test` |

## Adding a language

Add an entry to `LANGS`/`BY_EXT` in `src/indexer/languages.js`:

```js
const MYLANG = {
  name: 'mylang',
  symbols: [{ kind: 'function', re: /^(\s*)fn\s+(\w+)/ }],   // group 1 = indentation, group 2 = name
  imports: [/^\s*import\s+([\w.]+)/gm],
  comment: /^\s*\/\/+\s?/,
};
```

Symbol bodies are found by indentation, so most languages need nothing else. Add a fixture file to the polyglot repo in `test/unit/indexer.test.mjs` and assert that its symbols are found.

## Adding a web framework

- **Server routes**: add a regex to `ROUTE_RES` in `extract.js` (group order: method, path; or set `swap: true`). If the framework declares a prefix once per file, add it to `FILE_PREFIX`.
- **Frontend calls**: add a regex to `CLIENT_RES`.
- **UI event handlers** (how a button names its handler): add a regex to `UI_HANDLER`.

Test with a real project before opening a PR. `node cli/explain.js index <repo> --out /tmp/ix.json`, then `node cli/explain.js ask "<question>" --index /tmp/ix.json --dry-run` shows exactly what the model would see.

## Principles

- **Grounded**: answers cite `file:line`; "why" is either recorded (comment, commit, doc) or clearly marked as inferred.
- **Safe by default**: every route that reads the repository needs developer access; secrets are redacted at index time; model output is never rendered as HTML.
- **Plain words first** for beginners, with the technical term in parentheses.
- **No runtime dependencies** unless there is no other way.
