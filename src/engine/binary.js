// Where the Rust engine binary is, and why it is not when it is not. Never throws.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const exeName = (platform = process.platform) => (platform === 'win32' ? 'explain-engine.exe' : 'explain-engine');
/** Platform folders inside the package: engine/bin/<platform>-<arch>/explain-engine[.exe] (filled by the release build). */
export const platformDir = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/** null if the packaged binary matches the manifest, else the reason it must not be run. */
function verifyPackaged(pkgRoot, key, file) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(pkgRoot, 'engine', 'bin', 'manifest.json'), 'utf8')); } catch { return `the packaged engine for ${key} has no readable manifest.json, so it was not run`; }
  const want = manifest[key]?.sha256;
  if (!want) return `manifest.json has no entry for ${key}, so the packaged engine was not run`;
  const got = createHash('sha256').update(readFileSync(file)).digest('hex');
  return got === want ? null : `the packaged engine for ${key} does not match its recorded checksum (changed or corrupted), so it was not run`;
}

/**
 * Order: EXPLAIN_ENGINE=off (disabled) > EXPLAIN_ENGINE_PATH (explicit; must exist) > packaged binary for this
 * platform > a local `cargo build --release` in engine/target (development checkouts).
 * @returns {{path: string, source: 'env'|'package'|'dev-build'} | {path: null, reason: string}}
 */
export function resolveEngineBinary({ env = process.env, pkgRoot = PKG, platform = process.platform, arch = process.arch } = {}) {
  if (env.EXPLAIN_ENGINE === 'off') return { path: null, reason: 'disabled by EXPLAIN_ENGINE=off' };
  if (env.EXPLAIN_ENGINE_PATH) {
    return isFile(env.EXPLAIN_ENGINE_PATH)
      ? { path: env.EXPLAIN_ENGINE_PATH, source: 'env' }
      : { path: null, reason: `EXPLAIN_ENGINE_PATH points to a file that does not exist: ${env.EXPLAIN_ENGINE_PATH}` };
  }
  const packaged = join(pkgRoot, 'engine', 'bin', platformDir(platform, arch), exeName(platform));
  if (isFile(packaged)) {
    // A packaged binary is only run if it is the one the release recorded: its SHA-256 must match engine/bin/manifest.json.
    const bad = verifyPackaged(pkgRoot, platformDir(platform, arch), packaged);
    if (bad) return { path: null, reason: bad };
    return { path: packaged, source: 'package' };
  }
  const dev = join(pkgRoot, 'engine', 'target', 'release', exeName(platform));
  if (isFile(dev)) return { path: dev, source: 'dev-build' };
  const hasSource = existsSync(join(pkgRoot, 'engine', 'Cargo.toml'));
  return {
    path: null,
    reason: hasSource
      ? `no engine binary for ${platform}-${arch} (build it with: npm run engine:build)`
      : `no prebuilt engine binary for ${platform}-${arch} in this install`,
  };
}
