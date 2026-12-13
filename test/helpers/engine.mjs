// Finds the engine binary for tests, building it first when Rust is installed. Returns null when there is none.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveEngineBinary } from '../../src/engine/binary.js';

const ROOT = join(import.meta.dirname, '..', '..');
let cached;

export function ensureEngineBinary() {
  if (cached !== undefined) return cached;
  let found = resolveEngineBinary({ env: { ...process.env, EXPLAIN_ENGINE: undefined } });
  const cargoBin = join(homedir(), '.cargo', 'bin');
  const env = { ...process.env, PATH: `${cargoBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}` };
  if (!found.path && existsSync(join(ROOT, 'engine', 'Cargo.toml'))) {
    try { execFileSync('cargo', ['build', '--release', '--locked'], { cwd: join(ROOT, 'engine'), env, stdio: 'pipe', timeout: 600_000 }); } catch { /* no cargo: tests skip with a reason */ }
    found = resolveEngineBinary({ env: { ...process.env, EXPLAIN_ENGINE: undefined } });
  }
  cached = found.path || null;
  return cached;
}

export const SKIP_ENGINE = ensureEngineBinary() ? false : 'no engine binary (install Rust and run: npm run engine:build)';
