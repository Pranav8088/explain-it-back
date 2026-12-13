// Turns "what is on screen + what the user asked" into the slice of the codebase that answers it:
// screen element -> code that renders it -> event handler -> API call -> server route -> services -> data.
import { formatSignals, scanSignals } from './signals.js';
import { escapeAttr, escapeTags } from './escape.js';
import { isConfirmed } from './indexer/build.js';

const STOP = new Set('a an the is are was were be to of in on for and or not it this that these those what how why when where which who does do did can could should would will i you we my me our your with from by as at about into over explain tell show work works working there here its get set use used make made click clicks clicking clicked button buttons press pressed tap happens happen happening page screen element step steps end flow trace'.split(' '));

export function tokenize(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

const cache = new WeakMap();
const GENERATED_FILE = /\.gen\.|\.generated\.|(^|\/)(generated|gen|__generated__)\/|_pb2(_grpc)?\.py$|\.pb\.go$|\.g\.dart$|\.designer\.cs$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs|e2e|cypress|playwright|fixtures?|mocks?)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|exs?)$/i;

/** Lookup tables built once per index. */
function prepare(index) {
  if (cache.has(index)) return cache.get(index);
  const symById = new Map(index.symbols.map((s) => [s.id, s]));
  const symsByFile = new Map();
  const symsByName = new Map();
  for (const s of index.symbols) {
    (symsByFile.get(s.file) || symsByFile.set(s.file, []).get(s.file)).push(s);
    (symsByName.get(s.name) || symsByName.set(s.name, []).get(s.name)).push(s);
  }
  const fileByPath = new Map(index.files.map((f) => [f.path, f]));
  const callees = new Map();
  const callers = new Map();
  const edgeVia = new Map(); // "a>b" -> how the call link was established (see PROVENANCE in indexer/build.js)
  for (const [a, b, via] of index.calls) {
    (callees.get(a) || callees.set(a, []).get(a)).push(b);
    (callers.get(b) || callers.set(b, []).get(b)).push(a);
    edgeVia.set(`${a}>${b}`, via);
  }
  const callsBySymbol = new Map();
  for (const c of index.clientCalls) if (c.from) (callsBySymbol.get(c.from) || callsBySymbol.set(c.from, []).get(c.from)).push(c);

  // BM25 over symbols, docs and routes.
  const docs = [];
  for (const s of index.symbols) docs.push({ ref: { type: 'symbol', id: s.id }, file: s.file, kind: s.kind, tokens: [...tokenize(s.name), ...tokenize(s.name), ...tokenize(s.name), ...tokenize(s.parent), ...tokenize(s.file), ...tokenize(s.doc), ...tokenize(s.signature), ...tokenize(s.body || '').slice(0, 300)] });
  index.docs.forEach((d, i) => docs.push({ ref: { type: 'doc', i }, file: d.file, tokens: [...tokenize(d.heading), ...tokenize(d.heading), ...tokenize(d.file), ...tokenize(d.text)] }));
  index.routes.forEach((r, i) => docs.push({ ref: { type: 'route', i }, file: r.file, tokens: [...tokenize(r.method), ...tokenize(r.path), ...tokenize(r.path)] }));
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
  const avgLen = docs.reduce((n, d) => n + d.tokens.length, 0) / (docs.length || 1);
  const prepared = { symById, symsByFile, symsByName, fileByPath, callees, callers, edgeVia, callsBySymbol, docs, df, avgLen };
  cache.set(index, prepared);
  return prepared;
}

/** @param {(doc:object)=>boolean} [o.docFilter]  only these docs may match (applied before ranking, not after) */
export function search(index, query, { limit = 12, types, docFilter } = {}) {
  const P = prepare(index);
  const q = [...new Set(tokenize(query))];
  if (!q.length) return [];
  const N = P.docs.length;
  const aboutTests = q.some((t) => /^(test|tests|spec|specs|testing|fixture|fixtures|mock|mocks)$/.test(t));
  const scored = [];
  for (const d of P.docs) {
    if (types && !types.includes(d.ref.type)) continue;
    if (docFilter && d.ref.type === 'doc' && !docFilter(index.docs[d.ref.i])) continue;
    let score = 0;
    let matched = 0;
    const tf = new Map();
    for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      matched++;
      const idf = Math.log(1 + (N - P.df.get(t) + 0.5) / (P.df.get(t) + 0.5));
      score += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.tokens.length / P.avgLen)));
    }
    if (!score) continue;
    score *= Math.sqrt(matched / q.length); // prefer code that matches more of the question
    if (!aboutTests && TEST_FILE.test(d.file)) score *= 0.35; // explain the product, not its tests
    if (GENERATED_FILE.test(d.file)) score *= 0.5; // generated clients/stubs: the real logic is elsewhere
    if (d.kind === 'type') score *= 0.6; // declarations explain less than behaviour
    scored.push({ ...d.ref, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Resolves a handler name used in `file` to its definition. */
function lookupSymbol(P, name, file) {
  const c = P.symsByName.get(name);
  if (!c) return null;
  return c.find((s) => s.file === file) || c.find((s) => P.fileByPath.get(file)?.imports.includes(s.file)) || (c.length <= 2 ? c[0] : null);
}

const enclosing = (P, file, line) => (P.symsByFile.get(file) || []).filter((s) => s.line <= line && s.end >= line && s.kind !== 'class').sort((a, b) => a.end - a.line - (b.end - b.line))[0] || null;

/**
 * Finds where an on-screen element lives in the code.
 * @param element {tag,text,id,testId,ariaLabel,name,placeholder,href}
 * @returns {{matches:{file,line,text,how}[], handlers:object[], components:object[]}}
 */
export function locateElement(index, element = {}) {
  const P = prepare(index);
  const wanted = [];
  const add = (v, how, weight) => { const t = String(v || '').trim().replace(/\s+/g, ' ').toLowerCase(); if (t.length >= 2 && t.length <= 80) wanted.push({ t, how, weight }); };
  add(element.testId, 'test id', 4);
  add(element.id, 'id', 4);
  add(element.ariaLabel, 'aria-label', 3);
  add(element.name, 'name', 3);
  add(element.placeholder, 'placeholder', 2);
  add(element.text, 'visible text', 2);
  if (element.href && !/^https?:/.test(element.href)) add(element.href.split(/[?#]/)[0].split('/').pop(), 'link target', 1);

  const matches = [];
  for (const f of index.files) {
    for (const s of f.ui?.strings || []) {
      const hit = wanted.find((w) => w.t === s.text.toLowerCase());
      if (hit) matches.push({ file: f.path, line: s.line, text: s.text, how: hit.how, weight: hit.weight });
    }
  }
  // Identical labels ("Save") are common: prefer files that also contain the element's surroundings.
  const near = [
    ...(element.near || []),
    element.form?.ariaLabel,
    element.form?.name,
    element.form?.id,
  ].map((s) => String(s || '').trim().toLowerCase()).filter((s) => s.length >= 2);
  if (near.length) {
    const nearScore = new Map();
    for (const m of matches) {
      if (nearScore.has(m.file)) continue;
      const texts = (P.fileByPath.get(m.file).ui?.strings || []).map((s) => s.text.toLowerCase());
      nearScore.set(m.file, near.filter((n) => texts.includes(n)).length);
    }
    for (const m of matches) m.weight += 3 * nearScore.get(m.file);
  }
  matches.sort((a, b) => b.weight - a.weight);
  // Follow only the best-matching place(s), so five "Save" buttons don't flood the answer.
  const best = matches[0]?.weight ?? 0;
  // An exact id / test id names this very element (e.g. `getElementById('sub')` in app.js), so it always counts.
  const strong = matches.filter((m) => m.weight >= best - 1 || m.how === 'id' || m.how === 'test id');
  const strongFiles = new Set(strong.map((m) => m.file));

  const handlers = new Map();
  const components = new Map();
  for (const m of matches.filter((x) => strongFiles.has(x.file)).slice(0, 20)) {
    const f = P.fileByPath.get(m.file);
    // The handler wired to this element: same line, or the closest one just after (multi-line tags).
    const near = (f.ui?.handlers || []).filter((h) => h.line >= m.line && h.line <= m.line + 3).sort((a, b) => a.line - b.line);
    const nearest = near.filter((h) => h.line === near[0]?.line);
    for (const h of nearest) {
      const sym = lookupSymbol(P, h.handler, m.file);
      if (sym) handlers.set(sym.id, sym);
    }
    const enc = enclosing(P, m.file, m.line);
    if (enc) components.set(enc.id, enc);
  }
  const rejectedFiles = [...new Set(matches.map((m) => m.file))].filter((f) => !strongFiles.has(f));
  return { matches: matches.slice(0, 12), handlers: [...handlers.values()], components: [...components.values()], rejectedFiles };
}

/** Plain words for an unconfirmed link, as shown to the model. */
export const unconfirmedLabel = (via) => (via === 'unique-name' ? 'name match only' : via === 'graphify-inferred' ? 'inferred by graphify' : 'guess');

/** How a frontend call reaches the server, in words, including how sure the index is. */
function describeRoute(index, c) {
  const r = c.route != null ? index.routes[c.route] : null;
  if (!r) return { text: 'no server route in this repo matches it (an external API, or a route this indexer cannot read) [unresolved]', r: null, sure: false };
  const how = c.match === 'suffix' ? 'only the end of the path matches (a router mounted under a prefix?)'
    : c.methodMatch === false ? 'the path matches but the HTTP method differs'
      : c.methodMatch === 'unknown' ? 'the path matches; the call\'s HTTP method could not be read' : 'path and method match';
  const sure = c.match !== 'suffix' && c.methodMatch !== false; // undefined (an older index) counts as before
  const handler = !r.handler ? '; its handler was not found' : isConfirmed(r.handlerVia) ? '' : `; its handler is a ${unconfirmedLabel(r.handlerVia)}`;
  return { text: `${sure ? 'handled by' : 'possibly handled by'} ${r.method} ${r.path} (${r.file}:${r.line}) [${how}${handler}]`, r, sure: sure && (!r.handler || isConfirmed(r.handlerVia)) };
}

/**
 * Follows the code from seed symbols: calls, and client API calls across to the server route handler.
 * Confirmed links and name-only matches are followed (the latter are labelled); outright guesses are not followed,
 * only reported in `unconfirmed`, so a guess can never pull unrelated code into an explanation as if it were the flow.
 * @returns {{symbols:object[], hops:object[], reachedBy: Map<string,string>, unconfirmed:{from:string,to:string,via:string}[]}}
 */
export function traceFlow(index, seedIds, { maxDepth = 4, maxSymbols = 14 } = {}) {
  const P = prepare(index);
  const order = [];
  const hops = [];
  const seen = new Set();
  const reachedBy = new Map(); // symbol id -> via of an unconfirmed link it was reached through
  const unconfirmed = [];
  let frontier = seedIds.filter((id) => P.symById.has(id)).map((id) => [id, null]);
  for (let depth = 0; depth <= maxDepth && frontier.length && order.length < maxSymbols; depth++) {
    const next = [];
    for (const [id, via] of frontier) {
      if (seen.has(id) || order.length >= maxSymbols) continue;
      seen.add(id);
      order.push(P.symById.get(id));
      if (via) reachedBy.set(id, via);
      for (const c of P.callsBySymbol.get(id) || []) {
        const d = describeRoute(index, c);
        hops.push({ from: id, call: `${c.method || 'HTTP'} ${c.path}`, at: `${c.file}:${c.line}`, route: d.text, sure: d.sure });
        if (d.r?.handler) next.push([d.r.handler, d.sure ? null : 'guess']);
      }
      for (const to of P.callees.get(id) || []) {
        const v = P.edgeVia.get(`${id}>${to}`);
        if (isConfirmed(v)) next.push([to, null]);
        else if (v === 'unique-name') next.push([to, v]);
        else unconfirmed.push({ from: id, to, via: v });
      }
    }
    frontier = next;
  }
  return { symbols: order, hops, reachedBy, unconfirmed };
}

const numbered = (body, start) => body.split('\n').map((l, i) => `${String(start + i).padStart(4)}  ${l}`).join('\n');
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\n…[truncated]' : s);

const CHANGELOG = /(^|\/)(changelog|changes|history|release[-_ ]?notes|news)[^/]*$/i;

/**
 * Docs worth showing. With `mention` (names of the code being explained), a doc must name that code,
 * or be a decision record about it; otherwise the best keyword matches are used.
 * A relevant decision record comes whole (context, decision, consequences).
 */
function relevantDocs(index, query, { adrFirst = true, limit = 4, mention = [], only } = {}) {
  const hits = search(index, query, { types: ['doc'], limit: limit * 5, docFilter: only })
    .map((h) => ({ ...h, doc: index.docs[h.i] }))
    // Changelogs mention everything; they are weak evidence for "why".
    .map((h) => ({ ...h, score: h.score * (CHANGELOG.test(h.doc.file) ? 0.3 : 1) * (h.doc.adr ? 1.5 : 1) }))
    .sort((a, b) => b.score - a.score);
  const top = hits[0]?.score || 0;
  const names = mention.filter((n) => n && n.length >= 4);
  const mentions = (d) => names.some((n) => d.text.includes(n));
  let kept = names.length
    ? hits.filter((h) => mentions(h.doc) || (h.doc.adr && h.score >= top * 0.3))
    : hits.filter((h) => h.score >= top * 0.45);
  kept = kept.map((h) => h.doc);
  for (const file of new Set(kept.filter((d) => d.adr).map((d) => d.file))) {
    for (const d of index.docs) if (d.file === file && !kept.includes(d) && (!only || only(d))) kept.push(d);
  }
  if (adrFirst) kept.sort((a, b) => Number(b.adr) - Number(a.adr) || (a.file === b.file ? a.line - b.line : 0));
  return kept.slice(0, limit);
}

/**
 * Builds the code context for a developer question.
 * @returns {{context:string, sources:{file:string,line:number,name?:string}[], found:boolean}}
 */
export function retrieveForDev(index, { question = '', element, pageUrl, budget = 28000, signals = false } = {}) {
  const P = prepare(index);
  const parts = [];
  const sources = [];
  const seeds = [];
  let rejected = new Set();

  if (element) {
    const loc = locateElement(index, element);
    const summary = [
      element.tag ? `<${element.tag}>` : null,
      element.id ? `#${element.id}` : null,
      element.testId ? `[data-testid="${element.testId}"]` : null,
      element.role ? `role=${element.role}` : null,
      element.type ? `type=${element.type}` : null,
      element.classes?.length ? `classes="${element.classes.join(' ')}"` : null,
      element.path?.length ? `hierarchy="${element.path.join(' < ')}"` : null,
      element.events?.length ? `inline_events="${element.events.join('; ')}"` : null,
      element.near?.length ? `near="${element.near.join(' | ')}"` : null,
      element.detached ? '(detached/re-rendered since selection)' : null,
    ].filter(Boolean).join(' ');
    if (summary) parts.push(`<selected_element>${escapeTags(summary)}</selected_element>`);
    if (loc.matches.length) {
      parts.push('<screen_element_found_in_code>\n' + escapeTags(loc.matches.map((m) => `${m.file}:${m.line}  ${m.how} "${m.text}"`).join('\n')) + '\n</screen_element_found_in_code>');
      loc.matches.slice(0, 4).forEach((m) => sources.push({ file: m.file, line: m.line, name: `"${m.text}"` }));
    }
    seeds.push(...loc.handlers.map((s) => s.id), ...loc.components.map((s) => s.id));
    rejected = new Set(loc.rejectedFiles);
  }
  if (pageUrl) {
    let path = '/';
    try { path = new URL(pageUrl, 'http://x').pathname; } catch {}
    for (const r of index.routes) if (r.method === 'PAGE' && r.handler && pagePathMatches(r.path, path)) seeds.push(r.handler);
  }
  // Keyword search adds candidates; with a picked element they only fill leftover room.
  const q = [question, element?.text, element?.id, element?.testId, element?.ariaLabel].filter(Boolean).join(' ');
  const hits = search(index, q, { types: ['symbol', 'route'], limit: 8 });
  const top = hits[0]?.score || 0;
  const searchSeeds = hits
    .filter((h) => !rejected.has(h.type === 'symbol' ? P.symById.get(h.id)?.file : index.routes[h.i]?.file)) // the other "Save" buttons
    .filter((h) => !seeds.length || h.score >= top * 0.6)
    .map((h) => (h.type === 'symbol' ? h.id : index.routes[h.i].handler))
    .filter(Boolean);

  const primary = traceFlow(index, [...new Set(seeds)]);
  const secondary = traceFlow(index, searchSeeds.filter((id) => !primary.symbols.some((s) => s.id === id)), { maxSymbols: seeds.length ? 3 : 14, maxDepth: seeds.length ? 1 : 4 });
  const flow = { symbols: [...primary.symbols], hops: [...primary.hops], reachedBy: new Map([...secondary.reachedBy, ...primary.reachedBy]), unconfirmed: [...primary.unconfirmed, ...secondary.unconfirmed] };
  for (const s of secondary.symbols) if (!flow.symbols.some((x) => x.id === s.id)) flow.symbols.push(s);
  for (const h of secondary.hops) if (!flow.hops.some((x) => x.from === h.from && x.call === h.call)) flow.hops.push(h);
  if (flow.hops.length) parts.push('<frontend_to_backend_calls>\n' + escapeTags(flow.hops.map((h) => `${P.symById.get(h.from)?.name} calls ${h.call} at ${h.at} -> ${h.route}`).join('\n')) + '\n</frontend_to_backend_calls>');

  let used = parts.join('').length;
  const files = new Set();
  const shown = []; // line ranges actually placed in the context: what citations are checked against
  for (const m of element ? locateElement(index, element).matches.slice(0, 12) : []) shown.push({ file: m.file, start: m.line, end: m.line, kind: 'element' });
  for (const s of flow.symbols) {
    // Split call links by how sure the index is: `calls` were resolved from the source; the rest were not.
    const links = (P.callees.get(s.id) || []).map((id) => ({ name: P.symById.get(id)?.name, via: P.edgeVia.get(`${s.id}>${id}`) })).filter((x) => x.name);
    const calls = links.filter((x) => isConfirmed(x.via)).map((x) => x.name);
    const weak = links.filter((x) => !isConfirmed(x.via)).map((x) => `${x.name} (${unconfirmedLabel(x.via)})`);
    const reached = flow.reachedBy.get(s.id);
    const head = `<code file="${escapeAttr(s.file)}" lines="${s.line}-${s.end}" symbol="${escapeAttr(`${s.parent ? s.parent + '.' : ''}${s.name}`)}" kind="${escapeAttr(s.kind)}"`
      + `${calls.length ? ` calls="${escapeAttr(calls.join(', '))}"` : ''}${weak.length ? ` unconfirmed_calls="${escapeAttr(weak.join(', '))}"` : ''}`
      + `${reached ? ` link="unconfirmed: reached through a ${escapeAttr(unconfirmedLabel(reached))}, may be unrelated"` : ''}>`;
    // A class is shown as an outline: its methods appear as their own blocks when they matter.
    const members = s.kind === 'class' ? (P.symsByFile.get(s.file) || []).filter((m) => m.parent === s.name && m.line > s.line && m.end <= s.end) : [];
    const body = members.length
      ? `${s.signature}\n  members: ${members.map((m) => `${m.name} (line ${m.line})`).join(', ')}`
      : s.body ? numbered(clip(s.body, 6000), s.line) : `${s.signature}\n(source not included in the index)`;
    // Rationale comments graphify tied to this symbol: recorded "why", straight from the source.
    const why = (s.rationale || []).map((r) => `<recorded_rationale at="${escapeAttr(`${r.file}:${r.line}`)}" confidence="${escapeAttr(r.confidence)}">${escapeTags(r.text)}</recorded_rationale>`).join('\n');
    const block = `${head}\n${why ? why + '\n' : ''}${escapeTags(body)}\n</code>`;
    if (used + block.length > budget) break;
    used += block.length;
    parts.push(block);
    sources.push({ file: s.file, line: s.line, name: s.name });
    shown.push({ file: s.file, start: s.line, end: s.end, kind: 'code' });
    files.add(s.file);
  }
  // Guesses are never followed: say they exist, so the model can mention them as open questions, not as the flow.
  const guesses = flow.unconfirmed.filter((u) => P.symById.has(u.to) && files.has(P.symById.get(u.from)?.file)).slice(0, 15);
  if (guesses.length) {
    parts.push('<unresolved_calls note="calls the index could not resolve reliably; not followed, not shown, not facts">\n'
      + escapeTags(guesses.map((u) => { const a = P.symById.get(u.from); const b = P.symById.get(u.to); return `${a.name} (${a.file}:${a.line}) may call ${b.name} (${b.file}:${b.line}) [${unconfirmedLabel(u.via)}]`; }).join('\n'))
      + '\n</unresolved_calls>');
  }

  const commits = [...files].flatMap((f) => (P.fileByPath.get(f)?.commits || []).slice(0, 4).map((c) => `${f}: ${c.date} ${c.hash} ${c.subject}`));
  if (commits.length) parts.push('<git_history>\n' + escapeTags(commits.join('\n')) + '\n</git_history>');

  // Bug hunting: deterministic pattern hits in the code shown, as leads for the model to confirm or dismiss.
  if (signals) {
    const shown = flow.symbols.filter((s) => s.body && files.has(s.file) && s.kind !== 'class');
    const sig = formatSignals(scanSignals(shown.map((s) => ({ file: s.file, line: s.line, code: s.body }))));
    if (sig) parts.push(sig);
  }

  // Other graphify relations around this code (implements, references, similar to...), confidence kept.
  if (index.graph?.relations?.length) {
    const ids = new Set(flow.symbols.map((s) => s.id));
    const label = (x) => P.symById.get(x)?.name || x;
    const rel = index.graph.relations.filter((r) => ids.has(r.from) || ids.has(r.to)).slice(0, 25);
    if (rel.length) parts.push('<graph_relations source="graphify">\n' + escapeTags(rel.map((r) => `${label(r.from)} ${r.relation} ${label(r.to)} [${r.confidence}${r.score != null ? ` ${r.score}` : ''}]`).join('\n')) + '\n</graph_relations>');
  }

  const docQuery = [q, ...flow.symbols.slice(0, 6).map((s) => s.name)].join(' ');
  const docs = relevantDocs(index, docQuery, { mention: flow.symbols.slice(0, 8).map((s) => s.name) });
  for (const d of docs) {
    const block = `<doc file="${escapeAttr(d.file)}" line="${d.line}"${d.adr ? ' type="architecture-decision"' : ''}>\n${escapeTags(d.text)}\n</doc>`;
    if (used + block.length > budget + 6000) break;
    used += block.length;
    parts.push(block);
    sources.push({ file: d.file, line: d.line, name: d.heading });
    shown.push({ file: d.file, start: d.line, end: d.line + d.text.split('\n').length - 1, kind: 'doc' });
  }
  return { context: parts.join('\n\n'), sources: dedupe(sources), found: flow.symbols.length > 0, shown };
}

/** Code examples in help docs are developer material: user mode never shows code. */
export function stripForUsers(text) {
  return String(text)
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, '(code example omitted)')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

/**
 * Context for end users: only docs the repo lists as help (index.docs[].help, see DEFAULT_HELP_DOCS),
 * with code examples removed. Never code, decision records, runbooks or other internal docs.
 * An index built before the allowlist existed has no `help` flags, so it yields nothing (fail closed).
 */
export function retrieveForUser(index, { question = '', element } = {}) {
  const q = [question, element?.text, element?.ariaLabel].filter(Boolean).join(' ');
  const docs = relevantDocs(index, q, { adrFirst: false, limit: 4, only: (d) => d.help === true });
  return { context: docs.map((d) => `<help_doc title="${escapeAttr(d.heading)}">\n${escapeTags(stripForUsers(d.text))}\n</help_doc>`).join('\n\n'), sources: [] };
}

/** A map of the whole system for architecture / design questions. */
export function overviewContext(index, { budget = 30000 } = {}) {
  const P = prepare(index);
  const parts = [];
  parts.push(`<repo name="${escapeAttr(index.name)}" files="${index.stats.files}" symbols="${index.stats.symbols}" languages="${escapeAttr(Object.entries(index.stats.languages).map(([k, v]) => `${k}:${v}`).join(', '))}" />`);
  if (index.summary) parts.push(`<readme>\n${escapeTags(index.summary)}\n</readme>`);
  const dirs = {};
  for (const f of index.files) {
    const d = f.path.includes('/') ? f.path.split('/').slice(0, 2).join('/').replace(/\/[^/]*\.[^/]*$/, '') : '.';
    dirs[d] = dirs[d] || { files: 0, langs: new Set() };
    dirs[d].files++;
    dirs[d].langs.add(f.lang);
  }
  parts.push('<folders>\n' + escapeTags(Object.entries(dirs).sort((a, b) => b[1].files - a[1].files).slice(0, 40).map(([d, v]) => `${d}/  ${v.files} files (${[...v.langs].join(', ')})`).join('\n')) + '\n</folders>');
  if (index.routes.length) parts.push('<routes>\n' + escapeTags(index.routes.slice(0, 80).map((r) => `${r.method} ${r.path}  ${r.file}:${r.line}${r.handler ? ' -> ' + P.symById.get(r.handler)?.name : ''}`).join('\n')) + '\n</routes>');
  const degree = index.symbols.map((s) => ({ s, d: (P.callees.get(s.id)?.length || 0) + 2 * (P.callers.get(s.id)?.length || 0) })).filter((x) => x.d > 0).sort((a, b) => b.d - a.d).slice(0, 30);
  if (degree.length) parts.push('<most_connected_code>\n' + escapeTags(degree.map(({ s, d }) => `${s.file}:${s.line} ${s.kind} ${s.name} (links: ${d})${s.doc ? ' — ' + s.doc.slice(0, 140) : ''}`).join('\n')) + '\n</most_connected_code>');
  const edges = new Map();
  for (const f of index.files) for (const i of f.imports) {
    const a = f.path.split('/').slice(0, -1).join('/') || '.';
    const b = i.split('/').slice(0, -1).join('/') || '.';
    if (a !== b) edges.set(`${a} -> ${b}`, (edges.get(`${a} -> ${b}`) || 0) + 1);
  }
  if (edges.size) parts.push('<folder_dependencies>\n' + escapeTags([...edges].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, n]) => `${k} (${n})`).join('\n')) + '\n</folder_dependencies>');
  if (index.graph?.communities?.length) {
    parts.push('<modules source="graphify communities: clusters of tightly connected code">\n' + escapeTags(index.graph.communities.slice(0, 20).map((c) => `module ${c.label || c.id}: ${c.files.slice(0, 6).join(', ')}${c.members.length ? ` | key code: ${c.members.slice(0, 8).join(', ')}` : ''}`).join('\n')) + '\n</modules>');
  }
  const adrs = index.docs.filter((d) => d.adr);
  let used = parts.join('').length;
  for (const d of adrs.length ? adrs : index.docs.slice(0, 8)) {
    const block = `<doc file="${escapeAttr(d.file)}"${d.adr ? ' type="architecture-decision"' : ''}>\n${escapeTags(d.text)}\n</doc>`;
    if (used + block.length > budget) break;
    used += block.length;
    parts.push(block);
  }
  return { context: parts.join('\n\n'), sources: adrs.map((d) => ({ file: d.file, line: d.line, name: d.heading })) };
}

function pagePathMatches(routePath, path) {
  const esc = routePath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+').replace(/\*/g, '.*');
  return new RegExp(`^${esc}/?$`).test(path) || (routePath === '/' && /^\/(index\.html?)?$/.test(path));
}

function dedupe(sources) {
  const seen = new Set();
  return sources.filter((s) => { const k = `${s.file}:${s.line}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 20);
}
