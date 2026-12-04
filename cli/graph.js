// Small local dependency graph so the model sees a file's neighbours, not just the file.
// Handles relative imports in JS/TS and Python. For richer graphs, plug in an external
// tool with --context-cmd (see README).
import { readFileSync, statSync } from 'node:fs';

const isFile = (f) => { try { return statSync(f).isFile(); } catch { return false; } };
import { dirname, extname, join, resolve } from 'node:path';

const JS_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const PY_RE = /^\s*from\s+(\.+)([\w.]*)\s+import\s/gm;
const JS_EXT = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts', '/index.tsx'];

export function extractImports(source, file) {
  const out = [];
  if (extname(file) === '.py') {
    for (const m of source.matchAll(PY_RE)) {
      const up = m[1].length - 1;
      const rel = (up ? '../'.repeat(up) : './') + m[2].replaceAll('.', '/');
      if (m[2]) out.push(rel);
    }
    return out;
  }
  for (const m of source.matchAll(JS_RE)) {
    const spec = m[1] || m[2] || m[3] || m[4];
    if (spec && spec.startsWith('.')) out.push(spec);
  }
  return out;
}

export function resolveImport(fromFile, spec, exists = isFile) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = extname(fromFile) === '.py' ? [`${base}.py`, join(base, '__init__.py')] : JS_EXT.map((e) => base + e);
  return candidates.find((c) => exists(c)) || null;
}

/** Breadth-first walk from entry. Returns files (entry first) and edges [from, to]. */
export function buildGraph(entry, { depth = 1, maxFiles = 8, read = (f) => readFileSync(f, 'utf8'), exists = isFile } = {}) {
  const start = resolve(entry);
  const files = [];
  const edges = [];
  const seen = new Set([start]);
  let frontier = [start];
  for (let d = 0; d <= depth && frontier.length; d++) {
    const next = [];
    for (const f of frontier) {
      if (files.length >= maxFiles) break;
      let content;
      try { content = read(f); } catch { continue; }
      files.push({ path: f, content });
      if (d === depth) continue;
      for (const spec of extractImports(content, f)) {
        const target = resolveImport(f, spec, exists);
        if (!target) continue;
        edges.push([f, target]);
        if (!seen.has(target)) { seen.add(target); next.push(target); }
      }
    }
    frontier = next;
  }
  return { files, edges };
}
