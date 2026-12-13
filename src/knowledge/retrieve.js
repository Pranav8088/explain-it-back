// Hybrid retrieval over the knowledge graph. Deterministic: same index + same question = same evidence.
//
// Channels (fused with reciprocal-rank fusion, so no single one decides):
//   element    the clicked screen element -> UI facts -> UI event -> handler (strongest signal)
//   page       the page URL -> page route -> its handler
//   symbol     identifiers and words in the question that name entities exactly
//   route      URL paths in the question ("/api/subscribe")
//   lexical    BM25 over identifier-aware terms (SQLite FTS5)
//   concept    the same, with code synonyms (login ~ authenticate ~ session)
//   vector     embedding similarity (local hashing embedder by default)
//   memory     entities behind previously VERIFIED answers whose evidence is still current
// Then the graph is walked from the best seeds: forward along the execution path (TRIGGERS, CALLS, REQUESTS,
// ROUTES_TO, QUERIES, MODIFIES) and, for flow questions, backward to the entry points. Every hop keeps its
// provenance. Coverage of the flow stages and every gap (missing stage, ambiguous edge, unindexed file,
// stale Graphify fact, evidence cut for the token budget) is reported, never hidden.
import { conceptOf, conceptWords, estimateTokens, GENERATED_FILE, queryTerms, TEST_FILE } from './util.js';
import { labelOf, pathLabel } from './provenance.js';
import { routeMatch } from '../indexer/build.js';

const VIRTUAL = /^(table|env|ext):/;
const FLOW_FORWARD = ['TRIGGERS', 'CALLS', 'REQUESTS', 'ROUTES_TO', 'QUERIES', 'MODIFIES', 'RENDERS'];
const FLOW_BACKWARD = ['CALLS', 'ROUTES_TO', 'REQUESTS', 'TRIGGERS'];
const CODE_KINDS = new Set(['function', 'method', 'component', 'class', 'interface', 'type', 'variable', 'route', 'ui_event', 'file', 'test', 'config', 'db_table', 'db_procedure']);
const RRF_K = 20;

export const STAGES = [
  { stage: 'ui_entry', label: 'UI entry point', needs: 'ui' },
  { stage: 'event_handler', label: 'Event handler', needs: 'ui' },
  { stage: 'api_request', label: 'API request', needs: 'clientRequests' },
  { stage: 'backend_route', label: 'Backend route', needs: 'routes' },
  { stage: 'middleware', label: 'Middleware', needs: 'middleware', optional: true },
  { stage: 'service', label: 'Service / business logic', needs: 'services', optional: true },
  { stage: 'data_access', label: 'Database / data access', needs: 'data' },
  { stage: 'response', label: 'Response path', needs: 'routes', optional: true },
];

/** What kind of question this is. A lens, when given, decides. */
export function analyzeQuestion(text, lens) {
  const q = String(text || '');
  const lower = q.toLowerCase();
  let intent = 'explain';
  if (/\b(what happens|how does|how do|how is|flow|when (i|you|a user) (click|press|submit|tap)|trace|end[- ]to[- ]end|step by step|walk me through|lifecycle|process(es)?)\b/.test(lower)) intent = 'flow';
  else if (/\bwhy\b/.test(lower)) intent = 'why';
  else if (/\b(where is|where are|which file|which files|where do|where does|find the)\b/.test(lower)) intent = 'where';
  else if (/\b(architecture|overview|structure|modules|high[- ]level|big picture)\b/.test(lower)) intent = 'architecture';
  else if (/\b(bug|bugs|broken|wrong|vulnerab|security issue)\b/.test(lower)) intent = 'bugs';
  else if (/^\s*what (is|does|are)\b/.test(lower)) intent = 'what';
  if (lens && { flow: 'flow', how: 'flow', why: 'why', bugs: 'bugs', design: 'explain', improve: 'explain', what: 'what', explain: null }[lens]) intent = { flow: 'flow', how: 'flow', why: 'why', bugs: 'bugs', design: 'explain', improve: 'explain', what: 'what' }[lens];
  const identifiers = [...new Set([...q.matchAll(/`([^`]+)`|\b([A-Za-z_$][\w$]*(?:[A-Z_][\w$]*|\(\)))/g)].map((m) => (m[1] || m[2]).replace(/\(\)$/, '')).filter((s) => /[A-Z_]/.test(s.slice(1)) || /\(\)$/.test(s) || s.includes('_')))];
  const routes = [...new Set([...q.matchAll(/(?:^|\s|`)((?:GET|POST|PUT|PATCH|DELETE)\s+)?(\/[\w\-/:{}.]*[\w}])/gi)].map((m) => ({ method: (m[1] || '').trim().toUpperCase(), path: m[2] })))];
  const paths = [...new Set([...q.matchAll(/\b([\w.-]+\/)*[\w.-]+\.(?:m?[jt]sx?|py|go|java|kt|rb|php|rs|cs|swift|vue|svelte|sql|md)\b/g)].map((m) => m[0]))];
  const terms = queryTerms(q);
  const concepts = [...new Set(terms.map(conceptOf).filter(Boolean))];
  return { intent, identifiers, routes, paths, terms, concepts, flowish: intent === 'flow' };
}

/**
 * @param {object} ctx  {code, vectors, embedder, memory}
 * @param {object} o    {question, element, pageUrl, lens, budgetTokens, priorAnswers}
 */
export function retrieveEvidence(ctx, { question = '', element, pageUrl, lens, budgetTokens = 8000, priorAnswers = [], includeTests, observations = [] } = {}) {
  const { code } = ctx;
  // The question's own words win over a stale selection: "how does the subscribe button work?" while Add to cart
  // is still selected is a question about Subscribe. Also finds a named element when nothing is selected.
  const elementNotes = [];
  const named = namedElement(code, question, element);
  if (named) {
    if (element) elementNotes.push(`The question names "${named.text}", not the selected element "${elementLabel(element)}", so this answer is about "${named.text}".`);
    element = named;
    observations = [];
  }
  const a = analyzeQuestion([question, element?.text].filter(Boolean).join(' '), lens);
  if (element) a.flowish = a.flowish || ['explain', 'flow', 'what'].includes(a.intent);
  const aboutTests = includeTests ?? a.terms.some((t) => /^(test|tests|spec|specs|testing|fixture|mock)$/.test(t));
  const channels = {};
  const put = (channel, id, rank, why) => { if (!id) return; (channels[channel] ||= new Map()); if (!channels[channel].has(id)) channels[channel].set(id, { rank, why }); };
  const notes = [...elementNotes];

  // ---------- element ----------
  let located = null;
  if (element) {
    located = locate(code, element);
    located.handlers.forEach((h, i) => put('element', h.id, i, 'handler of the picked element'));
    located.events.forEach((e, i) => put('element', e.id, i + 1, 'UI event of the picked element'));
    located.components.forEach((c, i) => put('element', c.id, i + 3, 'code around the picked element'));
    if (!located.matches.length) notes.push('The picked element was not found in the indexed code (no matching id, test id, label or text).');
  }
  // ---------- page ----------
  if (pageUrl) {
    let path = '/';
    try { path = new URL(pageUrl, 'http://x').pathname; } catch { /* keep "/" */ }
    let i = 0;
    for (const r of code.entitiesByKind('route')) if (r.data.page && pagePathMatches(r.data.path, path)) for (const e of code.edgesFrom(r.id, ['ROUTES_TO'])) if (e.dst) put('page', e.dst, i++, 'page route');
  }
  // ---------- symbol ----------
  let rank = 0;
  for (const id of a.identifiers) for (const e of code.entitiesByName(id.split('.').pop()).filter((x) => CODE_KINDS.has(x.kind))) put('symbol', e.id, rank++, `named in the question: ${id}`);
  for (const t of new Set(a.terms)) if (t.length >= 4) for (const e of code.entitiesByName(t).filter((x) => CODE_KINDS.has(x.kind) && x.kind !== 'file')) put('symbol', e.id, rank++, `named in the question: ${t}`);
  for (const p of a.paths) for (const f of code.entitiesByName(p.split('/').pop()).filter((x) => x.kind === 'file' || x.kind === 'test')) if (f.file.endsWith(p)) put('symbol', f.id, rank++, 'file named in the question');
  // ---------- route ----------
  rank = 0;
  if (a.routes.length) for (const r of code.entitiesByKind('route')) for (const want of a.routes) if (routeMatch(want.path, r.data.path) && (!want.method || want.method === r.data.method || r.data.method === 'ANY')) put('route', r.id, rank++, `route ${r.name}`);
  // ---------- lexical / concept ----------
  const chunkEntity = new Map();
  const ftsInto = (channel, terms, limit) => {
    code.fts(terms, limit).forEach((h, i) => {
      if (h.kind === 'doc' || h.kind === 'adr') return; // docs are their own section
      const id = h.kind === 'module' || h.kind === 'markup' ? h.id : h.entity_id;
      chunkEntity.set(h.id, h.entity_id);
      put(channel, id, i, 'text match');
    });
  };
  ftsInto('lexical', [...a.terms, ...a.identifiers.flatMap((x) => queryTerms(x))], 40);
  if (a.concepts.length) ftsInto('concept', a.concepts.flatMap(conceptWords).filter((w) => !w.includes('_')).slice(0, 24), 30);
  // ---------- vector ----------
  if (ctx.vectors && ctx.embedder && question) {
    try {
      const qv = ctx.embedder.embedOne ? ctx.embedder.embedOne(question) : null;
      if (qv) {
        const lexicalIds = [...(channels.lexical?.keys() || [])];
        ctx.vectors.search(qv, { k: 40, among: ctx.vectors.stats?.().mode === 'rerank' ? lexicalIds.slice(0, 300) : undefined }).forEach((h, i) => {
          const c = code.chunk(h.id);
          if (!c || c.kind === 'doc' || c.kind === 'adr' || h.score < 0.12) return;
          put('vector', c.kind === 'module' || c.kind === 'markup' ? c.id : c.entity_id, i, `semantic similarity ${h.score.toFixed(2)}`);
        });
      }
    } catch (e) { notes.push(`Vector search skipped: ${e.message}`); }
  }
  // ---------- memory: verified answers whose evidence is still current ----------
  priorAnswers.forEach((p, i) => (p.entities || []).forEach((id, j) => put('memory', id, i * 4 + j, 'used by a verified earlier answer')));

  // ---------- fuse ----------
  const W = { element: 4, page: 2, route: 2.5, symbol: 2, memory: 1.2, lexical: 1, vector: 0.8, concept: 0.5 };
  const fused = new Map();
  for (const [ch, m] of Object.entries(channels)) {
    for (const [id, { rank: r, why }] of m) {
      const f = fused.get(id) || { id, score: 0, why: [], channels: [] };
      f.score += W[ch] / (RRF_K + r);
      f.why.push(why);
      f.channels.push(ch);
      fused.set(id, f);
    }
  }
  const resolveSeed = (id) => {
    if (id.includes('::')) return { entity: code.entity(chunkEntity.get(id) || id.split('::')[0]), chunkId: id };
    return { entity: code.entity(id), chunkId: null };
  };
  let ranked = [...fused.values()].map((f) => ({ ...f, ...resolveSeed(f.id) })).filter((f) => f.entity);
  for (const f of ranked) {
    if (!aboutTests && (TEST_FILE.test(f.entity.file || '') || f.entity.kind === 'test')) f.score *= 0.3;
    if (GENERATED_FILE.test(f.entity.file || '')) f.score *= 0.5;
    if (['type', 'interface', 'variable'].includes(f.entity.kind)) f.score *= 0.6;
  }
  ranked.sort((x, y) => y.score - x.score);
  const top = ranked[0]?.score || 0;
  const strongSeeds = element && located?.handlers.length ? 2 : 0;
  const seeds = ranked.filter((f, i) => i < strongSeeds || f.score >= top * 0.35).slice(0, a.flowish ? 5 : 7);

  // ---------- graph expansion ----------
  const nodes = new Map(); // id -> {entity, origin, depth, label, chunkId}
  const edges = new Map(); // key -> edge
  const unresolved = [];
  const addNode = (entity, origin, depth, label, extra = {}) => {
    if (!entity) return false;
    const key = extra.chunkId || entity.id;
    if (nodes.has(key)) return false;
    nodes.set(key, { entity, origin, depth, label, ...extra });
    return true;
  };
  for (const s of seeds) addNode(s.entity, s.channels.includes('element') ? 'element' : 'seed', 0, 'retrieved', { chunkId: s.chunkId, why: s.why.slice(0, 2), score: s.score });
  const edgeKey = (e) => `${e.src}|${e.type}|${e.dst || e.target_name}`;
  const takeEdge = (e) => {
    const k = edgeKey(e);
    const prev = edges.get(k);
    if (prev) { if (!prev.provenances.includes(e.provenance)) prev.provenances.push(e.provenance); return; }
    edges.set(k, { ...e, provenances: [e.provenance] });
    if (e.status !== 'resolved') unresolved.push(e);
  };
  const maxNodes = a.flowish ? 26 : 16;
  // Recorded clicks: routes the running app really called right after this element was clicked. They join the
  // walk as seeds (so the backend path is followed), and are linked below as corroboration, never as proof.
  const observedRoutes = new Map(); // route id -> {count, statuses, sameGeneration}
  const unmatchedObs = [];
  for (const o of observations) {
    if (!o.route_id) { unmatchedObs.push(o); continue; }
    const r = code.entity(o.route_id);
    if (!r) { unmatchedObs.push(o); continue; }
    const cur = observedRoutes.get(r.id) || { count: 0, statuses: new Set(), sameGeneration: false, method: o.method, path: o.path };
    cur.count++;
    if (o.status != null) cur.statuses.add(o.status);
    if (o.generation === code.currentGeneration()) cur.sameGeneration = true;
    observedRoutes.set(r.id, cur);
    addNode(r, 'observed', 1, 'inferred');
  }
  // Forward: what happens next.
  let frontier = [...nodes.values()].map((n) => n.entity.id);
  for (let depth = 1; depth <= (a.flowish ? 6 : 3) && frontier.length && nodes.size < maxNodes; depth++) {
    const next = [];
    for (const id of frontier) {
      for (const e of code.edgesFrom(id, FLOW_FORWARD)) {
        if (e.status === 'external' || e.status === 'pending') continue;
        if (e.type === 'RENDERS' && !a.flowish) continue;
        takeEdge(e);
        if (e.status !== 'resolved' || !e.dst) continue;
        if (VIRTUAL.test(e.dst)) continue;
        const target = code.entity(e.dst);
        if (!target || (!aboutTests && target.kind === 'test')) continue;
        if (nodes.size < maxNodes && addNode(target, 'path', depth, labelOf(e.provenance))) next.push(target.id);
      }
    }
    frontier = next;
  }
  // Backward (flow questions): how execution gets here, up to the entry point.
  if (a.flowish) {
    let back = seeds.map((s) => s.entity.id);
    for (let depth = 1; depth <= 4 && back.length && nodes.size < maxNodes + 6; depth++) {
      const next = [];
      for (const id of back) {
        const incoming = code.edgesTo(id, FLOW_BACKWARD).filter((e) => e.status === 'resolved' && e.src);
        // A popular helper has many callers: only follow when the way in is specific.
        if (incoming.filter((e) => e.type === 'CALLS').length > 3) continue;
        for (const e of incoming) {
          const src = code.entity(e.src);
          if (!src || (!aboutTests && (src.kind === 'test' || TEST_FILE.test(src.file || '')))) continue;
          takeEdge(e);
          if (addNode(src, 'entry-path', -depth, labelOf(e.provenance))) next.push(src.id);
          // And forward from a newly found route/handler: e.g. its other calls.
        }
      }
      back = next;
    }
    // Fill in forward edges between nodes that were reached from both directions.
    const ids = new Set([...nodes.values()].map((n) => n.entity.id));
    for (const id of ids) for (const e of code.edgesFrom(id, FLOW_FORWARD)) if (e.status === 'resolved' && (ids.has(e.dst) || VIRTUAL.test(e.dst || ''))) takeEdge(e);
  }
  // Middleware for routes on the path; global middleware registered in the route's app.
  const middleware = [];
  for (const n of [...nodes.values()]) {
    if (n.entity.kind !== 'route') continue;
    for (const e of code.edgesTo(n.entity.id, ['HANDLES'])) {
      takeEdge(e);
      if (e.status === 'resolved' && e.src) { const m = code.entity(e.src); if (m) { addNode(m, 'middleware', n.depth, labelOf(e.provenance)); middleware.push({ route: n.entity.id, id: m.id, label: labelOf(e.provenance) }); } }
    }
  }
  // Link recordings to the path. A relationship the code shows keeps its own label; the recording is added to its
  // provenance as corroboration. A route reached only through a recording is linked as runtime-correlated (inferred).
  const observedNotes = [];
  for (const [routeId, o] of observedRoutes) {
    const statuses = [...o.statuses].join('/') || '?';
    const fromCode = [...edges.values()].filter((e) => e.type === 'REQUESTS' && e.dst === routeId && e.status === 'resolved');
    if (fromCode.length) {
      for (const e of fromCode) { if (!e.provenances.includes('runtime-observed')) e.provenances.push('runtime-observed'); e.observed = { count: o.count, statuses }; }
      observedNotes.push(`Recorded clicks (${o.count}) called ${code.entity(routeId)?.name} → ${statuses}, matching what the code shows${o.sameGeneration ? '' : ' (recorded on an earlier version of the code)'}.`);
    } else {
      const from = located?.handlers[0]?.id || located?.events[0]?.id || null;
      takeEdge({ id: `obs:${routeId}`, src: from, dst: routeId, type: 'REQUESTS', target_name: `${o.method} ${o.path}`, status: 'resolved', provenance: 'runtime-correlated', confidence: 0.5, origin_file: null, line: null, data: { observed: { count: o.count, statuses } } });
      observedNotes.push(`A recorded click called ${code.entity(routeId)?.name} → ${statuses}, but no code path from the element to it was found in the index (inferred link).`);
    }
  }
  for (const o of unmatchedObs.slice(0, 5)) {
    observedNotes.push(o.host ? `A recorded click called the third-party service ${o.host} (${o.method} ${o.path} → ${o.status ?? '?'}): outside this repository.` : `A recorded click called ${o.method} ${o.path} → ${o.status ?? '?'}, which matches no route in the code index (another service, or code that is not indexed).`);
  }
  const globalMiddleware = code.edgesFrom(`file:${[...nodes.values()].find((n) => n.entity.kind === 'route')?.entity.file}`, ['USES']).filter((e) => e.data?.role === 'middleware' && e.status === 'resolved');

  // ---------- order: execution order from the entry points ----------
  const order = orderNodes([...nodes.values()], [...edges.values()]);

  // ---------- coverage ----------
  const caps = code.capabilities();
  const coverage = a.flowish ? computeCoverage(code, { nodes: order, edges: [...edges.values()], caps, located, middleware, globalMiddleware }) : null;

  // ---------- docs ----------
  const docs = relatedDocs(code, order, a);

  // ---------- gaps ----------
  const gaps = [];
  for (const n of notes) gaps.push({ type: 'note', text: n });
  // Runtime evidence is reported with its own type: corroboration is not a gap (an unmatched request is).
  for (const n of observedNotes) gaps.push({ type: 'runtime', text: n });
  if (coverage) for (const s of coverage.stages) if (s.status === 'missing' || s.status === 'unresolved') gaps.push({ type: 'stage', stage: s.stage, text: `${s.label}: ${s.status === 'missing' ? 'not found in the indexed code' : 'found a reference but could not resolve it'}${s.note ? ` (${s.note})` : ''}` });
  for (const e of unresolved) {
    const from = code.entity(e.src)?.qname || e.src;
    gaps.push({ type: 'edge', text: e.status === 'ambiguous'
      ? `${from} ${e.type} "${e.target_name}": ambiguous between ${e.candidates?.length || 0} definitions (${(e.candidates || []).slice(0, 3).map((c) => c.replace(/^sym:/, '')).join(', ')})`
      : `${from} ${e.type} "${e.target_name}": unresolved${e.data?.why ? ` (${e.data.why})` : ''}`, at: `${e.origin_file}:${e.line}` });
  }
  const touchedFiles = new Set(order.map((n) => n.entity.file).filter(Boolean));
  const skipped = code.skipped().filter((s) => [...touchedFiles].some((f) => f.split('/').slice(0, -1).join('/') === s.path.split('/').slice(0, -1).join('/')) && !/unsupported/.test(s.reason)).slice(0, 5);
  for (const s of skipped) gaps.push({ type: 'unindexed', text: `${s.path} is next to this code but was not indexed: ${s.reason}` });
  const staleGraphify = [...code.graphifyFiles().values()].filter((g) => g.stale && touchedFiles.has(g.path));
  for (const g of staleGraphify) gaps.push({ type: 'stale', text: `Graphify facts for ${g.path} are older than the file and were not used (run: graphify update .)` });

  // ---------- budget ----------
  return pack(code, { a, question, lens, order, edges: [...edges.values()], coverage, docs, gaps, budgetTokens, priorAnswers, seeds, located, element });
}

const elementLabel = (el) => String(el?.text || el?.ariaLabel || el?.id || el?.testId || '').trim();
const GENERIC_UI = new Set(['button', 'link', 'page', 'screen', 'form', 'this', 'that', 'it', 'here', 'click', 'submit', 'ok', 'yes', 'no', 'menu', 'home']);

/**
 * A screen element the question names by its visible label, id or test id ("subscribe button", "Add to cart"),
 * when that is not the selected element. Longest phrase wins. Null when the question is about the selection
 * ("this", or it repeats the selection's label) or names nothing found in the UI facts.
 */
export function namedElement(code, question, element) {
  const words = String(question || '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const selected = [element?.text, element?.ariaLabel, element?.id, element?.testId].filter(Boolean).map((x) => String(x).toLowerCase().trim());
  const q = words.join(' ');
  if (selected.some((s) => s.length >= 2 && q.includes(s))) return null;
  const phrases = new Set();
  for (let n = Math.min(4, words.length); n >= 1; n--) for (let i = 0; i + n <= words.length; i++) {
    const ph = words.slice(i, i + n).join(' ');
    if (ph.length >= 3 && !(n === 1 && GENERIC_UI.has(ph))) phrases.add(ph);
  }
  const hits = code.uiFactsByText([...phrases]);
  if (!hits.length) return null;
  const best = hits.sort((x, y) => y.text.length - x.text.length)[0];
  if (selected.includes(best.text.toLowerCase())) return null;
  return { text: best.text, tag: element?.tag };
}

function pagePathMatches(routePath, path) {
  const esc = routePath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+').replace(/\*/g, '.*');
  return new RegExp(`^${esc}/?$`).test(path) || (routePath === '/' && /^\/(index\.html?)?$/.test(path));
}

/** Finds a screen element in the code: ids and test ids first, then labels and text, disambiguated by context. */
export function locate(code, element) {
  const wanted = [];
  const want = (v, how, weight) => { const t = String(v || '').trim().replace(/\s+/g, ' ').toLowerCase(); if (t.length >= 2 && t.length <= 80) wanted.push({ t, how, weight }); };
  want(element.testId, 'test id', 4);
  want(element.id, 'id', 4);
  want(element.ariaLabel, 'aria-label', 3);
  want(element.name, 'name', 3);
  want(element.placeholder, 'placeholder', 2);
  want(element.text, 'visible text', 2);
  if (element.href && !/^https?:/.test(element.href)) want(element.href.split(/[?#]/)[0].split('/').pop(), 'link target', 1);
  const matches = [];
  for (const f of code.uiFactsByText([...new Set(wanted.map((w) => w.t))])) {
    const hit = wanted.filter((w) => w.t === f.text.toLowerCase()).sort((x, y) => y.weight - x.weight)[0];
    if (hit) matches.push({ file: f.file, line: f.line, text: f.text, how: hit.how, weight: hit.weight });
  }
  const near = [
    ...(element.near || []),
    element.form?.ariaLabel,
    element.form?.name,
    element.form?.id,
  ].map((s) => String(s || '').trim().toLowerCase()).filter((s) => s.length >= 2);
  if (near.length) {
    const score = new Map();
    for (const m of matches) if (!score.has(m.file)) { const texts = code.uiTextsOfFile(m.file); score.set(m.file, near.filter((n) => texts.includes(n)).length); }
    for (const m of matches) m.weight += 3 * score.get(m.file);
  }
  matches.sort((x, y) => y.weight - x.weight);
  const best = matches[0]?.weight ?? 0;
  const strong = matches.filter((m) => m.weight >= best - 1 || m.how === 'id' || m.how === 'test id');
  const handlers = new Map();
  const events = new Map();
  const components = new Map();
  for (const m of strong.slice(0, 20)) {
    const ev = code.uiEventsNear(m.file, m.line, 3);
    const first = ev.filter((e) => e.start_line === ev[0]?.start_line);
    for (const e of first) {
      events.set(e.id, e);
      for (const t of code.edgesFrom(e.id, ['TRIGGERS'])) if (t.status === 'resolved' && t.dst) { const h = code.entity(t.dst); if (h) handlers.set(h.id, h); }
    }
    const enc = code.enclosing(m.file, m.line);
    if (enc) components.set(enc.id, enc);
  }
  return { matches: matches.slice(0, 12), strong: strong.length, handlers: [...handlers.values()], events: [...events.values()], components: [...components.values()], byId: strong.some((m) => m.how === 'id' || m.how === 'test id') };
}

function orderNodes(nodes, edges) {
  const ids = new Set(nodes.map((n) => n.entity.id));
  const inSet = edges.filter((e) => e.status === 'resolved' && ids.has(e.src) && ids.has(e.dst) && e.src !== e.dst);
  const indeg = new Map([...ids].map((id) => [id, 0]));
  for (const e of inSet) indeg.set(e.dst, indeg.get(e.dst) + 1);
  const out = new Map();
  for (const e of inSet) (out.get(e.src) || out.set(e.src, []).get(e.src)).push(e.dst);
  const stageRank = (n) => ({ ui_event: 0, component: 1, route: 3, db_table: 9 }[n.entity.kind] ?? 2);
  const roots = nodes.filter((n) => indeg.get(n.entity.id) === 0).sort((x, y) => stageRank(x) - stageRank(y) || x.depth - y.depth || (y.score || 0) - (x.score || 0));
  const seen = new Set();
  const result = [];
  const visit = (n) => {
    const queue = [n];
    while (queue.length) {
      const cur = queue.shift();
      if (seen.has(cur.chunkId || cur.entity.id)) continue;
      seen.add(cur.chunkId || cur.entity.id);
      result.push(cur);
      for (const d of out.get(cur.entity.id) || []) { const m = nodes.find((x) => x.entity.id === d && !x.chunkId); if (m) queue.push(m); }
    }
  };
  for (const r of roots) visit(r);
  for (const n of nodes) if (!seen.has(n.chunkId || n.entity.id)) { seen.add(n.chunkId || n.entity.id); result.push(n); }
  return result;
}

function computeCoverage(code, { nodes, edges, caps, located, middleware, globalMiddleware }) {
  const byType = (t) => edges.filter((e) => e.type === t);
  const ids = new Set(nodes.map((n) => n.entity.id));
  const label = (e) => labelOf(e.provenance, e.status);
  const stage = (s, found) => ({ ...s, ...found });
  const stages = [];
  const applicable = (s) => !!caps[s.needs];
  const evIds = (list) => list.map((x) => x.id || x).filter(Boolean);
  const best = (labels) => (labels.includes('verified') ? 'verified' : labels.includes('inferred') ? 'inferred' : labels.includes('unresolved') ? 'unresolved' : null);

  const uiNodes = nodes.filter((n) => n.entity.kind === 'ui_event');
  const trig = byType('TRIGGERS').filter((e) => ids.has(e.src));
  const req = byType('REQUESTS').filter((e) => ids.has(e.src));
  const routeNodes = nodes.filter((n) => n.entity.kind === 'route');
  const data = [...byType('QUERIES'), ...byType('MODIFIES')].filter((e) => ids.has(e.src));
  const dataRole = nodes.filter((n) => n.entity.roles?.data_access);
  const service = nodes.filter((n) => n.entity.roles?.service && n.entity.kind !== 'route');
  const handlers = byType('ROUTES_TO').filter((e) => ids.has(e.src) && e.status === 'resolved');
  const responders = nodes.filter((n) => n.entity.data?.sendsResponse && (n.entity.kind === 'route' || handlers.some((h) => h.dst === n.entity.id)));
  const consumers = nodes.filter((n) => n.entity.data?.consumesResponse && req.some((r) => r.src === n.entity.id));

  for (const s of STAGES) {
    let status = null;
    let evidence = [];
    let note = '';
    if (s.stage === 'ui_entry') {
      if (located?.matches.length) { status = located.byId ? 'verified' : 'inferred'; note = located.byId ? 'matched by id / test id' : 'matched by visible text or label'; evidence = evIds(uiNodes.map((n) => n.entity)); }
      else if (uiNodes.length) { status = best(trig.map(label)) || 'inferred'; evidence = evIds(uiNodes.map((n) => n.entity)); }
    } else if (s.stage === 'event_handler') {
      const ok = trig.filter((e) => e.status === 'resolved');
      if (ok.length) { status = best(ok.map(label)); evidence = evIds(ok.map((e) => e.dst)); } else if (trig.length) status = 'unresolved';
    } else if (s.stage === 'api_request') {
      if (req.length) { status = best(req.map(label)); evidence = evIds(req.map((e) => e.src)); if (status === 'inferred') note = 'URL or HTTP method only partly matched'; if (status === 'unresolved') note = req.find((e) => e.status !== 'resolved')?.data?.why || ''; }
    } else if (s.stage === 'backend_route') {
      if (routeNodes.length) { const via = req.filter((e) => e.status === 'resolved' && routeNodes.some((r) => r.entity.id === e.dst)); status = via.length ? best(via.map(label)) : 'verified'; evidence = evIds(routeNodes.map((n) => n.entity)); if (!via.length && req.length) note = 'route found, but not linked to the request'; }
    } else if (s.stage === 'middleware') {
      if (middleware.length) { status = best(middleware.map((m) => m.label)); evidence = middleware.map((m) => m.id); }
      else if (globalMiddleware.length) { status = 'inferred'; note = `global middleware registered (${globalMiddleware.map((g) => code.entity(g.dst)?.name || g.target_name).join(', ')}); it likely runs before this route`; evidence = evIds(globalMiddleware.map((g) => g.dst)); }
    } else if (s.stage === 'service') {
      if (service.length) { status = 'inferred'; evidence = evIds(service.map((n) => n.entity)); note = 'identified by naming/folder convention'; }
      else {
        const behind = handlers.flatMap((h) => edges.filter((e) => e.type === 'CALLS' && e.src === h.dst && e.status === 'resolved'));
        if (behind.length) { status = best(behind.map(label)); evidence = evIds(behind.map((e) => e.dst)); note = 'code the route handler calls'; }
      }
    } else if (s.stage === 'data_access') {
      if (data.length) { status = best(data.map(label)); evidence = evIds(data.map((e) => e.src)); const undeclared = data.filter((e) => e.dst?.startsWith('table:')); if (undeclared.length) note = `table${undeclared.length > 1 ? 's' : ''} ${[...new Set(undeclared.map((e) => e.dst.slice(6)))].join(', ')} named in code; no schema for it in the repo`; }
      else if (dataRole.length) { status = 'inferred'; evidence = evIds(dataRole.map((n) => n.entity)); note = 'identified by folder/name convention (no query found)'; }
    } else if (s.stage === 'response') {
      if (responders.length) { status = 'inferred'; evidence = evIds(responders.map((n) => n.entity)); note = 'handler sends a response' + (consumers.length ? '; the caller reads it' : ''); }
    }
    if (!status) status = applicable(s) ? (s.optional ? 'not_detected' : 'missing') : 'not_applicable';
    if (status === 'not_applicable') note = `this repository has no ${s.needs === 'clientRequests' ? 'frontend HTTP calls' : s.needs === 'ui' ? 'UI code' : s.needs === 'routes' ? 'HTTP routes' : s.needs === 'data' ? 'database or data-access code' : s.needs}`;
    stages.push(stage(s, { status, evidence: [...new Set(evidence)].slice(0, 6), note }));
  }
  const required = stages.filter((s) => !s.optional && s.status !== 'not_applicable');
  const found = required.filter((s) => s.status === 'verified' || s.status === 'inferred').length;
  return { stages, score: required.length ? found / required.length : 1, complete: required.every((s) => s.status === 'verified' || s.status === 'inferred'), label: pathLabel(required.map((s) => (s.status === 'verified' ? 'verified' : s.status === 'inferred' ? 'inferred' : 'unresolved'))) };
}

function relatedDocs(code, order, a) {
  const out = new Map();
  const add = (entity, why, score) => { if (entity && !out.has(entity.id)) out.set(entity.id, { entity, why, score }); };
  for (const n of order.slice(0, 12)) {
    for (const id of [n.entity.id, `file:${n.entity.file}`]) {
      for (const e of code.edgesTo(id, ['DOCUMENTS'])) {
        if (e.status !== 'resolved' || !e.src) continue;
        const d = code.entity(e.src);
        if (!d) continue;
        if (d.kind === 'documentation') for (const s of code.entitiesInFile(d.file).filter((x) => x.kind === 'doc')) add(s, `documents ${n.entity.qname}`, 3);
        else add(d, `documents ${n.entity.qname}`, 3);
      }
    }
  }
  const names = order.slice(0, 6).map((n) => n.entity.name).filter((x) => x && x.length > 3);
  for (const [i, h] of code.fts([...a.terms, ...names.flatMap((x) => queryTerms(x))], 30).filter((x) => x.kind === 'doc' || x.kind === 'adr').entries()) {
    if (i > 6) break;
    const d = code.entity(h.entity_id);
    if (d) add(d, 'text match', h.kind === 'adr' ? 2 : 1);
  }
  return [...out.values()].sort((x, y) => y.score - x.score || Number(!!y.entity.data?.adr) - Number(!!x.entity.data?.adr)).slice(0, 6);
}

const numbered = (text, start) => text.split('\n').map((l, i) => `${String(start + i).padStart(4)}  ${l}`).join('\n');

/** Builds the evidence package within the token budget. Nothing is dropped silently. */
function pack(code, { a, question, lens, order, edges, coverage, docs, gaps, budgetTokens, priorAnswers, seeds, located, element }) {
  const items = [];
  const omitted = [];
  let used = 300; // headers, coverage and instructions
  const refOf = new Map();
  for (const n of order) {
    const e = n.entity;
    let start = e.start_line || 1;
    let end = e.end_line || start;
    let text;
    if (n.chunkId) { const c = code.chunk(n.chunkId); if (c) { text = c.text; start = c.start_line; end = c.end_line; } }
    if (text == null) {
      const chunks = code.chunksForEntity(e.id).filter((c) => c.kind !== 'description');
      text = chunks.length ? (chunks.length === 1 ? chunks[0].text : chunks.map((c) => c.text).join('\n').split('\n').slice(0, end - start + 1).join('\n')) : e.signature || '';
      if (chunks.length && e.kind !== 'class' && e.kind !== 'interface') end = Math.min(end, start + text.split('\n').length - 1);
    }
    if (['file', 'test', 'directory', 'repository'].includes(e.kind) && !n.chunkId) continue;
    const ref = `E${items.length + 1}`;
    const body = e.kind === 'class' || e.kind === 'interface' ? text : numbered(text, start);
    const tokens = estimateTokens(body) + 30;
    const outline = `${e.signature || e.qname}`;
    let shown = 'full';
    if (used + tokens > budgetTokens) {
      if (used + estimateTokens(outline) + 30 <= budgetTokens) { shown = 'outline'; used += estimateTokens(outline) + 30; }
      else { omitted.push({ id: e.id, file: e.file, line: start, name: e.qname, reason: 'token budget' }); continue; }
    } else used += tokens;
    const rationale = code.edgesTo(e.id, ['DOCUMENTS']).filter((x) => x.provenance?.startsWith('graphify') && x.data?.rationale).map((x) => ({ text: x.data.rationale, provenance: x.provenance }));
    refOf.set(n.chunkId || e.id, ref);
    if (!refOf.has(e.id)) refOf.set(e.id, ref);
    items.push({ ref, id: e.id, chunkId: n.chunkId || null, kind: e.kind, name: e.name, qname: e.qname, file: e.file, start, end, code: shown === 'full' ? body : outline, contentHash: e.content_hash, origin: n.origin, label: n.label, shown, roles: e.roles, why: n.why || null, rationale, history: code.history(e.file, 3) });
  }
  const flow = edges.filter((e) => e.type !== 'CONTAINS').map((e) => ({
    from: refOf.get(e.src) || null, fromName: code.entity(e.src)?.qname || e.src,
    to: e.dst ? refOf.get(e.dst) || null : null, toName: e.dst ? (VIRTUAL.test(e.dst) ? e.dst : code.entity(e.dst)?.qname || e.dst) : e.target_name,
    type: e.type, status: e.status, provenance: e.provenance, provenances: e.provenances, label: labelOf(e.provenance, e.status), at: e.line ? `${e.origin_file}:${e.line}` : null, candidates: e.candidates || null, srcId: e.src, dstId: e.dst,
  }));
  const docItems = [];
  for (const d of docs) {
    const chunk = code.chunksForEntity(d.entity.id)[0];
    if (!chunk) continue;
    const t = estimateTokens(chunk.text) + 30;
    if (used + t > budgetTokens * 1.15) { omitted.push({ id: d.entity.id, file: d.entity.file, line: d.entity.start_line, name: d.entity.name, reason: 'token budget (doc)' }); continue; }
    used += t;
    docItems.push({ ref: `D${docItems.length + 1}`, id: d.entity.id, file: d.entity.file, start: chunk.start_line, end: chunk.end_line, heading: d.entity.name, adr: !!d.entity.data?.adr, text: chunk.text, why: d.why, contentHash: d.entity.content_hash });
  }
  const prior = [];
  for (const p of priorAnswers) {
    const t = estimateTokens(p.text) + 40;
    if (used + t > budgetTokens * 1.2) break;
    used += t;
    prior.push(p);
  }
  if (omitted.length) gaps.push({ type: 'budget', text: `${omitted.length} related item(s) were left out to fit the model's context budget: ${omitted.slice(0, 5).map((o) => `${o.name} (${o.file}:${o.line})`).join(', ')}${omitted.length > 5 ? ', …' : ''}` });
  return {
    generation: code.currentGeneration(),
    repoId: code.meta('repo_id'),
    question,
    lens: lens || null,
    intent: a.intent,
    analysis: { terms: a.terms.slice(0, 20), identifiers: a.identifiers, routes: a.routes, concepts: a.concepts },
    located: located ? { matches: located.matches.slice(0, 6), byId: located.byId } : null,
    element: element || null,
    items,
    flow,
    docs: docItems,
    coverage,
    gaps,
    omitted,
    priorAnswers: prior,
    seeds: seeds.map((s) => ({ id: s.entity.id, score: Number(s.score.toFixed(4)), channels: s.channels })),
    tokens: { budget: budgetTokens, used },
    found: items.length > 0,
  };
}
