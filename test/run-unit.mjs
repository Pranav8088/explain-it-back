// Runs every test/unit/*.test.mjs. A script instead of a shell glob: Windows shells do not expand globs, and
// Node only expands test globs itself from version 21. Extra arguments are passed to `node --test`
// (e.g. reporters in CI).
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = new URL('./unit/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => fileURLToPath(new URL(f, dir)));
// Hermetic: a developer's .env (real API keys, a chosen provider) must never reach the tests or a paid API.
const env = { ...process.env, EXPLAIN_NO_DOTENV: '1' };
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit', env });
process.exit(r.status ?? 1);
