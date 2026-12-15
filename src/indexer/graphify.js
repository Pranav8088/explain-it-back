// Optional graphify integration (https://github.com/Graphify-Labs/graphify, `pip install graphifyy`).
// graphify parses code with tree-sitter (precise, local, no LLM) into a knowledge graph whose edges are
// tagged EXTRACTED (read from the source) or INFERRED. We merge it into our index:
//   - symbols our regexes missed are added, call edges are added,
//   - rationale comments become "recorded why" evidence,
//   - communities (module clusters) feed the architecture overview,
//   - other relations (implements, references, semantically_similar_to...) are kept with their confidence.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './extract.js';
import { withoutProviderSecrets } from '../safe-env.js';

export const GRAPH_LOCATIONS = ['.graphify/graph.json', 'graphify-out/graph.json'];

export function findGraph(root) {
  for (const rel of GRAPH_LOCATIONS) if (existsSync(join(root, rel))) return join(root, rel);
  return null;
}

/** Is the graphify CLI installed? Returns the command to run it, or null. */
export function graphifyCommand() {
  for (const [cmd, pre] of [['graphify', []], ['python', ['-m', 'graphify']], ['python3', ['-m', 'graphify']]]) {
    const r = spawnSync(cmd, [...pre, '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false, timeout: 20000 });
    if (r.status === 0 && /graphify/i.test(r.stdout + r.stderr)) return [cmd, pre];
  }
  return null;
}

/** Runs graphify's code-only (no LLM) extraction. Returns the graph path, or throws with a helpful message. */
export function runGraphify(root, { log = () => {} } = {}) {
  const cmd = graphifyCommand();
  if (!cmd) throw new Error('graphify is not installed. Install it with: pip install graphifyy   (or run without --graphify)');
  log('Building the graphify code graph (tree-sitter, local, no LLM)...');
  execFileSync(cmd[0], [...cmd[1], 'update', root], { cwd: root, env: withoutProviderSecrets(process.env), stdio: ['ignore', 'pipe', 'pipe'], timeout: 15 * 60_000, maxBuffer: 1e8 });
  const path = findGraph(root);
  if (!path) throw new Error('graphify ran but no graph.json was found.');
  return path;
}

const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const lineOf = (loc) => Number(String(loc || '').match(/L(\d+)/)?.[1]) || null;
const cleanName = (label) => String(label || '').replace(/\(\)$/, '').replace(/^\./, '').trim();

/**
 * Merges a graphify graph.json into an index built by buildIndex (mutates and returns it).
 * @param {object} index
 * @param {object} graph   parsed graph.json ({nodes, links|edges})
 * @param {(file:string)=>string[]|null} [readLines]  to give added symbols a code body
 */
export function mergeGraph(index, graph, { readLines = () => null } = {}) {
  const nodes = graph.nodes || [];
  const edges = graph.links || graph.edges || [];
  const symsByFile = new Map();
  for (const s of index.symbols) (symsByFile.get(s.file) || symsByFile.set(s.file, []).get(s.file)).push(s);
  const known = new Set(index.files.map((f) => f.path));
  const nodeToSym = new Map();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const stats = { nodes: nodes.length, edges: edges.length, matched: 0, added: 0, calls: 0, rationale: 0, relations: 0 };

  // Nodes with a "method" edge from them are classes.
  const classes = new Set(edges.filter((e) => e.relation === 'method').map((e) => e.source));
  for (const n of nodes) {
    if (n.file_type && n.file_type !== 'code') continue;
    const file = toPosix(n.source_file);
    const line = lineOf(n.source_location);
    const name = cleanName(n.label);
    if (!file || !line || !name || !known.has(file)) continue;
    if (name === file.split('/').pop()) continue; // the file node itself
    const list = symsByFile.get(file) || [];
    const hit = list.find((s) => s.line === line && s.name === name) || list.find((s) => s.name === name && Math.abs(s.line - line) <= 2) || list.find((s) => s.line === line);
    if (hit) {
      nodeToSym.set(n.id, hit);
      hit.graphId = n.id;
      if (n.community != null) hit.community = n.community;
      stats.matched++;
      continue;
    }
    // A symbol our patterns missed: add it, with a body up to the next known symbol.
    const lines = readLines(file);
    // graphify labels functions "name()"; classes have methods; anything else is a value (constant, variable).
    const kind = classes.has(n.id) ? 'class' : /\(\)$/.test(String(n.label)) ? 'function' : 'value';
    const next = list.filter((s) => s.line > line).sort((a, b) => a.line - b.line)[0];
    const end = kind === 'value' ? line : Math.min(next ? next.line - 1 : line + 60, line + 80, lines ? lines.length : line + 80);
    const sym = {
      id: `${file}#${name}:${line}`,
      name,
      kind,
      file,
      line,
      end: Math.max(line, end),
      signature: lines?.[line - 1]?.trim().slice(0, 200) || name,
      doc: '',
      source: 'graphify',
      ...(n.community != null ? { community: n.community } : {}),
      ...(lines ? { body: lines.slice(line - 1, Math.max(line, end)).join('\n') } : {}),
    };
    index.symbols.push(sym);
    list.push(sym);
    symsByFile.set(file, list);
    nodeToSym.set(n.id, sym);
    stats.added++;
  }

  const callSet = new Set(index.calls.map(([a, b]) => `${a}>${b}`));
  const relations = [];
  for (const e of edges) {
    const from = nodeToSym.get(e.source);
    const to = nodeToSym.get(e.target);
    if (e.relation === 'calls' && from && to && from.id !== to.id) {
      // Keep graphify's confidence: an INFERRED call is not a fact. An EXTRACTED call confirms a weaker regex edge.
      const via = e.confidence === 'EXTRACTED' ? 'graphify-extracted' : 'graphify-inferred';
      const key = `${from.id}>${to.id}`;
      if (!callSet.has(key)) { callSet.add(key); index.calls.push([from.id, to.id, via]); stats.calls++; }
      else if (via === 'graphify-extracted') { const edge = index.calls.find(([a, b]) => a === from.id && b === to.id); if (edge && ['unique-name', 'guess'].includes(edge[2])) edge[2] = via; }
      continue;
    }
    if (e.relation === 'rationale_for') {
      const why = nodeById.get(e.source);
      const text = String(why?.label || '').trim();
      if (!text) continue;
      const target = to || null;
      const entry = { text: redact(text.slice(0, 400)), file: toPosix(why.source_file), line: lineOf(why.source_location), confidence: e.confidence || 'EXTRACTED' };
      if (target) (target.rationale ||= []).push(entry);
      else {
        const f = index.files.find((x) => x.path === toPosix(nodeById.get(e.target)?.source_file));
        if (f) (f.rationale ||= []).push(entry);
      }
      stats.rationale++;
      continue;
    }
    if (['contains', 'method', 'imports', 'imports_from', 'calls'].includes(e.relation)) continue;
    // Everything else (implements, references, shares_data_with, semantically_similar_to, ...) with its confidence.
    const a = from?.id || redact(String(nodeById.get(e.source)?.label ?? '')) || null;
    const b = to?.id || redact(String(nodeById.get(e.target)?.label ?? '')) || null;
    if (a && b) relations.push({ from: a, to: b, relation: e.relation, confidence: e.confidence || 'INFERRED', score: e.confidence_score ?? null });
  }
  stats.relations = relations.length;

  // Communities: graphify's clusters of tightly connected code, i.e. the system's real modules.
  const communities = {};
  for (const n of nodes) {
    if (n.community == null || n.file_type === 'rationale') continue;
    const c = (communities[n.community] ||= { id: n.community, files: new Set(), members: [] });
    if (n.source_file) c.files.add(toPosix(n.source_file));
    if (n.file_type === 'code' && c.members.length < 12) c.members.push(redact(cleanName(n.label)));
  }
  const labels = graph.graph?.community_labels || graph.community_labels || {};
  index.graph = {
    source: 'graphify',
    stats,
    relations: relations.slice(0, 5000),
    communities: Object.values(communities).map((c) => ({ id: c.id, label: labels[c.id] ? redact(String(labels[c.id])) : null, files: [...c.files].slice(0, 20), members: c.members })).sort((a, b) => b.files.length - a.files.length),
  };
  return index;
}

/** Loads a graph.json from disk and merges it. */
export function mergeGraphFile(index, graphPath, root) {
  const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
  const cache = new Map();
  const readLines = (file) => {
    if (!cache.has(file)) { try { cache.set(file, redact(readFileSync(join(root, file), 'utf8')).split(/\r?\n/)); } catch { cache.set(file, null); } }
    return cache.get(file);
  };
  return mergeGraph(index, graph, { readLines });
}
