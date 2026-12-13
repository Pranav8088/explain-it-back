import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { extractImports, buildGraph } from '../../cli/graph.js';

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'eib-'));
  mkdirSync(join(d, 'lib'));
  writeFileSync(join(d, 'main.js'), "import { a } from './lib/a.js';\nimport fs from 'node:fs';\nconst b = require('./lib/b');\n");
  writeFileSync(join(d, 'lib/a.js'), "export const a = 1;\nexport * from './c.js';\n");
  writeFileSync(join(d, 'lib/b.js'), 'module.exports = 2;\n');
  writeFileSync(join(d, 'lib/c.js'), 'export const c = 3;\n');
  writeFileSync(join(d, 'svc.py'), 'from .util import helper\nimport os\n');
  writeFileSync(join(d, 'util.py'), 'def helper(): pass\n');
  return d;
}

test('extractImports keeps only relative specifiers', () => {
  assert.deepEqual(extractImports("import x from './x'; import y from 'react'; require('../z')", 'a.ts'), ['./x', '../z']);
  assert.deepEqual(extractImports('from .util import helper\nfrom pkg import q', 'a.py'), ['./util']);
});

test('buildGraph follows imports to the requested depth', () => {
  const d = fixture();
  const rel = (f) => f.path.slice(d.length + 1).split(sep).join('/'); // OS-independent
  const g1 = buildGraph(join(d, 'main.js'), { depth: 1 });
  assert.deepEqual(g1.files.map(rel), ['main.js', 'lib/a.js', 'lib/b.js']);
  const g2 = buildGraph(join(d, 'main.js'), { depth: 2 });
  assert.ok(g2.files.some((f) => rel(f) === 'lib/c.js'));
  assert.equal(buildGraph(join(d, 'main.js'), { depth: 0 }).files.length, 1);
  assert.deepEqual(buildGraph(join(d, 'svc.py')).files.map(rel), ['svc.py', 'util.py']);
});

test('CLI --dry-run prints a prompt with numbered lines, neighbours and context-cmd output', () => {
  const d = fixture();
  const out = execFileSync('node', [join(import.meta.dirname, '../../cli/explain.js'), join(d, 'main.js'), '--dry-run', '-q', 'why?', '--context-cmd', 'echo GRAPH-OUTPUT {file}'], { encoding: 'utf8' });
  assert.match(out, /<main_file path=/);
  assert.match(out, /\n\s+1\s+import \{ a \}/);
  assert.match(out, /<imported_file path="[^"]*lib\/a.js"/);
  assert.match(out, /GRAPH-OUTPUT .*main\.js/);
  assert.match(out, /why\?/);
});

test('--context-cmd passes the file as one clean argument on every OS (no literal quotes)', () => {
  const d = fixture();
  const out = execFileSync('node', [join(import.meta.dirname, '../../cli/explain.js'), join(d, 'main.js'), '--dry-run', '--context-cmd', 'node -p "\'ARG=\' + process.argv[1]" {file}'], { encoding: 'utf8' });
  assert.ok(out.includes(`ARG=${join(d, 'main.js')}\n`), out.split('<extra_context>')[1]);
});

test('CLI --stdin dry-run and missing-key error', () => {
  const out = execFileSync('node', [join(import.meta.dirname, '../../cli/explain.js'), '--stdin', '--dry-run'], { input: 'TypeError: x is undefined', encoding: 'utf8' });
  assert.match(out, /<terminal_output>\nTypeError: x is undefined/);
  assert.throws(() => execFileSync('node', [join(import.meta.dirname, '../../cli/explain.js'), '--stdin'], { input: 'x', env: { PATH: process.env.PATH, EXPLAIN_NO_DOTENV: '1' }, stdio: 'pipe' }), /ANTHROPIC_API_KEY/);
});
