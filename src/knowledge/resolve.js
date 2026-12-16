// Turns references ("calls something named X", "imports './x'", "POSTs /api/y") into edges with provenance.
// The rule this module exists for: a relationship is only "verified" when syntax, imports or a framework rule prove
// it. A unique name match is "inferred". Several candidates are "ambiguous": kept with their candidates, never picked.
import { posix } from 'node:path';
import { routeMatch } from '../indexer/build.js';
import { confidenceOf } from './provenance.js';

const noExt = (p) => p.replace(/(\.blade)?\.[^./]+$/, '');
const CALLABLE = new Set(['function', 'method', 'component', 'class']);
const TYPES = new Set(['class', 'interface', 'type']);
const RENDERABLE = new Set(['component', 'function', 'class']);
const CODE = new Set(['function', 'method', 'component', 'class', 'interface', 'type', 'variable']);
const KINDS_FOR = { CALLS: CALLABLE, TESTS: CALLABLE, TRIGGERS: CALLABLE, ROUTES_TO: CALLABLE, HANDLES: CALLABLE, USES: CALLABLE, EXTENDS: TYPES, IMPLEMENTS: TYPES, RENDERS: RENDERABLE, DOCUMENTS: CODE };
const MAX_CANDIDATES = 8;

/** Resolves import specifiers to repo files. Returns {path, provenance} or null. */
export function makePathResolver(paths) {
  const set = new Set(paths);
  const byStem = new Map();
  const byLast = new Map(); // last path segment (no extension) -> stems, for suffix lookups without scanning everything
  const addStem = (stem, p) => {
    (byStem.get(stem) || byStem.set(stem, []).get(stem)).push(p);
    const last = stem.split('/').pop();
    (byLast.get(last) || byLast.set(last, new Set()).get(last)).add(stem);
  };
  for (const p of paths) {
    addStem(noExt(p), p);
    const folder = noExt(p).replace(/\/(index|__init__|mod|main)$/, '');
    if (folder !== noExt(p)) addStem(folder, p);
  }
  const suffix = (stem) => {
    const last = stem.split('/').pop();
    const hits = [...(byLast.get(last) || [])].filter((k) => k === stem || k.endsWith('/' + stem));
    return [...new Set(hits.flatMap((k) => byStem.get(k)))];
  };
  const fromStem = (stem, provenance) => {
    const hit = byStem.get(stem);
    return hit ? { path: hit[0], provenance } : null;
  };
  return (spec, from, { markup = false } = {}) => {
    spec = String(spec || '').trim();
    if (!spec || /^(?:[a-z]+:|\/\/|data:|#)/i.test(spec)) return null;
    const dir = posix.dirname(from);
    const relative = /^\.\.?\//.test(spec) || (markup && !spec.startsWith('/') && !spec.startsWith('@'));
    if (relative) {
      const base = posix.normalize(posix.join(dir, spec.split(/[?#]/)[0]));
      if (set.has(base)) return { path: base, provenance: 'extracted' };
      return fromStem(noExt(base), 'extracted') || fromStem(base, 'extracted');
    }
    if (from.endsWith('.py') && spec.startsWith('.')) {
      const up = spec.match(/^\.+/)[0].length - 1;
      let d = dir;
      for (let i = 0; i < up; i++) d = posix.dirname(d);
      const rest = spec.replace(/^\.+/, '').replaceAll('.', '/');
      return fromStem(posix.normalize(posix.join(d, rest)), 'extracted');
    }
    let s = spec.replace(/^@\//, 'src/').replace(/^~\//, '').replace(/^crate::/, 'src::').replace(/::/g, '/').replace(/\\/g, '/');
    const aliased = s !== spec && /^(@\/|~\/)/.test(spec);
    if (!s.includes('/') && !/\.\w+$/.test(s)) s = s.replaceAll('.', '/');
    else if (/^[\w.]+$/.test(s) && !/\.(js|ts|h|hpp|php|rb|py|dart|go)$/.test(s)) s = s.replaceAll('.', '/');
    s = s.replace(/^\/+/, '');
    if (set.has(s)) return { path: s, provenance: aliased ? 'heuristic' : 'extracted' };
    const exact = byStem.get(noExt(s));
    if (exact?.length === 1) return { path: exact[0], provenance: aliased ? 'heuristic' : 'import-resolved' };
    // Java-style imports may name a class member: try dropping trailing segments, then a unique suffix match.
    const parts = noExt(s).split('/');
    for (let n = parts.length; n >= Math.max(1, parts.length - 2); n--) {
      const hits = suffix(parts.slice(0, n).join('/')).filter((p) => p !== from);
      if (hits.length === 1) return { path: hits[0], provenance: 'heuristic' };
      if (hits.length > 1) return { path: null, ambiguous: hits.slice(0, MAX_CANDIDATES) };
    }
    return null;
  };
}

/**
 * @param {object} catalog  lookups over the current graph (see CodeStore.catalog())
 */
export function createResolver(catalog, { typeHints = null } = {}) {
  const fileCtx = new Map(); // file -> {bindings: Map(local -> {spec, imported, file}), imported: Set(files)}
  const ctxOf = (file) => {
    if (fileCtx.has(file)) return fileCtx.get(file);
    const imported = new Set(catalog.importedFiles(file));
    const bindings = new Map();
    for (const b of catalog.bindings(file)) bindings.set(b.local, { ...b, file: catalog.resolvedSpec(file, b.spec) });
    const ctx = { imported, bindings };
    fileCtx.set(file, ctx);
    return ctx;
  };
  const result = (dst, provenance, extra = {}) => ({ dst, status: 'resolved', provenance, confidence: confidenceOf(provenance), candidates: null, ...extra });
  const ambiguous = (cands) => ({ dst: null, status: 'ambiguous', provenance: 'unresolved', confidence: 0, candidates: cands.slice(0, MAX_CANDIDATES).map((c) => c.id) });
  const unresolved = (why) => ({ dst: null, status: 'unresolved', provenance: 'unresolved', confidence: 0, candidates: null, why });

  /** Symbol named `name` as seen from `fromEntity` (in `file`), restricted to `kinds`. */
  function resolveName(name, file, kinds, { receiver = null, fromId = null } = {}) {
    let cands = catalog.symbolsByName(name).filter((c) => kinds.has(c.kind) && c.id !== fromId);
    if (!cands.length) return null;
    const ctx = ctxOf(file);
    const from = fromId ? catalog.entity(fromId) : null;
    // obj.method(): only methods qualify, unless the receiver is a module binding or a class name.
    if (receiver && receiver !== 'this' && receiver !== 'self') {
      // A typed language: the receiver's declared type (and the DI registration behind an interface) names the target.
      const th = typeHints?.lookup(file, receiver, name);
      if (th) {
        const typed = cands.filter((c) => c.file === th.file && c.parentName === th.type);
        if (typed.length === 1) return result(typed[0].id, 'type-resolved', { why: th.via });
      }
      const b = ctx.bindings.get(receiver);
      if (b?.file) {
        const inModule = cands.filter((c) => c.file === b.file);
        if (inModule.length === 1) return result(inModule[0].id, 'import-resolved');
      }
      const cls = cands.filter((c) => c.parentName === receiver);
      if (cls.length === 1) return result(cls[0].id, cls[0].file === file ? 'extracted' : ctx.imported.has(cls[0].file) ? 'import-resolved' : 'unique-symbol');
      cands = cands.filter((c) => c.kind === 'method');
      if (!cands.length) return null;
      if (cands.length === 1) return result(cands[0].id, 'unique-symbol');
      return ambiguous(cands);
    }
    if ((receiver === 'this' || receiver === 'self') && from) {
      const own = cands.filter((c) => c.parent_id === from.parent_id && c.file === file);
      if (own.length === 1) return result(own[0].id, 'extracted');
    }
    const local = cands.filter((c) => c.file === file);
    const localFree = local.filter((c) => c.kind !== 'method');
    if (localFree.length === 1) return result(localFree[0].id, 'extracted');
    if (local.length === 1) return result(local[0].id, 'extracted');
    const b = ctx.bindings.get(name);
    if (b?.file) {
      const want = b.imported === 'default' || b.imported === '*' ? name : b.imported;
      const hit = cands.filter((c) => c.file === b.file && (c.name === want || b.imported === 'default'));
      if (hit.length === 1) return result(hit[0].id, 'import-resolved');
      const byName = catalog.symbolsByName(want).filter((c) => c.file === b.file && kinds.has(c.kind));
      if (byName.length === 1) return result(byName[0].id, 'import-resolved');
    }
    const viaImport = cands.filter((c) => ctx.imported.has(c.file));
    if (viaImport.length === 1) return result(viaImport[0].id, 'import-resolved');
    if (local.length > 1) return ambiguous(local);
    if (viaImport.length > 1) return ambiguous(viaImport);
    if (cands.length === 1) return result(cands[0].id, 'unique-symbol');
    // Several definitions and nothing proves which one: ambiguous. Nearest first, for the reader.
    const dir = posix.dirname(file);
    return ambiguous([...cands].sort((a, z) => Number(posix.dirname(z.file) === dir) - Number(posix.dirname(a.file) === dir)));
  }

  function resolveRequest(ref) {
    const d = ref.data || {};
    if (d.external) return result(ref.target_name, 'extracted', { virtual: true });
    const method = String(d.method || '').toUpperCase();
    let best = [];
    let bestScore = 0;
    for (const r of catalog.routes()) {
      if (r.method === 'PAGE') continue;
      const m = routeMatch(d.partial ? d.path + '*' : d.path, r.path);
      if (!m) continue;
      const score = m * (r.method === method ? 2 : r.method === 'ANY' || !method || method === 'ANY' ? 1 : 0.25) + r.path.split('/').length * 0.01;
      if (score > bestScore + 1e-9) { bestScore = score; best = [{ r, m }]; } else if (Math.abs(score - bestScore) < 1e-9) best.push({ r, m });
    }
    if (!best.length) return unresolved('no matching server route in this repository');
    if (best.length > 1) return ambiguous(best.map((b) => b.r));
    const { r, m } = best[0];
    const exact = m === 2 && (r.method === method || r.method === 'ANY') && !d.partial;
    return result(r.id, exact ? 'framework-rule' : 'framework-rule-partial');
  }

  function resolveTable(ref) {
    const name = String(ref.target_name).toLowerCase();
    const variants = [name, name.replace(/s$/, ''), name + 's', name.replace(/ies$/, 'y'), name.replace(/y$/, 'ies')];
    const declared = catalog.tablesByName(name);
    if (declared.length === 1) return result(declared[0].id, ref.provenance || 'extracted');
    if (declared.length > 1) return ambiguous(declared);
    const fuzzy = [...new Set(variants.slice(1))].flatMap((v) => catalog.tablesByName(v));
    if (fuzzy.length === 1) return result(fuzzy[0].id, 'heuristic');
    // The code names a table that has no schema in this repository: keep the fact, mark the table undeclared.
    return result(`table:${name}`, ref.provenance || 'extracted', { virtual: true });
  }

  function resolvePath(ref, anchorFile, { docs = false } = {}) {
    const target = String(ref.target_name);
    const files = catalog.filesBySuffix(target.replace(/^\.?\//, '')).filter((f) => !docs || /\.(md|mdx|rst|adoc)$/i.test(f));
    const exact = files.filter((f) => f === target || f === posix.normalize(posix.join(posix.dirname(anchorFile), target)));
    if (exact.length === 1) return result(`file:${exact[0]}`, 'extracted');
    if (files.length === 1) return result(`file:${files[0]}`, 'heuristic');
    if (files.length > 1) return ambiguous(files.map((f) => ({ id: `file:${f}` })));
    return unresolved('no such file in the index');
  }

  /** @returns {{src, dst, status, provenance, confidence, candidates}} */
  function resolve(ref) {
    const type = ref.type;
    const anchorId = ref.direction === 'in' ? ref.dst : ref.src;
    const anchor = catalog.entity(anchorId);
    const file = anchor?.file || ref.origin_file;
    const place = (r) => (ref.direction === 'in' ? { ...r, src: r.dst, dst: ref.dst } : { ...r, src: ref.src });
    if (!r0()) return place(unresolved('the code that holds this reference is gone'));
    function r0() { return !!anchor || anchorId?.startsWith('file:'); }

    if (type === 'IMPORTS') {
      const hit = catalog.resolveSpec(ref.target_name, file);
      const spec = String(ref.target_name);
      // Packages and built-ins are outside the repository by design: not an uncertainty.
      const external = /^(node:|[a-z][\w+.-]*:)/i.test(spec) || (!/^(\.|\/|@\/|~\/)/.test(spec) && !/\.(m?[jt]sx?|cjs|py|rb|php|go|html?|vue|svelte)$/i.test(spec) && !(anchor?.kind === 'file' && /\.(html?|vue|svelte)$/.test(file)));
      if (!hit && external) return place({ dst: null, status: 'external', provenance: 'unresolved', confidence: 0, candidates: null, why: 'package or built-in module' });
      if (!hit) return place(unresolved('import not found in this repository (a file outside the indexed folder?)'));
      if (hit.ambiguous) return place(ambiguous(hit.ambiguous.map((p) => ({ id: `file:${p}` }))));
      return place(result(`file:${hit.path}`, hit.provenance));
    }
    if (type === 'REQUESTS') return place(resolveRequest(ref));
    if (type === 'QUERIES' || type === 'MODIFIES') return place(resolveTable(ref));
    if (type === 'DOCUMENTS' && ref.data?.mention === 'path') return place(resolvePath(ref, file, { docs: ref.direction === 'in' }));
    if (type === 'USES' && String(ref.target_name).startsWith('env:')) return place(result(ref.target_name, 'extracted', { virtual: true }));
    if (type === 'USES' && String(ref.target_name).startsWith('pkg:')) {
      const name = ref.target_name.slice(4);
      const deps = catalog.depsByName(name);
      if (!deps.length) return place(unresolved('not a declared dependency (standard library or undeclared)'));
      // Monorepos: the manifest closest to the importing file declares it.
      const depth = (d) => (file.startsWith(posix.dirname(d.file) === '.' ? '' : posix.dirname(d.file) + '/') ? posix.dirname(d.file).length : -1);
      const best = [...deps].sort((a, b) => depth(b) - depth(a))[0];
      return place(result(best.id, depth(best) >= 0 ? 'extracted' : 'heuristic'));
    }
    const kinds = KINDS_FOR[type] || CALLABLE;
    const hit = resolveName(ref.target_name, file, kinds, { receiver: ref.data?.receiver, fromId: ref.direction === 'in' ? null : ref.src });
    if (!hit) {
      // Nothing by that name in the repo: a library or built-in call. Only keep it when an import says it is ours.
      const b = ctxOf(file).bindings.get(ref.target_name);
      if (b?.file) return place(unresolved(`imported from ${b.file} but not found there`));
      // Imported from a project path (./x, ../x) that is not in the repository (deleted, moved, or not indexed).
      if (b && /^(\.|\/|@\/|~\/)/.test(b.spec)) return place(unresolved(`imported from ${b.spec}, which is not in the indexed code`));
      return place({ dst: null, status: 'external', provenance: 'unresolved', confidence: 0, candidates: null });
    }
    if (hit.status === 'resolved' && (type === 'ROUTES_TO' || type === 'HANDLES') && ['extracted', 'import-resolved'].includes(hit.provenance)) {
      return place({ ...hit, provenance: 'framework-rule', confidence: confidenceOf('framework-rule') });
    }
    if (hit.status === 'resolved' && type === 'DOCUMENTS' && hit.provenance === 'extracted') return place({ ...hit, provenance: 'heuristic', confidence: confidenceOf('heuristic') });
    return place(hit);
  }

  return { resolve, clear: () => fileCtx.clear() };
}
