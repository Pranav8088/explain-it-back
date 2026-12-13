// Builds the engine for THIS platform and places it where the npm package looks for it:
//   engine/bin/<platform>-<arch>/explain-engine[.exe]  +  engine/bin/manifest.json {key: {file, sha256, version}}
// Run once per supported platform (CI matrix) before `npm pack`. Users never need Rust: they get the binary.
// The manifest is how the client VERIFIES a packaged binary before running it.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const exe = process.platform === 'win32' ? 'explain-engine.exe' : 'explain-engine';
const key = `${process.platform}-${process.arch}`;
const env = { ...process.env, PATH: `${join(homedir(), '.cargo', 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}` };
execFileSync('cargo', ['build', '--release', '--locked', '--manifest-path', join(ROOT, 'engine', 'Cargo.toml')], { stdio: 'inherit', env });
const built = join(ROOT, 'engine', 'target', 'release', exe);
const destDir = join(ROOT, 'engine', 'bin', key);
mkdirSync(destDir, { recursive: true });
copyFileSync(built, join(destDir, exe));
const sha256 = createHash('sha256').update(readFileSync(built)).digest('hex');
const version = execFileSync(built, ['--version'], { encoding: 'utf8' }).trim();
const manifestPath = join(ROOT, 'engine', 'bin', 'manifest.json');
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
manifest[key] = { file: `${key}/${exe}`, sha256, version };
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`packaged ${key}: ${version}\n  sha256 ${sha256}`);
