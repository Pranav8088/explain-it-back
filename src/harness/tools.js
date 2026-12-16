// The read-only tools a model may call while answering. A tool can look; it can never write, run a command or reach the
// network. Every result is redacted, escaped as data (never as instructions), size-capped and handed back as a numbered
// item the answer may cite as [R#].
//
// Safety properties (tested): paths are confined to the project root (no absolute paths, no `..`, no symlink escape),
// secret files and lockfiles are refused, and nothing here imports a module that can spawn a process or open a socket.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { escapeTags } from '../escape.js';
import { scrub } from '../trace/redact.js';
import { skipPath } from '../indexer/build.js';
import { resolveRoute, planWithJs } from '../engine/plan.js';
import { analyzeDataflowJs } from '../engine/dataflow.js';
import { buildFlow, flowForModel } from '../investigate/flow.js';

export const MAX_FILE_BYTES = 400_000;
const MAX_CONTEXT_LINES = 80;

/** Definitions in a provider-neutral JSON-schema form (adapters translate them). */
export const TOOL_DEFINITIONS = [
  {
    name: 'read_source',
    description: 'Read lines of one project source file around a line. Use it to check what the code really says before you cite it. Read-only. Secret files are refused.',
    parameters: { type: 'object', properties: { file: { type: 'string', description: 'Project-relative path, e.g. server/routes.js' }, line: { type: 'integer', description: 'Centre line (1-based)' }, context: { type: 'integer', description: `Lines to show on each side (default 20, max ${MAX_CONTEXT_LINES / 2})` } }, required: ['file', 'line'] },
  },
  {
    name: 'search_code',
    description: 'Find functions, methods and classes by name, and lines of indexed code that contain a word or phrase. Returns file:line hits. Read-only.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'A name or a short phrase (case-insensitive)' } }, required: ['query'] },
  },
  {
    name: 'get_flow',
    description: 'The recorded interaction of one recorded run as stages and requests (redacted). Needs a traceId from the runtime evidence header.',
    parameters: { type: 'object', properties: { traceId: { type: 'string' } }, required: ['traceId'] },
  },
  {
    name: 'get_dataflow',
    description: 'Where the data shape first changed or went missing in one recorded run (first divergence and later ones), computed from the recording. Shapes only.',
    parameters: { type: 'object', properties: { traceId: { type: 'string' } }, required: ['traceId'] },
  },
  {
    name: 'plan_tracepoints',
    description: 'Where non-pausing tracepoints should go for a route such as "POST /api/login", decided from the code. It does not start or change anything.',
    parameters: { type: 'object', properties: { route: { type: 'string', description: 'Method and path, e.g. "POST /api/login"' } }, required: ['route'] },
  },
];

const asText = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''));
const clean = (t, max) => escapeTags(scrub(asText(t))).slice(0, max);
const lineOf = (s) => (Number.isInteger(s) ? s : Number.parseInt(s, 10));

/**
 * @param {object} o
 * @param {string|(() => string|null)} [o.root]   project root for read_source
 * @param {object|(() => object|null)} [o.index]  the code index (JSON index shape)
 * @param {{get: Function}} [o.traces]            trace store
 * @param {(path: string) => string|null} [o.readFile]  override file access (tests); receives a validated project-relative path
 * @returns {{definitions: object[], names: string[], run: (name: string, args: object) => {ok: boolean, text: string, ref?: object}}}
 */
export function createToolbox({ root, index, traces, readFile } = {}) {
  const rootDir = () => (typeof root === 'function' ? root() : root) || null;
  const ix = () => { try { return typeof index === 'function' ? index() : index; } catch { return null; } };

  function safePath(file) {
    const f = String(file ?? '').replace(/\\/g, '/').trim();
    if (!f || f.length > 300 || f.includes('\0')) return { error: 'Give a project-relative file path.' };
    if (isAbsolute(f) || /^[A-Za-z]:/.test(f) || f.startsWith('~')) return { error: 'Use a project-relative path, not an absolute one.' };
    if (f.split('/').includes('..')) return { error: 'Paths may not leave the project.' };
    if (skipPath(f)) return { error: 'That file is not readable here (secret, generated or dependency file).' };
    return { path: f.replace(/^\.\//, '') };
  }

  function loadFile(path) {
    if (readFile) { const t = readFile(path); return t == null ? null : String(t); }
    const base = rootDir();
    if (!base) return null;
    const full = resolve(base, path);
    const rel = relative(resolve(base), full);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    if (!existsSync(full)) return null;
    try {
      // A symlink must not lead out of the project.
      const real = realpathSync(full);
      const realBase = realpathSync(resolve(base));
      if (real !== realBase && !real.startsWith(realBase + sep)) return null;
      if (statSync(real).size > MAX_FILE_BYTES) return null;
      const t = readFileSync(real, 'utf8');
      return t.slice(0, 8000).includes('\0') ? null : t;
    } catch { return null; }
  }

  const tools = {
    read_source({ file, line, context }) {
      const p = safePath(file);
      if (p.error) return { ok: false, text: p.error };
      const text = loadFile(p.path);
      if (text == null) return { ok: false, text: `Cannot read ${clean(p.path, 120)}: it is not in the project, or it is too large or binary.` };
      const lines = text.split(/\r?\n/);
      const at = Math.min(Math.max(1, lineOf(line) || 1), lines.length);
      const ctx = Math.min(Math.max(0, Number.isFinite(lineOf(context)) ? lineOf(context) : 20), MAX_CONTEXT_LINES / 2);
      const from = Math.max(1, at - ctx);
      const to = Math.min(lines.length, at + ctx);
      const body = lines.slice(from - 1, to).map((l, i) => `${from + i}: ${clean(l, 240)}`).join('\n');
      return { ok: true, text: `${p.path}:${from}-${to} of ${lines.length} lines\n${body}`, ref: { name: `read_source ${p.path}:${from}-${to}`, file: p.path, line: at, tool: 'read_source', runtime: false } };
    },

    search_code({ query }) {
      const q = String(query ?? '').trim().toLowerCase();
      const index_ = ix();
      if (q.length < 2) return { ok: false, text: 'Give a name or phrase of at least 2 characters.' };
      if (!index_?.symbols) return { ok: false, text: 'There is no code index to search.' };
      const out = [];
      const names = index_.symbols.filter((s) => `${s.parent ? `${s.parent}.` : ''}${s.name}`.toLowerCase().includes(q)).slice(0, 12);
      for (const s of names) out.push(`${s.file}:${s.line} ${s.kind} ${clean(s.parent ? `${s.parent}.${s.name}` : s.name, 80)}${s.signature ? ` - ${clean(s.signature, 120)}` : ''}`);
      let textHits = 0;
      for (const s of index_.symbols) {
        if (textHits >= 12) break;
        const body = String(s.body || '');
        if (!body.toLowerCase().includes(q)) continue;
        const rows = body.split('\n');
        for (let i = 0; i < rows.length && textHits < 12; i++) {
          if (rows[i].toLowerCase().includes(q)) { out.push(`${s.file}:${s.line + i} ${clean(rows[i].trim(), 160)}`); textHits++; }
        }
      }
      const unique = [...new Set(out)];
      if (!unique.length) return { ok: true, text: `No match for "${clean(q, 60)}" in the indexed code. That is not proof it does not exist: only indexed functions and their bodies are searched.`, ref: { name: `search_code "${clean(q, 40)}" (no match)`, tool: 'search_code', runtime: false } };
      const first = unique[0].match(/^([^:\s]+):(\d+)/);
      return { ok: true, text: `${unique.length} hit(s) for "${clean(q, 60)}" (names first, then code lines; the search covers indexed symbols only):\n${unique.join('\n')}`, ref: { name: `search_code "${clean(q, 40)}"`, file: first?.[1] || null, line: first ? Number(first[2]) : null, tool: 'search_code', runtime: false } };
    },

    get_flow({ traceId }) {
      const t = traces?.get?.(String(traceId ?? ''));
      if (!t) return { ok: false, text: 'No recorded run with that traceId.' };
      let text = '';
      try { if (t.spansFlat.some((s) => s.kind === 'http.client')) text = flowForModel(buildFlow({ trace: t, index: ix() }), { refOf: () => null, escape: escapeTags }); } catch { /* fall through to the plain listing */ }
      if (!text) text = t.spansFlat.slice(0, 40).map((s) => `${clean(s.name, 80)} (${s.kind}) ${s.file ? `${s.file}:${s.line} ` : ''}${s.outcome === 'error' ? 'FAILED' : 'ok'}`).join('\n');
      return { ok: true, text: scrub(text), ref: { name: `get_flow ${clean(t.name, 60)}`, tool: 'get_flow', traceId: t.traceId, runtime: true } };
    },

    get_dataflow({ traceId }) {
      const t = traces?.get?.(String(traceId ?? ''));
      if (!t) return { ok: false, text: 'No recorded run with that traceId.' };
      let df;
      try { df = analyzeDataflowJs(t.spansFlat); } catch { return { ok: false, text: 'The data flow could not be computed for this run.' }; }
      const first = df.first || df.divergences?.[0];
      const row = (d) => `${clean(d.path, 80)} in ${clean(d.key, 100)}: ${clean(d.kind, 40)}: ${clean(d.before, 80)} -> ${clean(d.after, 80)}${d.reason ? ` (${clean(d.reason, 160)})` : ''}`;
      const lines = first ? [`FIRST DIVERGENCE: ${row(first)}`, ...(df.divergences || []).filter((d) => d !== first).slice(0, 4).map((d) => `later divergence: ${row(d)}`)] : ['No divergence was found in the recorded data.'];
      return { ok: true, text: lines.join('\n'), ref: { name: `get_dataflow ${clean(t.name, 60)}`, tool: 'get_dataflow', traceId: t.traceId, runtime: true } };
    },

    plan_tracepoints({ route }) {
      const index_ = ix();
      if (!index_?.symbols) return { ok: false, text: 'There is no code index to plan from.' };
      let entry;
      try { entry = resolveRoute(index_, String(route ?? ''), { root: rootDir() }); } catch (e) { return { ok: false, text: clean(e.message, 200) }; }
      if (!entry) return { ok: true, text: `No handler for "${clean(route, 80)}" was found in the index, so nothing can be planned. Say that the route could not be resolved.`, ref: { name: `plan_tracepoints ${clean(route, 60)} (no handler)`, tool: 'plan_tracepoints', runtime: false } };
      const plan = planWithJs({ index: index_, entry });
      const pts = (plan.points || []).slice(0, 8).map((p) => `${p.file}:${p.line} ${clean(p.fn || p.name || '', 60)}${p.params?.length ? ` params ${p.params.map((x) => clean(x.name || x, 30)).join(', ')}` : ''}`);
      return { ok: true, text: `Plan for ${clean(route, 80)} (from the code, not from a recording; nothing was started):\nentry ${entry.file}:${entry.line} ${clean(entry.fn || '', 60)}\n${pts.join('\n') || 'no points'}`, ref: { name: `plan_tracepoints ${clean(route, 60)}`, file: entry.file, line: entry.line, tool: 'plan_tracepoints', runtime: false } };
    },
  };

  return {
    definitions: TOOL_DEFINITIONS,
    names: TOOL_DEFINITIONS.map((d) => d.name),
    /** Runs one tool. Never throws: a failure is a result the model can read. */
    run(name, args) {
      if (!Object.hasOwn(tools, name)) return { ok: false, text: `Unknown tool "${clean(name, 40)}". Available: ${TOOL_DEFINITIONS.map((d) => d.name).join(', ')}.` };
      if (!args || typeof args !== 'object' || args.__invalid) return { ok: false, text: 'The arguments were not valid JSON. Call the tool again with an object.' };
      try { return tools[name](args); } catch (e) { return { ok: false, text: `The tool failed: ${clean(e?.message, 160)}` }; }
    },
  };
}
