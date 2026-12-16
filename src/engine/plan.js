// Where to put non-pausing tracepoints, decided from the CODE and its data flow (no recording needed).
// The Rust engine (`plan.tracepoints`) walks real call resolution (imports, `this`, C# declared types and DI) from an entry
// function. When the engine is missing, the JavaScript fallback below walks the index's call graph instead: same output
// shape, `via: 'js'`, and LESS ACCURATE (the index links calls by name and imports, parameters come from the signature text
// with a regular expression, the first body line is a text guess, and there is no C# DI resolution beyond what the index has).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSensitiveKey } from '../trace/redact.js';
import { traceFlow } from '../retrieve.js';
import { EngineError, runWithFallback } from './index.js';

const MAX_POINTS = 8;
const MAX_DEPTH = 8;
const REQUEST_ARGS = new Set(['req', 'res', 'request', 'response', 'reply', 'ctx', 'context', 'next', 'c', 'h', 'event']);
const NOISE_PARAMS = new Set(['next', 'cb', 'callback', 'done', 'res', 'response', 'reply', 'resolve', 'reject', '_']);
const REQUESTY = new Set(['req', 'request', 'body', 'dto', 'payload', 'input', 'ctx', 'context', 'event', 'command', 'form']);

const normPath = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').split('/').map((s) => (/^(:\w+|\{[^}]+\}|<[^>]+>|\[[^\]]+\])$/.test(s) ? '*' : s.toLowerCase())).join('/');

/** `POST /api/login` -> `{method, path}`; a bare path means any method. */
export function parseRoute(spec) {
  const m = /^\s*(?:(GET|POST|PUT|PATCH|DELETE|ANY|HEAD|OPTIONS)\s+)?(\/\S*)\s*$/i.exec(String(spec || ''));
  if (!m) throw new Error(`--route expects a method and a path such as "POST /api/login" (got "${String(spec).slice(0, 60)}").`);
  return { method: (m[1] || 'ANY').toUpperCase(), path: m[2] };
}

const fnName = (s) => (s.parent ? `${s.parent}.${s.name}` : s.name);

/**
 * Resolves a route to its handler through the index: `{file, line, fn, middleware?}` for `plan.tracepoints`, or null.
 * Express-style middleware named on the route's own line (`router.post('/x', rateLimit, validate, handler)`) is resolved
 * too, because those functions run first and are part of what the request goes through.
 */
export function resolveRoute(index, route, { root } = {}) {
  const { method, path } = typeof route === 'string' ? parseRoute(route) : route;
  const want = normPath(path);
  const cands = (index?.routes || []).filter((r) => r.handler && normPath(r.path) === want && (method === 'ANY' || r.method === method || r.method === 'ANY'));
  const r = cands[0];
  if (!r) return null;
  const sym = index.symbols.find((s) => s.id === r.handler);
  if (!sym) return null;
  const out = { file: sym.file, line: sym.line, fn: fnName(sym), route: `${r.method} ${r.path}`, handlerVia: r.handlerVia };
  const mw = [];
  try {
    const text = root && !r.fileBased ? readFileSync(join(root, r.file), 'utf8').split(/\r?\n/)[r.line - 1] || '' : '';
    const args = text.split(/['"`]\s*,/).slice(1).join(',');
    const importsOf = new Set(index.files.find((f) => f.path === r.file)?.imports || []);
    for (const m of args.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?=[,)])/g)) {
      const name = m[1].split('.').at(-1);
      if (REQUEST_ARGS.has(name) || name === sym.name) continue;
      const defs = index.symbols.filter((s) => s.name === name && (s.file === r.file || importsOf.has(s.file)));
      const same = defs.filter((s) => s.file === r.file);
      const d = same.length === 1 ? same[0] : defs.length === 1 ? defs[0] : null;
      if (d && d.id !== sym.id && !mw.some((x) => x.file === d.file && x.line === d.line)) mw.push({ file: d.file, line: d.line, fn: fnName(d) });
    }
  } catch { /* an unreadable route file only loses the middleware */ }
  if (mw.length) out.middleware = mw.slice(0, 6);
  return out;
}

// ---------------------------------------------------------------- JavaScript fallback (approximate)

function splitTop(s) {
  const out = []; let depth = 0; let cur = '';
  for (const ch of s) {
    if ('({[<'.includes(ch)) depth++;
    else if (')}]>'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Parameter names read from the signature text (regex, not a parse): `(a, { b, c }: T, d = 1)` -> a b c d. */
export function paramsFromBody(body, name) {
  const head = String(body || '').split('\n').slice(0, 8).join('\n');
  const at = head.indexOf(name);
  const open = head.indexOf('(', at >= 0 ? at : 0);
  if (open < 0) {
    const single = /^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(head);
    return single ? [single[1]] : [];
  }
  let depth = 0; let end = -1;
  for (let i = open; i < head.length; i++) { if (head[i] === '(') depth++; else if (head[i] === ')' && --depth === 0) { end = i; break; } }
  if (end < 0) return [];
  const names = [];
  for (const raw of splitTop(head.slice(open + 1, end))) {
    let p = raw.trim().replace(/^(?:public|private|protected|readonly|final|this|params|ref|out|in)\s+/, '').replace(/^\.\.\./, '');
    if (p.startsWith('{') || p.startsWith('[')) {
      const inner = p.slice(1, p.lastIndexOf(p[0] === '{' ? '}' : ']'));
      for (const part of splitTop(inner)) { const n = /([A-Za-z_$][\w$]*)\s*(?:=.*)?$/.exec(part.split(':').at(-1).trim()); if (n) names.push(n[1]); }
      continue;
    }
    p = p.split('=')[0].trim();
    const typed = p.includes(':') ? p.split(':')[0].replace(/\?$/, '').trim() : (/([A-Za-z_$][\w$]*)\s*$/.exec(p) || [])[1];
    if (typed && /^[A-Za-z_$][\w$]*$/.test(typed) && typed !== 'this') names.push(typed);
  }
  return names.slice(0, 12);
}

function firstBodyLine(sym) {
  const lines = String(sym.body || '').split('\n');
  const open = lines.findIndex((l) => l.includes('{') || l.includes('=>'));
  for (let i = Math.max(open, 0) + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*') && t !== '}') return sym.line + i;
  }
  return null;
}

function roleOf(sym, entryId, seeds) {
  if (sym.id === entryId) return 'entry';
  if (seeds.has(sym.id)) return 'middleware';
  const words = `${sym.file} ${sym.parent || ''}`.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  const verb = sym.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)[0];
  if (words.some((w) => /^(repository|repositories|repo|repos|db|database|dal|dao|query|queries|prisma|sequelize|mongo|mongoose|sql|orm|persistence)$/.test(w)) || /^(find|save|insert|persist|select|upsert)$/.test(verb)) return 'data';
  if (words.some((w) => /^(middleware|middlewares|filter|filters|guard|interceptor)$/.test(w))) return 'middleware';
  if (words.some((w) => /^(service|services|usecase|usecases|manager|interactor|domain|logic|rules)$/.test(w))) return 'service';
  return 'other';
}

/** `plan.tracepoints` built on the index's call graph (`traceFlow`). Synchronous and pure. */
export function planWithJs({ index, entry, maxDepth = 4, maxPoints = MAX_POINTS } = {}) {
  const t0 = Date.now();
  const depthCap = Math.min(Math.max(1, maxDepth | 0), MAX_DEPTH);
  const find = (e) => {
    const inFile = index.symbols.filter((s) => s.file === e.file && s.kind !== 'class');
    const bare = e.fn ? e.fn.split('.').at(-1) : null;
    const named = bare ? inFile.filter((s) => s.name === bare) : [];
    const pick = (list) => (e.line ? [...list].sort((a, b) => Math.abs(a.line - e.line) - Math.abs(b.line - e.line))[0] : list[0]);
    if (named.length) return pick(named);
    return e.line ? inFile.filter((s) => s.line <= e.line && s.end >= e.line).sort((a, b) => (a.end - a.line) - (b.end - b.line))[0] : null;
  };
  const out = { chain: [], points: [], skipped: [], notes: ['Planned from the index call graph (the engine was not used): calls are linked by name and imports, parameters are read from signature text and the first body line is estimated, so this is less exact than the engine plan.'], stats: { files: 0, functions: index.symbols.length, edges: index.calls.length, visited: 0, ms: 0 } };
  const entrySym = find(entry);
  if (!entrySym) { out.notes.push(`the entry function was not found in ${entry.file}`); return out; }
  const mw = (entry.middleware || []).map(find).filter((s) => s && s.id !== entrySym.id);
  const seeds = new Set(mw.map((s) => s.id));
  const flow = traceFlow(index, [...mw.map((s) => s.id), entrySym.id], { maxDepth: depthCap, maxSymbols: 40 });
  // Depth and the caller of each symbol, from the index's call edges, limited to what traceFlow followed.
  const inFlow = new Set(flow.symbols.map((s) => s.id));
  const callees = new Map();
  for (const [a, b, v] of index.calls) if (inFlow.has(a) && inFlow.has(b)) (callees.get(a) || callees.set(a, []).get(a)).push([b, v]);
  const depth = new Map(); const via = new Map(); const parent = new Map();
  const queue = [...seeds, entrySym.id];
  for (const id of queue) { depth.set(id, 0); via.set(id, id === entrySym.id ? 'entry' : 'route middleware'); }
  for (let i = 0; i < queue.length; i++) for (const [b, v] of callees.get(queue[i]) || []) if (!depth.has(b) && depth.get(queue[i]) < depthCap) { depth.set(b, depth.get(queue[i]) + 1); via.set(b, v || 'index'); parent.set(b, queue[i]); queue.push(b); }
  const order = queue.filter((id) => inFlow.has(id));
  const byId = new Map(index.symbols.map((s) => [s.id, s]));
  for (const id of order) { const s = byId.get(id); out.chain.push({ fn: fnName(s), ...(s.parent ? { type: s.parent } : {}), file: s.file, line: s.line, endLine: s.end, depth: depth.get(id), via: via.get(id) }); }
  for (const u of flow.unconfirmed) if (out.skipped.length < 40 && depth.has(u.from)) out.skipped.push({ fn: byId.get(u.to)?.name || u.to, why: `the index links this call only by ${u.via === 'guess' ? 'a guess' : u.via}, so it was not followed` });
  const cands = [];
  for (const id of order) {
    const s = byId.get(id);
    const params = paramsFromBody(s.body, s.name);
    const line = firstBodyLine(s);
    if (!line) { out.skipped.push({ fn: fnName(s), why: 'no tracepoint: the first line of the body could not be found' }); continue; }
    const role = roleOf(s, entrySym.id, seeds);
    const capture = params.filter((p) => !NOISE_PARAMS.has(p) && !isSensitiveKey(p)).slice(0, 8);
    // Secret-looking names are still watched, but by type only (`{t, redacted: true}`): never a length, key or value.
    const typeOnly = [...new Set(params.filter((p) => !NOISE_PARAMS.has(p) && isSensitiveKey(p)))].slice(0, 8);
    const req = params.filter((p) => REQUESTY.has(p.toLowerCase()));
    const base = { entry: 1000, middleware: 450, service: 350, data: 400, other: 100 }[role] + (req.length && role !== 'entry' ? 300 : 0) - 10 * depth.get(id) - (params.length ? 0 : 20);
    const from = parent.has(id) ? `, called from ${fnName(byId.get(parent.get(id)))}` : '';
    const dataCallee = (callees.get(id) || []).map(([b]) => byId.get(b)).find((x) => x && roleOf(x, null, seeds) === 'data');
    const reason = role === 'entry' ? (req.length ? `where the request enters: it receives the request (${req.join(', ')})` : 'where the request enters: the first thing that runs for this route')
      : role === 'middleware' ? (req.length ? `runs before the handler and receives the request (${req.join(', ')})` : `runs before the handler${from}`)
        : role === 'data' ? `reads or writes stored data${from}`
          : dataCallee ? `calls the data layer (${fnName(dataCallee)})${from}` : req.length ? `receives the request data (${req.join(', ')})${from}` : role === 'service' ? `business logic${from}` : `a step on the path${from}`;
    cands.push({ base, depth: depth.get(id), point: { file: s.file, line, name: fnName(s), capture, ...(typeOnly.length ? { typeOnly } : {}), reason, role, depth: depth.get(id) } });
  }
  out.points = cands.sort((a, b) => b.base - a.base || a.depth - b.depth).slice(0, Math.min(maxPoints, MAX_POINTS)).map((c) => c.point);
  out.stats.visited = order.length;
  out.stats.ms = Date.now() - t0;
  return out;
}

/**
 * Plans tracepoints for `entry` (`{file, fn?, line?, middleware?}`, usually from {@link resolveRoute}).
 * @returns {Promise<{chain: object[], points: object[], skipped: object[], notes: string[], stats: object, via: 'rust'|'js', fallbackReason?: string}>}
 */
export async function planTracepoints({ root, paths, entry, maxDepth = 4, maxPoints = MAX_POINTS, index, client, signal, ...rest } = {}) {
  if (!entry?.file) throw new Error('A tracepoint plan needs an entry: { file, fn or line }.');
  const params = { root, paths: paths || (index?.files || []).map((f) => f.path), entry: { file: entry.file, ...(entry.line ? { line: entry.line } : {}), ...(entry.fn ? { fn: entry.fn } : {}), ...(entry.middleware?.length ? { middleware: entry.middleware } : {}) }, maxDepth, maxPoints };
  const local = () => {
    if (!index) throw new Error('The engine is not available and no index was given, so the plan cannot be made. Run `mikiwame index` first.');
    return planWithJs({ index, entry, maxDepth, maxPoints });
  };
  const opts = { ...(client === undefined ? {} : { client }), signal, timeoutMs: 60_000, ...rest };
  try {
    const r = await runWithFallback({ method: 'plan.tracepoints', params, fallback: local, ...opts });
    return { ...r.value, via: r.via, ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}) };
  } catch (e) {
    // An older engine without this method answers "unknown method": that is a fallback case here, not a failure.
    if (e instanceof EngineError && e.kind === 'remote' && e.code === 'unknown_method') return { ...local(), via: 'js', fallbackReason: 'this engine build has no plan.tracepoints' };
    throw e;
  }
}
