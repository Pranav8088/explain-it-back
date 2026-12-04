# explain-it-back

An AI helper that helps people **understand** what they are looking at: a chatbot widget for any web page, and a CLI for code and terminal output. Bring your own API key; nothing is sent anywhere else.

Made for freshers and non-experts who get AI-generated code or an unfamiliar app and can't tell how it works.

## 1. Page widget

```html
<script type="module" src="widget/explain-widget.js"></script>
<explain-widget></explain-widget>
```

A chat icon appears bottom-right. It does these things:

| Feature | Needs a key? |
|---|---|
| Navigate by words: "go to pricing", "click subscribe", "scroll to faq", "back" | No |
| Ask about the page ("what does this page do?") | Yes |
| 🎯 Pick any element and have it explained | Yes |
| 🎤 Talk instead of typing (browser speech-to-text; hidden where unsupported) | No (the question still needs a key) |
| Read answers aloud (browser speech synthesis, toggle in ⚙) | No |

Click ⚙, choose a provider (Anthropic or OpenAI), paste your key. It is saved in this browser's `localStorage` and sent only to that provider.

**Shipping it in a real product?** Don't ask users for keys. Set `proxy-url="https://your-server/ask"`; the widget then POSTs `{system, messages}` to your server and expects `{text}` back, so the key stays on your server.

Try the demo: `npm run demo`, then open <http://localhost:4173/demo/>.

## 2. CLI (terminal / IDE terminal)

```bash
export ANTHROPIC_API_KEY=...        # or OPENAI_API_KEY
node cli/explain.js src/app.ts                      # explain a file + the files it imports
node cli/explain.js src/app.ts -q "why async here?"
npm test 2>&1 | node cli/explain.js --stdin         # explain a failing command
node cli/explain.js src/app.ts --dry-run            # see exactly what would be sent
```

`npm link` once and the command is just `explain`.

The prompt asks for: what it does, how it works step by step (with line numbers), which lines are risky, and which concepts to learn first.

### Giving the AI better context (code-graph tools)

The built-in graph follows relative imports in JS/TS and Python. For anything richer, plug in an external tool with `--context-cmd`; its output is added to the prompt, and `{file}` becomes the file path:

```bash
node cli/explain.js src/app.ts --context-cmd "your-code-graph-tool {file}"
```

Any tool that prints text works. I haven't wired up a specific one yet; if you have a tool in mind (graphify, ponytail, ...), open an issue with its command line and I'll add a tested recipe.

## Tests

```bash
npm test          # unit: navigation parsing, LLM requests, import graph, CLI
npm run test:e2e  # Playwright: real Chromium against the demo (navigation, picker, voice, key handling)
```

## Safety notes

- Page text and code are sent to your chosen AI provider. Don't use it on pages with secrets.
- Page content is treated as untrusted data in the prompt, and replies are rendered as plain text, never HTML.
- A key stored in `localStorage` can be read by any script on the same site. That's fine for personal use and a reason to use `proxy-url` in production.

## Roadmap

- [ ] Recipes for specific code-graph tools
- [ ] "Explain it back" mode: the assistant quizzes you on the code instead of just explaining it
- [ ] AGENTS.md snippet and PR template so coding agents leave a short "why note" with every change
- [ ] VS Code extension on top of the CLI

MIT licensed.
