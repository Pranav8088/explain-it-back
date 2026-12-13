// Where the Rust engine binary is, and why it is not when it is not. Never throws.
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const exeName = (platform = process.platform) => (platform === 'win32' ? 'explain-engine.exe' : 'explain-engine');
/** Platform folders inside the package: engine/bin/<platform>-<arch>/explain-engine[.exe] (filled by the release build). */
export const platformDir = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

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
  if (isFile(packaged)) return { path: packaged, source: 'package' };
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
