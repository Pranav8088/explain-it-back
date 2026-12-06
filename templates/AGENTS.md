<!-- explain-it-back: paste this section into your repo's AGENTS.md (or CLAUDE.md, .cursorrules, copilot-instructions.md). -->

## Leave a "why note" with every change

People who did not write this code (including juniors and future you) have to understand it. With every change, write a short **why note** in the pull request description, or in the final message if there is no PR. Use this format:

```
### Why note
- **What changed:** one or two sentences, in plain words.
- **Why:** the problem or request this solves. Link the issue if there is one.
- **How it works:** the main steps, citing files and functions (`path/file.ts:42`).
- **Watch out for:** lines that would break something if changed, and any assumptions.
- **Concepts to know:** terms a beginner should look up first (e.g. debounce, idempotency, JWT).
- **How I checked it:** tests run, commands, or manual steps, with the result.
```

Rules:
- Explain the code that is actually in the diff. Do not describe things you did not change.
- Prefer plain words over jargon. If you must use a term, it goes in "Concepts to know".
- Keep it under about 15 lines. Point to code instead of pasting it.
- If you are unsure why something existing works the way it does, say so instead of guessing.
