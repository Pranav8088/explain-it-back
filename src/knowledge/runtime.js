// Runtime Screen Intelligence, engine side.
//   observe()    stores what a recorded click really did (requests), matched to routes in the code graph
//   screenMap()  for every interactive element on a screen: is it connected to code, and how
// Recordings are client-reported evidence: they corroborate relationships found in the code, never confirm them.
import { routeMatch } from '../indexer/build.js';
import { HTTP_METHODS, sanitizeRequestUrl } from '../sanitize-path.js';
import { locate } from './retrieve.js';
import { elementKeyOf } from './memory.js';

const MAX_REQUESTS = 20;
const MAX_PER_ELEMENT = 50;

/** Best route for a concrete request: exact (method + path) or partial (path only / mounted prefix). */
export function matchRoute(code, method, path) {
  let best = null;
  let bestScore = 0;
  for (const r of code.entitiesByKind('route')) {
    if (r.data.page) continue;
    const m = routeMatch(path, r.data.path);
    if (!m) continue;
    const sameMethod = r.data.method === method || r.data.method === 'ANY';
    const score = m * (sameMethod ? 2 : 0.25) + r.data.path.split('/').length * 0.01;
    if (score > bestScore) { bestScore = score; best = { route: r, match: m === 2 && sameMethod ? 'exact' : 'partial' }; }
  }
  return best && bestScore >= 1 ? best : null;
}

/** Server-side re-validation of what the widget sent. Nothing is trusted. */
export function cleanRequests(requests, origin) {
  if (!Array.isArray(requests)) return [];
  const out = [];
  for (const r of requests.slice(0, MAX_REQUESTS)) {
    if (!r || typeof r !== 'object') continue;
    const method = String(r.method || 'GET').toUpperCase();
    if (!HTTP_METHODS.has(method)) continue;
    // The widget sends an already-sanitized path (+ host for third parties); sanitize again regardless.
    const url = r.host ? `https://${String(r.host).replace(/[^\w.-]/g, '')}${String(r.path || '/')}` : String(r.path || '/');
    const s = sanitizeRequestUrl(url, r.host ? 'https://same.invalid' : 'http://localhost');
    if (!s) continue;
    const status = Number.isInteger(r.status) && r.status >= 0 && r.status < 600 ? r.status : null;
    const ms = Number.isFinite(r.ms) && r.ms >= 0 ? Math.min(Math.round(r.ms), 600_000) : null;
    out.push({ method, path: s.path, host: s.host, status, ms });
  }
  return out;
}

/**
 * Records one click's requests. @returns {{observed: object[], text: string}}
 * @param {import('./index.js').KnowledgeEngine} engine
 */
export function observe(engine, { element, page, requests }) {
  if (!engine.memory) throw new Error('Question memory is off, so recordings cannot be stored.');
  const key = elementKeyOf(element);
  if (!key) throw Object.assign(new Error('The recording has no identifiable element (id, test id, label or text).'), { status: 400 });
  const code = engine.code;
  const generation = code.currentGeneration();
  const repoId = code.meta('repo_id');
  const pagePath = page?.url ? sanitizeRequestUrl(page.url)?.path || null : null;
  const observed = cleanRequests(requests).map((r) => {
    const hit = r.host ? null : matchRoute(code, r.method, r.path);
    return { ...r, route: hit ? { id: hit.route.id, name: hit.route.name, file: hit.route.file, line: hit.route.start_line } : null, match: hit?.match || null };
  });
  engine.memory.store.addObservations({ repoId, generation, elementKey: key, element, page: pagePath, rows: observed, keep: MAX_PER_ELEMENT });
  const label = element.text || element.ariaLabel || element.id || element.testId || 'the element';
  const lines = observed.length
    ? observed.map((o) => `- \`${o.method} ${o.host ? o.host : ''}${o.path}\` → ${o.status ?? '?'}${o.ms != null ? ` (${o.ms} ms)` : ''}: ${o.host ? 'third-party service (not in this repository)' : o.route ? `matches route **${o.route.name}** \`${o.route.file}:${o.route.line}\`${o.match === 'partial' ? ' (partial match)' : ''}` : 'no matching route in the code index'}`)
    : ['- No network requests were made within the recording window (the click may only change the page, or it is handled later).'];
  return {
    observed,
    text: `**Recorded a click on "${String(label).slice(0, 60)}"** (${observed.length} request${observed.length === 1 ? '' : 's'}):\n${lines.join('\n')}\n\nRecordings corroborate what the code shows; ask a lens (How / Trace flow) to see the full path.`,
  };
}

/** Recorded observations for an element, current repository only, newest first. */
export function observationsFor(engine, element) {
  const key = elementKeyOf(element);
  if (!key || !engine.memory) return [];
  return engine.memory.store.observationsFor(key, engine.code.meta('repo_id'));
}

const kindOf = (e) => {
  const tag = String(e.tag || '').toLowerCase();
  const role = String(e.role || '').toLowerCase();
  const type = String(e.type || '').toLowerCase();
  if (tag === 'a' || role === 'link') return 'link';
  if (tag === 'button' || role === 'button' || role === 'menuitem' || role === 'tab' || (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type))) return 'action';
  if (['input', 'select', 'textarea'].includes(tag) || ['textbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider'].includes(role)) return 'field';
  if (tag === 'form') return 'form';
  return 'other';
};

/** Requests that a handler's code makes, directly or through up to 3 calls. */
function downstreamRequests(code, startId) {
  const out = [];
  const seen = new Set();
  let frontier = [startId];
  for (let d = 0; d < 4 && frontier.length; d++) {
    const next = [];
    for (const id of frontier) {
      if (seen.has(id)) continue;
      seen.add(id);
      for (const e of code.edgesFrom(id, ['REQUESTS', 'CALLS'])) {
        if (e.status !== 'resolved' || !e.dst) continue;
        if (e.type === 'REQUESTS') out.push({ edge: e, route: code.entity(e.dst) });
        else next.push(e.dst);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * Every interactive element of a screen against the code graph. Deterministic, no AI.
 * @param {{elements: object[], page?: object}} o  elements: describeElement() output + {role, type, form}
 */
export function screenMap(engine, { elements = [], page } = {}) {
  const code = engine.code;
  const seen = new Set();
  const rows = [];
  for (const el of elements.slice(0, 200)) {
    const key = `${kindOf(el)}|${elementKeyOf(el)}|${el.href || ''}`;
    if (!elementKeyOf(el) || seen.has(key)) continue;
    seen.add(key);
    const kind = kindOf(el);
    const loc = locate(code, el);
    let handlers = loc.handlers;
    let via = handlers.length ? 'event handler' : null;
    if (!handlers.length && el.form && kind === 'action') {
      const f = locate(code, el.form);
      if (f.handlers.length) { handlers = f.handlers; via = 'form submit handler'; }
    }
    const obs = observationsFor(engine, el);
    const requests = handlers.flatMap((h) => downstreamRequests(code, h.id)).slice(0, 3);
    let status;
    if (handlers.length) status = 'connected';
    else if (obs.length) status = 'observed';
    else if (kind === 'link') status = 'navigation';
    else if (kind === 'field') status = loc.matches.length ? 'field' : 'not_found';
    else if (loc.matches.length) status = 'no_handler';
    else status = 'not_found';
    rows.push({
      kind, status, label: String(el.text || el.ariaLabel || el.placeholder || el.name || el.id || el.testId || el.href || '').slice(0, 60),
      foundIn: loc.matches.slice(0, 2).map((m) => `${m.file}:${m.line}`), via,
      handlers: handlers.slice(0, 2).map((h) => ({ name: h.qname, at: `${h.file}:${h.start_line}` })),
      requests: requests.map((r) => ({ route: r.route?.name || r.edge.target_name, label: r.edge.provenance })),
      observed: obs.slice(0, 2).map((o) => `${o.method} ${o.host || ''}${o.path} → ${o.status ?? '?'}`),
    });
  }
  const count = (s) => rows.filter((r) => r.status === s).length;
  const line = (r) => {
    const chain = [`**${r.label || '(no label)'}**`];
    if (r.handlers.length) chain.push(`\`${r.handlers[0].name}\` \`${r.handlers[0].at}\`${r.via === 'form submit handler' ? ' (form submit)' : ''}`);
    if (r.requests.length) chain.push(r.requests.map((q) => `${q.route}${q.label?.includes('partial') || q.label === 'unique-symbol' || q.label === 'heuristic' ? ' (inferred)' : ''}`).join(', '));
    if (r.observed.length) chain.push(`recorded: ${r.observed.join('; ')}`);
    return `- ${chain.join(' → ')}`;
  };
  const section = (title, list, note) => (list.length ? [`**${title}** (${list.length})${note ? ` — ${note}` : ''}`, ...list.slice(0, 25).map(line), list.length > 25 ? `- … and ${list.length - 25} more` : ''].filter(Boolean).join('\n') : '');
  const text = [
    `**Screen map${page?.title ? `: ${page.title}` : ''}** — ${rows.length} interactive elements: ${count('connected')} connected to code, ${count('observed')} only seen in recordings, ${count('no_handler')} with no handler found, ${count('not_found')} not found in the code index, ${count('navigation')} links, ${count('field')} form fields.`,
    section('Connected to code', rows.filter((r) => r.status === 'connected')),
    section('Seen in a recorded click, but no handler found in the code index', rows.filter((r) => r.status === 'observed')),
    section('In the code, but no event handler was found', rows.filter((r) => r.status === 'no_handler'), 'it may be wired by event delegation, a framework or generated code the index does not follow; try "Record a click"'),
    section('Not found in the code index', rows.filter((r) => r.status === 'not_found'), 'text or ids built at runtime, third-party widgets, or files that are not indexed'),
  ].filter(Boolean).join('\n\n');
  return { rows, counts: { total: rows.length, connected: count('connected'), observed: count('observed'), no_handler: count('no_handler'), not_found: count('not_found'), navigation: count('navigation'), field: count('field') }, text };
}
