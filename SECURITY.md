# Security

mikiwame is a local developer tool. It reads your repository, records your app's execution, and (only with your approval) sends redacted excerpts to an AI provider you configure. This document describes what it does and does not protect. It is **not** a security certification and has had no independent audit.

## Reporting a vulnerability
Please report privately to the maintainers through GitHub's "Report a vulnerability" (Security tab) on the project repository, not in a public issue. Include the version (`npm ls mikiwame`), what you did and what happened.

## What leaves your machine
- **Only** model requests to the provider you configured, and **only after you approve** (consent is per provider and host, and revocable). A provider on this machine (localhost/private network) is not external and needs no consent.
- Requests contain redacted code excerpts, docs, recorded steps (names, files, lines, timings), your question, and for fix proposals the suspect source windows. They never contain your API keys, `.env` files or key files.
- No telemetry. No cloud backend. Nothing else makes outbound requests.

## Secret handling
Secrets are masked by pattern before storage, logging, export, and model requests: private keys, connection-string passwords, bearer/basic tokens, JWTs, cookies, authorization headers, cloud/API keys, webhook URLs, and values of secret-named variables. Recorded traces never include request or response bodies, headers, or typed values. Pattern matching can miss unusual formats; keep real secrets out of source.

## Local access
The server binds to `127.0.0.1` by default. Every route that reads the repository requires a developer token or local-only open mode (which refuses non-local hosts and proxied requests). Tokens are compared in constant time and failures are rate limited. Source is only served for indexed, non-secret files inside the repository (symlinks resolved). Request sizes and rates are limited.

## Changing your files
Only a fix you confirm is written. Paths are validated, files must be unchanged since the proposal, writes are atomic, originals are backed up in `.explain/backups/`, and rollback is available. Verification runs your own `npm test`, which executes your project's code with your user's permissions: only run it on code you trust.

## Your API key
- Each person supplies their own key. The package contains none.
- Preferred: an environment variable (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`). A `.env` in the project is also read, for the key, `EXPLAIN_PROVIDER`, `EXPLAIN_MODEL` and a base URL that points at your own machine (Ollama). The CLI tells you when a key came from `.env`.
- A project file is untrusted. Anything else in a project `.env` (a remote base URL, `EXPLAIN_ENGINE_PATH`, embeddings URL, `NODE_OPTIONS`, tokens) is ignored and reported. To use a remote gateway, set `EXPLAIN_BASE_URL` in your own environment; sending to it still needs your consent, which names the host.
- The server makes every provider request. The browser never receives the key, and the server takes no key or URL from a request. Browser-direct mode is off unless the page opts in with `unsafe-direct-browser`.
- Your consent is stored in `~/.explain-it-back/consent/`, not in the project, so a repository cannot ship its own consent.
- Your provider keys and the developer token are not passed to the project's tests, the Rust engine or graphify.

## Stored data
Everything except your consent (see above) is in `<project>/.explain/` (git-ignored; files are created user-readable only where the OS supports it). Inspect with `mikiwame data`; delete with `mikiwame data delete <kind> --yes`. Backups in `.explain/backups/` are verbatim copies of files you changed and may contain whatever those files contain.

## Known limits
- Self-review only: see `docs/architecture/security-review.md`.
- A dependency-free design keeps the supply chain small, but the package runs with your permissions.
- Do not expose the server to a network without a strong developer token and TLS in front of it.
