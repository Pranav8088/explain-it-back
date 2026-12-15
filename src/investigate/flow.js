// The investigation of ONE recorded interaction: "what happened when the user clicked this?"
// Built only from evidence, and every item says how it is known:
//   observed   a span from the recorder: it really ran (or a request really went out), with timing
//   static     read from the code index (patterns over the source): what the code says, NOT proof that it ran
//   not_observed  nothing in the recording shows it, said plainly instead of guessed
// Roles (middleware, controller, service, database) are read from file and function NAMES. That is a label, not a
// proof, and it is marked as such (`roleBasis`). Nothing here calls an AI and nothing is invented to fill a gap.
import { locateElement, traceFlow } from '../retrieve.js';

const END = (s) => s.t0 + s.durMs;
const params = (seg) => /^(:|\{|\[|\*)/.test(seg);

/** Do two paths name the same route? `:id`, `{id}`, `[id]` and `*` match any segment; a mounted prefix is tolerated. */
export function samePath(a, b) {
  const split = (p) => String(p || '').split('?')[0].split('/').filter(Boolean);
  const x = split(a); const y = split(b);
  if (!x.length || !y.length) return x.length === y.length;
  const eq = (xs, ys) => xs.length === ys.length && xs.every((s, i) => s === ys[i] || params(s) || params(ys[i]));
  if (eq(x, y)) return true;
  const n = Math.min(x.length, y.length);
  return n >= 2 && eq(x.slice(-n), y.slice(-n)); // /api/auth/login vs /auth/login behind a prefix
}

const ROLES = [
  ['middleware', /middleware|guard|validat|rate[-_ ]?limit|cors|require(auth|login)|check(auth|token)|sanitiz/i],
  ['database', /(^|[/_.\s-])(repo|repository|dao|db|database|model|models|store|query|sql|prisma|orm|mapper)([/_.\s-]|$)|\b(find|get|insert|update|delete|save|select)(one|by|all|user|record)|repository/i],
  ['service', /service|usecase|use-case|manager|provider/i],
  ['controller', /controller|handler|route|endpoint|resolver|action/i],
];
export const ROLE_LABEL = { middleware: 'Middleware', controller: 'Controller / route handler', service: 'Service', database: 'Database access', other: 'Backend function' };

/** A role from the file and function name. A label for a reader, not a proof. */
export function roleOf(file, fn) {
  const hay = `${file || ''} ${fn || ''}`;
  for (const [role, re] of ROLES) if (re.test(hay)) return role;
  return 'other';
}

const loc = (file, line) => (file ? `${file}${line ? `:${line}` : ''}` : null);

/**
 * @param {object} o
 * @param {{traceId: string, name: string, t0: number, durMs: number, spansFlat: object[]}} o.trace  from the trace store
 * @param {object} [o.index]  the code index (for static locations)
 * @returns {object} see the shape comments below
 */
export function buildFlow({ trace, index }) {
  const spans = [...trace.spansFlat].sort((a, b) => a.t0 - b.t0 || END(b) - END(a));
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const kids = new Map();
  for (const s of spans) if (s.parentId && byId.has(s.parentId)) (kids.get(s.parentId) || kids.set(s.parentId, []).get(s.parentId)).push(s);
  const t0 = trace.t0;
  const notes = [];

  const click = spans.find((s) => s.kind === 'dom.event');
  const clients = spans.filter((s) => s.kind === 'http.client' && s.source === 'browser');
  const servers = spans.filter((s) => s.kind === 'http.server');
  const browserFns = spans.filter((s) => s.kind === 'function' && s.source === 'browser');
  const hasNode = spans.some((s) => s.source === 'node');
  const methodOf = (s) => s.attrs?.['http.method'] || String(s.name).split(' ')[0];
  const pathOf = (s) => s.attrs?.['http.path'] || '/';

  // ---- requests ----
  const requests = clients.map((c, i) => {
    const method = methodOf(c);
    const path = pathOf(c);
    const status = c.attrs?.['http.status'];
    const parentFn = c.parentId && byId.get(c.parentId)?.kind === 'function' ? byId.get(c.parentId) : null;
    // frontend location: the function that made the call (observed) or the call site the index found (static)
    let frontend = { state: 'unknown', how: 'the page code is not instrumented and the code index has no call to this URL' };
    if (parentFn) frontend = { state: 'observed', fn: parentFn.fn || parentFn.name, file: parentFn.file, line: parentFn.line, how: 'the function that was running when the request was made' };
    else if (index) {
      const cc = (index.clientCalls || []).find((x) => samePath(x.path, path) && (!x.method || x.method === method));
      if (cc) {
        const from = (index.symbols || []).find((sy) => sy.id === cc.from);
        frontend = { state: 'static', fn: from?.name, file: cc.file, line: cc.line, how: 'the call to this URL found in the source (static analysis)' };
      }
    }
    // the backend span for this very request: joined by trace id, else the same method and path
    const server = servers.find((s) => s.parentId === c.spanId) || servers.find((s) => methodOf(s) === method && samePath(pathOf(s), path) && s.t0 >= c.t0 - 5 && s.t0 <= END(c) + 5);
    const route = index ? (index.routes || []).find((r) => r.method !== 'PAGE' && (r.method === method || r.method === 'ANY') && samePath(r.path, path)) : null;
    const handlerSym = route?.handler ? (index.symbols || []).find((sy) => sy.id === route.handler) : null;
    let backend = { state: 'unknown', how: hasNode ? 'no backend span matched this request' : 'the backend is not being recorded' };
    if (server) backend = { state: 'observed', serverSpanId: server.spanId, durMs: server.durMs, status: server.attrs?.['http.status'], how: 'a backend request span joined to this request' };
    else if (route) backend = { state: 'static', how: 'the route the code index matched to this URL (static analysis); the backend was not recorded' };
    if (route) Object.assign(backend, { route: `${route.method} ${route.path}`, file: route.file, line: route.line, ...(handlerSym ? { handler: { name: handlerSym.name, file: handlerSym.file, line: handlerSym.line } } : {}) });

    // what ran on the backend for this request, in order
    const steps = [];
    if (server) {
      const walk = (s, depth) => {
        for (const k of (kids.get(s.spanId) || []).sort((a, b) => a.t0 - b.t0)) {
          if (k.kind === 'function' || k.kind === 'http.client' || k.kind === 'exception') {
            const isHandler = handlerSym && k.fn === handlerSym.name && k.file && (k.file === handlerSym.file || handlerSym.file.endsWith(k.file) || k.file.endsWith(handlerSym.file));
            const role = k.kind === 'function' ? (isHandler ? 'controller' : roleOf(k.file, k.fn)) : 'other';
            steps.push({ spanId: k.spanId, name: k.fn || k.name, kind: k.kind, file: k.file || null, line: k.line || null, durMs: k.durMs, depth, role, roleBasis: isHandler ? 'route' : 'name', outcome: k.outcome, ...(k.error ? { error: { name: k.error.name, message: k.error.message, file: k.error.file, line: k.error.line } } : {}), ...(k.ret ? { ret: k.ret } : {}) });
          }
          walk(k, depth + 1);
        }
      };
      walk(server, 0);
    } else if (route && handlerSym && index) {
      const f = traceFlow(index, [handlerSym.id], { maxDepth: 3, maxSymbols: 8 });
      for (const sy of f.symbols) steps.push({ name: sy.name, kind: 'function', file: sy.file, line: sy.line, depth: 0, role: sy.id === handlerSym.id ? 'controller' : roleOf(sy.file, sy.name), roleBasis: sy.id === handlerSym.id ? 'route' : 'name', static: true });
    }
    if (!c.net) notes.push(`Request ${i + 1} (${method} ${path}): its headers and bodies were not captured.`);
    return {
      spanId: c.spanId, n: i + 1, method, url: c.net?.url || `${c.attrs?.['http.host'] || ''}${path}`, path, status: Number.isInteger(status) ? status : null,
      failed: c.outcome === 'error' || (Number.isInteger(status) && status >= 400), durMs: Math.round(c.durMs * 10) / 10, startMs: Math.round((c.t0 - t0) * 10) / 10,
      net: c.net || null, frontend, backend, steps, thirdParty: !!c.attrs?.['http.host'],
    };
  });

  // ---- the stage chain, for the first request that is this app's own ----
  const primary = requests.find((r) => !r.thirdParty) || requests[0];
  const stages = [];
  const stage = (s) => stages.push(s);
  if (click) {
    const a = click.attrs || {};
    let where = null;
    if (index) {
      const m = locateElement(index, { tag: a.tag, id: a.id, testId: a.testId, text: a.label }).matches[0];
      if (m) where = { file: m.file, line: m.line };
    }
    stage({ key: 'click', label: `User clicks ${a.label ? `“${a.label}”` : `<${a.tag || 'element'}>`}`, state: 'observed', ref: click.spanId, ...(where ? { file: where.file, line: where.line, locationState: 'static' } : {}), detail: where ? 'The click was recorded. Where that element is defined comes from the code index.' : 'The click was recorded.' });
  }
  if (primary) {
    const first = browserFns.filter((f) => f.t0 <= (byId.get(primary.spanId)?.t0 ?? Infinity)).sort((x, y) => x.t0 - y.t0);
    if (first.length) {
      const h = first[0];
      stage({ key: 'handler', label: `Frontend code runs: ${h.fn || h.name}`, state: 'observed', ref: h.spanId, file: h.file, line: h.line, detail: first.length > 1 ? `Then ${first.slice(1, 4).map((f) => f.fn || f.name).join(', ')}.` : '' });
    } else if (index && click) {
      const a = click.attrs || {};
      const hs = locateElement(index, { tag: a.tag, id: a.id, testId: a.testId, text: a.label }).handlers;
      if (hs.length) stage({ key: 'handler', label: `Event handler wired to it: ${hs[0].name}`, state: 'static', file: hs[0].file, line: hs[0].line, detail: 'From the code index. The page code is not instrumented, so this run does not prove it executed.' });
    }
    stage({ key: 'request', label: `Request sent: ${primary.method} ${primary.path}`, state: 'observed', ref: primary.spanId, ...(primary.frontend.file ? { file: primary.frontend.file, line: primary.frontend.line, locationState: primary.frontend.state } : {}), detail: primary.frontend.fn ? `Made by ${primary.frontend.fn}.` : '' });
    const b = primary.backend;
    if (b.state === 'observed') stage({ key: 'route', label: `Backend receives it${b.route ? `: ${b.route}` : ''}`, state: 'observed', ref: b.serverSpanId, ...(b.file ? { file: b.file, line: b.line, locationState: 'static' } : {}), detail: `Took ${primary.backend.durMs !== undefined ? `${Math.round(primary.backend.durMs * 10) / 10} ms` : 'unknown time'} on the server.` });
    else if (b.state === 'static') stage({ key: 'route', label: `Route the code maps it to: ${b.route}`, state: 'static', file: b.file, line: b.line, detail: 'From the code index. The backend was not recorded, so this is what the code says, not proof it ran.' });
    for (const st of primary.steps.slice(0, 10)) {
      stage({ key: `step-${stages.length}`, label: `${ROLE_LABEL[st.role]}: ${st.name}`, state: st.static ? 'static' : 'observed', ref: st.spanId, file: st.file, line: st.line, role: st.role, roleBasis: st.roleBasis, ...(st.outcome === 'error' ? { failed: true } : {}), detail: st.error ? `Failed: ${st.error.name}: ${st.error.message}` : st.roleBasis === 'name' ? 'Role guessed from the file and function name.' : '' });
    }
    if (primary.status !== null) stage({ key: 'response', label: `Response returns: ${primary.status}${primary.net?.statusText ? ` ${primary.net.statusText}` : ''}`, state: 'observed', ref: primary.spanId, failed: primary.failed, detail: `${primary.durMs} ms from request to response.` });
    const after = browserFns.filter((f) => f.t0 >= (byId.get(primary.spanId) ? END(byId.get(primary.spanId)) - 2 : Infinity));
    if (after.length) stage({ key: 'ui', label: `Frontend reacts: ${after[0].fn || after[0].name}`, state: 'observed', ref: after[0].spanId, file: after[0].file, line: after[0].line, detail: after.length > 1 ? `Then ${after.slice(1, 4).map((f) => f.fn || f.name).join(', ')}.` : '' });
    else stage({ key: 'ui', label: 'Frontend updates its state', state: 'not_observed', detail: 'Not observed. What the page did with the response is only recorded when its code is instrumented.' });
  }
  if (!requests.length) notes.push('No network request was made in the recorded window. The click may have only changed the page locally, or the request happened later than the window.');
  if (requests.length && !hasNode) notes.push('Only the browser side was recorded. Run the backend with tracing (mikiwame trace -- node server.js) to see what ran behind each request. A backend in another language cannot be traced; its route comes from the code index.');
  if (browserFns.length === 0 && requests.length) notes.push('The page\'s own functions were not instrumented, so frontend steps come from the code index.');
  notes.push('One recording shows one run. It does not prove other inputs behave the same.');

  return {
    traceId: trace.traceId, title: trace.name, startedAt: trace.t0, durMs: Math.round(trace.durMs), trigger: click ? { label: click.attrs?.label || null, tag: click.attrs?.tag || null, id: click.attrs?.id || null } : null,
    requests, stages, notes: [...new Set(notes)], sources: { browser: spans.some((s) => s.source === 'browser'), node: hasNode },
  };
}

/** The flow as text for the AI: stages with how each is known, and each request's redacted data. Cited through [R#] refs where given. */
export function flowForModel(flow, { refOf = () => null, escape = (s) => s } = {}) {
  const out = [];
  const L = { observed: 'OBSERVED', static: 'STATIC (code index, not proof it ran)', not_observed: 'NOT OBSERVED' };
  out.push('<investigation_flow>');
  flow.stages.forEach((s, i) => { const r = s.ref ? refOf(s.ref) : null; out.push(escape(`${i + 1}. ${s.label} — ${L[s.state]}${r ? ` [${r}]` : ''}${s.file ? ` · ${loc(s.file, s.line)}${s.locationState === 'static' ? ' (static)' : ''}` : ''}${s.role && s.roleBasis === 'name' ? ' · role guessed from name' : ''}${s.failed ? ' · FAILED' : ''}`)); });
  out.push('</investigation_flow>');
  for (const r of flow.requests.slice(0, 6)) {
    const ref = refOf(r.spanId);
    out.push(`<request n="${r.n}"${ref ? ` ref="${ref}"` : ''}>`);
    out.push(escape(`${r.method} ${r.url} -> ${r.status ?? 'no response'} in ${r.durMs} ms`));
    if (r.net?.reqHeaders && Object.keys(r.net.reqHeaders).length) out.push(escape(`request headers set by the app: ${Object.entries(r.net.reqHeaders).map(([k, v]) => `${k}: ${v}`).join('; ')}`.slice(0, 500)));
    if (r.net?.reqBody) out.push(escape(`request body (redacted): ${r.net.reqBody.replace(/\s+/g, ' ')}`.slice(0, 700)));
    if (r.net?.resBody) out.push(escape(`response body (redacted): ${r.net.resBody.replace(/\s+/g, ' ')}`.slice(0, 900)));
    if (!r.net) out.push('headers and bodies: not captured');
    out.push(escape(`frontend: ${r.frontend.state}${r.frontend.file ? ` ${loc(r.frontend.file, r.frontend.line)}${r.frontend.fn ? ` (${r.frontend.fn})` : ''}` : ''}; backend: ${r.backend.state}${r.backend.route ? ` ${r.backend.route}` : ''}${r.backend.file ? ` ${loc(r.backend.file, r.backend.line)}` : ''}`));
    out.push('</request>');
  }
  return out.join('\n');
}
