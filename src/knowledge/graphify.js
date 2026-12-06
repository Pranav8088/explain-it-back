// Imports a Graphify graph.json into the knowledge graph without losing where facts came from.
// Graphify parses with tree-sitter (an AST, more precise than our patterns) and tags edges EXTRACTED or INFERRED.
// We keep those tags as provenance `graphify-extracted` / `graphify-inferred`, per file, incrementally:
// only files whose Graphify facts changed are re-imported, and files edited after graph.json was written are
// marked stale (their Graphify facts are not used) instead of silently mixing old and new code.
import { readFileSync, statSync } from 'node:fs';
import { sha, toPosix } from './util.js';
import { confidenceOf } from './provenance.js';

const lineOf = (loc) => Number(String(loc || '').match(/L(\d+)/)?.[1]) || null;
const cleanName = (label) => String(label || '').replace(/\(\)$/, '').replace(/^\./, '').trim();
const RELATION = { calls: 'CALLS', implements: 'IMPLEMENTS', inherits: 'EXTENDS', extends: 'EXTENDS', inherits_from: 'EXTENDS', uses: 'USES', references: 'USES', renders: 'RENDERS', tests: 'TESTS', rationale_for: 'DOCUMENTS' };

/**
 * @param {import('./store.js').CodeStore} code
 * @param {string} graphPath
 * @param {{changedFiles: Set<string>, gen: number}} o
 */
export function importGraphify(code, graphPath, { changedFiles = new Set(), gen, root } = {}) {
  const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
  const graphTime = statSync(graphPath).mtimeMs;
  const nodes = graph.nodes || [];
  const links = graph.links || graph.edges || [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const known = code.fileRows();
  const byFile = new Map();
  for (const n of nodes) {
    const f = toPosix(n.source_file);
    if (!f || !known.has(f)) continue;
    (byFile.get(f) || byFile.set(f, { nodes: [], links: [] }).get(f)).nodes.push(n);
  }
  for (const l of links) {
    const f = toPosix(nodeById.get(l.source)?.source_file || l.source_file);
    if (byFile.has(f)) byFile.get(f).links.push(l);
  }
  const previous = code.graphifyFiles();
  const stats = { files: byFile.size, imported: 0, unchanged: 0, stale: 0, entities: 0, edges: 0, confirmed: 0 };
  const classes = new Set(links.filter((e) => e.relation === 'method').map((e) => e.source));
  const nodeEntity = new Map();

  // Map every Graphify node to one of our entities (or a Graphify-only entity) first, so cross-file edges resolve.
  const mapNode = (n) => {
    if (nodeEntity.has(n.id)) return nodeEntity.get(n.id);
    const file = toPosix(n.source_file);
    const line = lineOf(n.source_location);
    const name = cleanName(n.label);
    let id = null;
    if (file && name && known.has(file)) {
      if (name === file.split('/').pop()) id = `file:${file}`;
      else {
        const list = code.entitiesInFile(file).filter((e) => e.origin_file === file);
        const hit = list.find((e) => e.name === name && e.start_line === line) || list.find((e) => e.name === name && Math.abs((e.start_line || 0) - (line || 0)) <= 2) || list.find((e) => e.start_line === line && e.kind !== 'file');
        id = hit?.id || `gfy:${file}#${name}:${line}`;
      }
    }
    nodeEntity.set(n.id, id);
    return id;
  };
  for (const n of nodes) mapNode(n);

  for (const [file, part] of byFile) {
    const digest = sha(JSON.stringify(part));
    const prev = previous.get(file);
    const fileRow = known.get(file);
    const stale = (fileRow?.mtime_ms || 0) > graphTime + 1000;
    if (prev && prev.digest === digest && !changedFiles.has(file) && !!prev.stale === stale) { stats.unchanged++; continue; }
    code.clearGraphify(file);
    code.setGraphifyFile(file, digest, stale);
    if (stale) { stats.stale++; continue; }
    stats.imported++;
    const origin = `graphify:${file}`;
    // Symbols our patterns missed.
    for (const n of part.nodes) {
      const id = nodeEntity.get(n.id);
      if (!id?.startsWith('gfy:') || n.file_type === 'rationale' || n.file_type === 'document') continue;
      const line = lineOf(n.source_location);
      const kind = classes.has(n.id) ? 'class' : /\(\)$/.test(String(n.label)) ? 'function' : 'variable';
      code.insertFacts({ file: { path: origin }, entities: [{ id, kind, name: cleanName(n.label), qname: cleanName(n.label), file, start_line: line, end_line: line, lang: null, signature: String(n.label), doc: '', parent_id: `file:${file}`, content_hash: sha(`${file}:${n.label}:${line}`), roles: {}, provenance: 'graphify-extracted', origin_file: origin, data: { graphifyId: n.id, community: n.community ?? null } }], edges: [], refs: [], ui: [], chunks: [] }, gen);
      stats.entities++;
    }
    for (const l of part.links) {
      const type = RELATION[l.relation];
      if (!type) continue;
      const provenance = String(l.confidence || 'EXTRACTED').toUpperCase() === 'EXTRACTED' ? 'graphify-extracted' : 'graphify-inferred';
      let src = nodeEntity.get(l.source);
      const dst = nodeEntity.get(l.target);
      let data = { relation: l.relation, score: l.confidence_score ?? null };
      if (type === 'DOCUMENTS') {
        // A rationale comment: keep its text as recorded "why" evidence on the code it explains.
        const why = nodeById.get(l.source);
        if (!dst || !why?.label) continue;
        src = `gfy-why:${file}:${lineOf(why.source_location)}`;
        code.insertFacts({ file: { path: origin }, entities: [{ id: src, kind: 'doc', name: 'rationale', qname: 'rationale', file, start_line: lineOf(why.source_location), end_line: lineOf(why.source_location), lang: null, signature: '', doc: String(why.label).slice(0, 400), parent_id: `file:${file}`, content_hash: sha(String(why.label)), roles: {}, provenance, origin_file: origin, data: { rationale: true } }], edges: [], refs: [], ui: [], chunks: [] }, gen);
        data = { ...data, rationale: String(why.label).slice(0, 400) };
      }
      if (!src || !dst || src === dst) continue;
      // Already known with stronger or equal certainty? Record the confirmation instead of a duplicate edge.
      const ours = code.edgesFrom(src, [type]).find((e) => e.dst === dst && !e.provenance.startsWith('graphify'));
      if (ours) stats.confirmed++;
      code.insertFacts({ file: { path: origin }, entities: [], edges: [{ src, dst, type, provenance, confidence: provenance === 'graphify-inferred' && typeof l.confidence_score === 'number' ? Math.min(0.6, l.confidence_score) : confidenceOf(provenance), line: lineOf(l.source_location), data: { ...data, confirms: ours ? ours.provenance : null } }], refs: [], ui: [], chunks: [] }, gen);
      stats.edges++;
    }
  }
  // Files that no longer have Graphify facts at all.
  for (const f of previous.keys()) if (!byFile.has(f)) code.clearGraphify(f);
  stats.root = root || null;
  return stats;
}
