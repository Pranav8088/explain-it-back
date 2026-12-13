// Clean installation from the REAL tarball, as a user would do it: npm pack, install into an empty project, run the CLI.
// Verifies: the package installs with no build step and no Rust, the CLI starts, the packaged engine verifies and runs,
// `explain trace` works from the installed copy, and development-only files are not shipped.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' && cmd.endsWith('.cmd'), ...o });

const packDir = mkdtempSync(join(tmpdir(), 'eib-pack-'));
const packOut = JSON.parse(sh(npm, ['pack', '--json', '--pack-destination', packDir], { cwd: ROOT }));
const files = packOut[0].files.map((f) => f.path);
const tgz = join(packDir, packOut[0].filename);
assert.ok(files.includes('cli/explain.js') && files.includes('src/trace/register.js') && files.includes('widget/workspace.js'));
assert.ok(files.some((f) => f.startsWith('engine/bin/') && f.endsWith('manifest.json')), 'the prebuilt engine and its manifest are in the package');
for (const bad of [/^engine\/target\//, /^engine\/crates\//, /^test\//, /^scripts\//, /\.env$/, /\.tgz$/, /^\.explain\//]) assert.equal(files.some((f) => bad.test(f)), false, `${bad} must not be shipped`);
console.log(`packed ${files.length} files, ${(packOut[0].size / 1024).toFixed(0)} kB`);

const project = mkdtempSync(join(tmpdir(), 'eib-install-'));
writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'victim', version: '1.0.0', private: true }));
sh(npm, ['install', tgz, '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: project, stdio: 'pipe' });
const pkg = join(project, 'node_modules', 'explain-it-back');
assert.ok(existsSync(join(pkg, 'cli', 'explain.js')));
const bin = join(project, 'node_modules', 'explain-it-back', 'cli', 'explain.js');
assert.match(sh(process.execPath, [bin, '--help']), /explain trace/);

// An app of the user's, an index, and doctor: the engine must be found in the PACKAGE and verified.
mkdirSync(join(project, 'app'));
writeFileSync(join(project, 'app', 'server.js'), "const http = require('node:http');\nfunction hello() { return 'hi'; }\nconst s = http.createServer((req, res) => { res.end(hello()); });\ns.listen(0, '127.0.0.1', () => console.log('LISTENING ' + s.address().port));\n");
writeFileSync(join(project, 'app', 'package.json'), '{"type":"commonjs"}');
const out = [];
const doctor = spawn(process.execPath, [bin, 'doctor'], { cwd: join(project, 'app'), env: { ...process.env, EXPLAIN_NO_DOTENV: '1', EXPLAIN_ENGINE_PATH: '' } });
doctor.stdout.on('data', (d) => out.push(String(d)));
await new Promise((r) => doctor.on('exit', r));
const text = out.join('');
if (/Rust engine .* is healthy/.test(text)) console.log('engine: healthy, source package');
assert.match(text, /Rust engine 0\.1\.0 \(protocol 1, package\) is healthy/, `doctor should verify and start the packaged engine:\n${text}`);

// explain trace from the installed copy, against a stub server that accepts spans.
let spans = 0;
const http = await import('node:http');
const stub = http.createServer((req, res) => { if (req.url.endsWith('/config')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ unlocked: true, access: 'open' })); } let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { spans += JSON.parse(b).events.filter((e) => e.type === 'span').length; } catch { /* ignore */ } res.setHeader('content-type', 'application/json'); res.end('{"accepted":1}'); }); });
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const t = spawn(process.execPath, [bin, 'trace', '--server', `http://127.0.0.1:${stub.address().port}`, '--', process.execPath, 'server.js'], { cwd: join(project, 'app'), env: { ...process.env, EXPLAIN_NO_DOTENV: '1' } });
let tout = '';
const port = await new Promise((resolve, reject) => { t.stdout.on('data', (d) => { tout += d; const m = /LISTENING (\d+)/.exec(tout); if (m) resolve(Number(m[1])); }); setTimeout(() => reject(new Error(`no start: ${tout}`)), 15000); });
await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
for (let i = 0; i < 40 && !spans; i++) await new Promise((r) => setTimeout(r, 100));
t.kill(); stub.close();
assert.ok(spans >= 2, `spans reached the server from the installed package: ${spans}`);
console.log(`clean install: OK (${spans} spans recorded from the installed package)`);
