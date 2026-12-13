// The Rust code-intelligence slice (tree-sitter) through the real engine process, against the JavaScript extractor.
// Parity is a CONTRACT on a fixed corpus (test/fixtures/parity), not a snapshot of this repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EngineClient } from '../../src/engine/client.js';
import { parseProject, parseWithJs } from '../../src/engine/parse.js';
import { ensureEngineBinary, SKIP_ENGINE } from '../helpers/engine.mjs';

const skip = SKIP_ENGINE;
const CORPUS = join(import.meta.dirname, '..', 'fixtures', 'parity');
const mk = (o = {}) => new EngineClient({ binary: ensureEngineBinary(), env: { EXPLAIN_ENGINE_DIAGNOSTICS: '1' }, ...o });
const raw = async (c, params, o = {}) => { const files = []; const stats = await c.request('index.parse', params, { ...o, onProgress: (d) => { if (d.kind === 'files') files.push(...d.files); o.onProgress?.(d); } }); return { files, ...stats }; };
/** 1-based line of the first line of a fixture that contains `needle`: expectations follow the fixture, not a hand count. */
const L = (file, needle) => readFileSync(join(CORPUS, file), 'utf8').split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;
const by = (files) => Object.fromEntries(files.map((f) => [f.path, f]));
const sym = (f) => f.symbols.map((s) => `${s.kind}:${s.name}@${s.line}`);

test('Rust finds definitions with exact lines, kinds, parents, async and export flags', { skip }, async () => {
  const c = mk();
  try {
    const { files, stats } = await raw(c, { root: CORPUS, paths: ['server.js', 'lib.js', 'types.ts'] });
    assert.equal(stats.files, 3);
    const s = by(files)['server.js'];
    const got = new Set(sym(s));
    const at = (needle) => L('server.js', needle);
    for (const want of [`class:Service@${at('export class Service')}`, `method:constructor@${at('constructor(db)')}`, `method:state@${at('get state()')}`, `method:load@${at('async #load')}`, `method:run@${at('async run(')}`, `method:make@${at('static make')}`, `function:handle@${at('export async function handle')}`, `function:arrow@${at('const arrow')}`, `property:log@${at('log: (m)')}`, `method:retry@${at('retry()')}`, `function:legacy@${at('module.exports.legacy')}`, `function:dynamic@${at('const dynamic')}`]) assert.ok(got.has(want), `${want} in ${[...got].join(' ')}`);
    assert.equal(s.symbols.find((x) => x.name === 'load').parent, 'Service', '#load is reported as load, owned by Service (the JS extractor strips the # too)');
    const handle = s.symbols.find((x) => x.name === 'handle');
    assert.deepEqual([handle.async, handle.exported, handle.line, handle.endLine], [true, true, at('export async function handle'), at('return fs.readFileSync') + 1]);
    assert.equal([...got].some((k) => k.includes('notReallyDefined')), false, 'code inside a string is a string');
    assert.equal(s.symbols.some((x) => x.name === 'ids'), true, 'a generator is a function (flagged, so tools can treat it specially)');
    assert.equal(s.symbols.find((x) => x.name === 'ids').generator, true);
    const specs = s.imports.map((i) => `${i.kind}:${i.spec}`);
    assert.deepEqual(specs, ['import:node:http', 'import:./lib.js', 'require:node:fs', 'dynamic:./lazy.js']);
    assert.ok(s.calls.some((x) => x.from === 'handle' && x.name === 'send' && !x.member));
    assert.ok(s.calls.some((x) => x.from === 'run' && x.name === 'helper'));
    assert.ok(s.calls.some((x) => x.from === 'load' && x.name === 'find' && x.member && x.object === undefined), 'this.db.find: the object is a member chain, not a plain identifier');
    const lib = by(files)['lib.js'];
    assert.deepEqual(lib.exports.map((e) => e.name).sort(), ['aliasedHelper', 'helper']);
    assert.ok(lib.imports.some((i) => i.kind === 'reexport' && i.spec === './more.js'));
    const ts = by(files)['types.ts'];
    for (const want of ['interface:User@1', 'type:Id@2', 'enum:Color@3', 'class:Repo@4', `method:count@${L('types.ts', 'count()')}`, `function:load@${L('types.ts', 'export const load')}`]) assert.ok(sym(ts).includes(want), `${want} in ${sym(ts)}`);
  } finally { await c.stop(); }
});

test('PARITY: every real definition the JavaScript extractor finds, Rust finds at the same line; differences are documented', { skip }, async () => {
  const c = mk();
  try {
    const paths = ['server.js', 'lib.js'];
    const rust = by((await raw(c, { root: CORPUS, paths })).files);
    const js = by(parseWithJs({ root: CORPUS, paths }).files);
    const jsOnly = []; let shared = 0; let rustOnly = 0;
    for (const p of paths) {
      const r = new Set(rust[p].symbols.map((x) => `${x.name}@${x.line}`));
      const j = new Set(js[p].symbols.map((x) => `${x.name}@${x.line}`));
      for (const k of j) { if (r.has(k)) shared++; else jsOnly.push(`${p} ${k}`); }
      for (const k of r) if (!j.has(k)) rustOnly++;
    }
    // Documented differences. JS-only are the regex extractor's FALSE POSITIVES (a multi-line call `send(res, 200, {`
    // read as a method definition, and a definition inside a template string). Rust-only are definitions it misses.
    assert.deepEqual(jsOnly.sort(), [`server.js notReallyDefined@${L('server.js', 'function notReallyDefined')}`, `server.js send@${L('server.js', 'send(res, 200')}`], jsOnly.join(' | '));
    assert.ok(shared >= 8, `shared definitions: ${shared}`);
    assert.ok(rustOnly >= 3, `Rust also finds what the regexes miss (getters, object callbacks, nested): ${rustOnly}`);
    // imports agree
    for (const p of paths) assert.deepEqual([...new Set(rust[p].imports.map((i) => i.spec))].sort(), [...new Set(js[p].imports.map((i) => i.spec))].sort(), `${p}: same import targets`);
  } finally { await c.stop(); }
});

test('a file with syntax errors still reports what it can, and says it may be incomplete', { skip }, async () => {
  const c = mk();
  try {
    const f = (await raw(c, { root: CORPUS, paths: ['broken.js'] })).files[0];
    assert.equal(f.hasErrors, true);
    assert.ok(f.symbols.some((s) => s.name === 'fine'));
  } finally { await c.stop(); }
});

test('paths are confined to the root: traversal, absolute paths, symlink escapes and secret files are skipped with a reason, never read', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'eib-ix-root-'));
  const outside = mkdtempSync(join(tmpdir(), 'eib-ix-out-'));
  writeFileSync(join(root, 'ok.js'), 'export function ok() {}\n');
  writeFileSync(join(root, '.env'), 'export function leaked() {}\n');
  writeFileSync(join(root, 'server.key'), 'x');
  writeFileSync(join(root, 'bin.js'), Buffer.from([0x66, 0, 0x6f]));
  writeFileSync(join(root, 'big.js'), 'x'.repeat(2000));
  writeFileSync(join(outside, 'stolen.js'), 'export function stolen() {}\n');
  mkdirSync(join(root, 'sub'));
  let linked = true;
  try { symlinkSync(outside, join(root, 'sub', 'link'), 'dir'); } catch { linked = false; }
  const c = mk();
  try {
    const paths = ['ok.js', '../x.js', `${outside.replace(/\\/g, '/')}/stolen.js`, '/etc/passwd', 'C:\\Windows\\win.ini', 'a/../../b.js', '.env', 'server.key', 'bin.js', 'big.js', 'missing.js', 'sub', 'notes.txt', ...(linked ? ['sub/link/stolen.js'] : [])];
    const r = await raw(c, { root, paths, maxBytes: 1000 });
    assert.deepEqual(r.files.map((f) => f.path), ['ok.js']);
    const why = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
    assert.match(why['../x.js'], /leaves the root/);
    assert.match(why['a/../../b.js'], /leaves the root/);
    assert.match(why['/etc/passwd'], /not a relative path/);
    assert.equal(why['.env'], 'secret file');
    assert.equal(why['server.key'], 'secret file');
    assert.equal(why['bin.js'], 'binary');
    assert.equal(why['big.js'], 'too large');
    assert.match(why['missing.js'], /cannot read/);
    assert.ok(why['notes.txt'] && why['sub']);
    if (linked) assert.match(why['sub/link/stolen.js'], /symlink/);
    assert.equal(JSON.stringify(r.files).includes('stolen'), false, 'nothing from outside the root is in the output (the skipped list names the path the caller asked for, nothing more)');
    assert.equal(JSON.stringify(r).includes('leaked'), false, 'the secret file was never opened');
    await assert.rejects(c.request('index.parse', { root: join(root, 'nope'), paths: [] }), (e) => e.code === 'invalid_params');
    await assert.rejects(c.request('index.parse', { root, paths: [1] }), (e) => e.code === 'invalid_params');
    await assert.rejects(c.request('index.parse', { paths: [] }), (e) => e.code === 'invalid_params');
  } finally { await c.stop(); }
});

test('large projects stream in batches (bounded memory) and can be cancelled mid-way', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'eib-ix-big-'));
  const paths = [];
  for (let i = 0; i < 1500; i++) { const p = `d${i % 30}/f${i}.js`; mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), `import x from './y.js';\nexport function f${i}(a) {\n  return x(a) + ${i};\n}\n`.repeat(40)); paths.push(p); }
  const c = mk();
  try {
    const batches = [];
    const r = await raw(c, { root, paths, threads: 4 }, { onProgress: (d) => { if (d.kind === 'files') batches.push(d.files.length); } });
    assert.equal(r.files.length, 1500);
    assert.ok(batches.length >= 15 && Math.max(...batches) <= 100, `batches of at most 100: ${batches.length} batches, max ${Math.max(...batches)}`);
    assert.equal(r.stats.files, 1500);
    assert.equal(new Set(r.files.map((f) => f.path)).size, 1500, 'every file exactly once');
    // cancel part-way
    const ctrl = new AbortController();
    let seen = 0;
    await assert.rejects(c.request('index.parse', { root, paths: [...paths, ...paths, ...paths, ...paths], threads: 1 }, { signal: ctrl.signal, onProgress: (d) => { if (d.kind === 'files') { seen += d.files.length; if (seen >= 200) ctrl.abort(); } } }), (e) => e.kind === 'cancelled');
    const h = await c.health();
    assert.equal(h.status, 'ok');
    await new Promise((res) => setTimeout(res, 300));
    assert.equal((await c.health()).inFlight, 0, 'the engine stopped working on the cancelled request');
  } finally { await c.stop(); }
});

test('parseProject: Rust when available, the JavaScript extractor otherwise, one result shape, nothing dropped', { skip }, async () => {
  const c = mk();
  try {
    const paths = ['server.js', 'lib.js', 'types.ts', 'README-like.md'];
    const viaRust = await parseProject({ root: CORPUS, paths: paths.slice(0, 3), client: c });
    assert.equal(viaRust.via, 'rust');
    assert.equal(viaRust.files.length, 3);
    const viaJs = await parseProject({ root: CORPUS, paths: paths.slice(0, 3), client: null });
    assert.equal(viaJs.via, 'js');
    assert.match(viaJs.fallbackReason, /./);
    assert.equal(viaJs.files.length, 3);
    for (const f of [...viaRust.files, ...viaJs.files]) assert.ok(f.path && f.lang && Array.isArray(f.symbols) && Array.isArray(f.imports));
    // a crashed engine falls back, with the reason
    const dead = new EngineClient({ binary: join(tmpdir(), 'no-engine.exe') });
    const fb = await parseProject({ root: CORPUS, paths: ['server.js'], client: dead });
    assert.equal(fb.via, 'js');
    assert.match(fb.fallbackReason, /could not start/);
  } finally { await c.stop(); }
});
