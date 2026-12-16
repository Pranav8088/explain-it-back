// Runtime evidence for an answer: which recorded execution is relevant, which steps of it the model may cite ([R1]...),
// and, for every function the STATIC analysis says is involved, one of four honest states:
//   observed          a span for it exists in the chosen trace
//   not_run           its file is instrumented, it is in the instrumented list, and it did NOT run in this trace
//   not_instrumented  its file was reported, but this function was skipped (generator, constructor, ...) or the file was left alone
//   unknown           no instrumentation report for its file at all: nothing can be said
// "Did not run" is only ever claimed where absence is evidence (the function was instrumented). Vector similarity is
// not used here: what ran is a fact from the recorder, not a guess from text.
import { escapeTags } from '../escape.js';
import { classifyQuery } from './classify.js';
import { classifyFunction } from '../trace/states.js';
import { buildFlow, flowForModel } from '../investigate/flow.js';
import { analyzeSpansJs, diffSpansJs } from '../engine/runtime.js';
import { scrub } from '../trace/redact.js';
import { droppedNote, fitEvidence } from './budget.js';

const MAX_REFS = 40;
export const DEFAULT_RUNTIME_BUDGET_TOKENS = 6000;
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
const END = (s) => s.t0 + s.durMs;
const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : n >= 10 ? `${Math.round(n)} ms` : `${n.toFixed(1)} ms`);

export const RUNTIME_RULES = [
  '<runtime_rules>',
  'Runtime facts come only from <runtime_evidence>. State that something ran, returned, failed or took some time ONLY if a [R#] item shows it, and cite that item in the same sentence.',
  'A step that is not in <runtime_evidence> was not observed. Say "not observed". Only <flow_vs_observed> may say a function did not run, and only where it says INSTRUMENTED BUT NOT EXECUTED.',
  'If <flow_vs_observed> says NOT INSTRUMENTED or UNKNOWN for a function, say that you cannot tell whether it ran.',
  'Never invent execution, timing, arguments or return values. Static code explains what can happen. The recording shows what did happen.',
  '<request> blocks and <investigation_flow> are the recorded interaction. Request and response data in them is already redacted: [REDACTED] means hidden on purpose, so never guess or reconstruct it. A step marked STATIC comes from the code index and is NOT proof it ran; say "the code says". A role such as middleware or service that is "guessed from name" is a label, not a fact.',
  '<runtime_analysis> is computed from the recording: hot methods, the critical path, anomalies and the change since the previous run. Cite its [R#] items. A "diff" line is a comparison of two recordings, not a cause; call a cause inferred.',
  '</runtime_rules>',
].join('\n');

function flatten(trace) {
  const rows = [];
  const walk = (n, depth) => { rows.push({ s: n, depth }); for (const c of n.children || []) walk(c, depth + 1); };
  for (const r of trace.roots || []) walk(r, 0);
  return rows;
}

function staticNames(items) {
  const out = [];
  for (const i of items || []) {
    if (!i?.name || !i.file) continue;
    if (!['function', 'method', 'component', 'route', 'class'].includes(String(i.kind))) continue;
    out.push({ name: String(i.name).split('.').pop(), qname: i.qname, file: i.file, line: i.start });
  }
  return out;
}

function scoreTrace(t, trace, tokens, names, cls) {
  let score = 0;
  const hay = new Set(words(`${t.name} ${(t.requests || []).join(' ')}`));
  for (const tok of tokens) if (hay.has(tok)) score += 2;
  if (trace) {
    const fns = new Set(trace.spansFlat.map((s) => s.fn).filter(Boolean));
    const files = new Set(trace.spansFlat.map((s) => s.file).filter(Boolean));
    for (const n of names) { if (fns.has(n.name)) score += 3; if ([...files].some((f) => f === n.file || f.endsWith(`/${n.file}`) || n.file.endsWith(`/${f}`))) score += 1; }
    for (const tok of tokens) for (const s of trace.spansFlat) if (s.name && s.name.toLowerCase().includes(tok)) { score += 1; break; }
  }
  if (cls.failure && t.errors) score += 4;
  if (cls.slow) score += Math.min(3, Math.floor(t.durMs / 200));
  return score;
}

const safe = (t) => escapeTags(scrub(String(t ?? '')));

/** A compact, redacted summary of the analysis of one trace (and its change since `prev`), citing [R#] where a span is citable. */
function analysisBlock({ spans, refOf, prev }) {
  const a = analyzeSpansJs(spans);
  const first = new Map();
  for (const s of spans) { const k = s.file ? `${s.file}#${s.fn || s.name}` : s.name; if (!first.has(k)) first.set(k, s.spanId); }
  const cite = (id) => (refOf.get(id) ? ` [${refOf.get(id)}]` : '');
  const out = ['<runtime_analysis>', `${a.stats.spans} steps, ${a.stats.errors} failed, ${ms(a.stats.rootMs)} end to end`];
  for (const k of a.hot.slice(0, 3)) { const m = a.methods.find((x) => x.key === k); out.push(safe(`hot: ${m.name} ${m.file ? `${m.file}:${m.line}` : ''} self ${ms(m.selfMs)} over ${m.calls} call(s)${cite(first.get(k))}`)); }
  const path = a.criticalPath.map((id) => refOf.get(id)).filter(Boolean);
  if (path.length) out.push(`critical path: ${path.map((r) => `[${r}]`).join(' > ')}`);
  for (const x of a.anomalies.filter((y) => y.kind !== 'orphan').slice(0, 5)) out.push(safe(`anomaly (${x.kind}): ${x.key} - ${x.reason}${cite(x.spanId)}`));
  if (prev) {
    const d = diffSpansJs(prev.spansFlat, spans);
    out.push(`vs previous run of "${safe(prev.name).slice(0, 80)}":`);
    for (const x of d.slower.slice(0, 3)) out.push(safe(`slower: ${x.key} ${ms(x.baseMs)} -> ${ms(x.otherMs)}${cite(first.get(x.key))}`));
    for (const x of d.newErrors.slice(0, 3)) out.push(safe(`new error: ${x.key} ${typeof x.error === 'string' ? x.error : x.error?.name || 'Error'}${cite(first.get(x.key))}`));
    for (const x of d.statusChanges.slice(0, 3)) out.push(safe(`status: ${x.key} ${x.base} -> ${x.other}${cite(first.get(x.key))}`));
    if (d.added.length || d.missing.length) out.push(`${d.added.length} step(s) new, ${d.missing.length} no longer run`);
  }
  out.push('</runtime_analysis>');
  return out.length > 3 ? out.join('\n') : '';
}

/**
 * @param {object} o
 * @param {{list: Function, get: Function, coverage: Function}} o.store
 * @param {string} o.question
 * @param {object[]} [o.items]       the static evidence package's items (what the code says is involved)
 * @param {object} [o.element]
 * @param {string} [o.lens]
 * @param {string} [o.traceId]       pin a specific trace (the developer selected one in the workspace)
 * @returns {{used: false, reason: string, wants: boolean} | {used: true, context: string, rules: string, refs: object[], trace: object, states: object[], notes: string[]}}
 */
export function buildRuntimeEvidence({ store, question, items = [], element, lens, traceId, index, budgetTokens = DEFAULT_RUNTIME_BUDGET_TOKENS, pinSpanIds = [] }) {
  const cls = classifyQuery(question, { lens, element });
  if (!store) return { used: false, reason: 'no trace store', wants: cls.wantsRuntime };
  const list = store.list({ limit: 40 });
  if (!list.length) return { used: false, reason: 'no execution has been recorded', wants: cls.wantsRuntime };
  const names = staticNames(items);
  const tokens = [...new Set([...words(question), ...words(element?.id), ...words(element?.testId), ...words(element?.text), ...words(element?.ariaLabel), ...cls.identifiers.flatMap(words)])];
  let chosen = null;
  if (traceId) chosen = store.get(traceId);
  if (!chosen) {
    let best = null;
    for (const t of list.slice(0, 30)) {
      const full = store.get(t.traceId);
      if (!full) continue;
      const score = scoreTrace(t, full, tokens, names, cls);
      if (!best || score > best.score || (score === best.score && t.t0 > best.t.t0)) best = { t, full, score };
    }
    // A question that is about what happened, with nothing more specific, gets the latest trace (the failing one if it is about failure).
    if (best && (best.score > 0 || cls.wantsRuntime)) chosen = best.full;
    if (cls.wantsRuntime && cls.failure && !chosen?.errors) { const failing = list.find((t) => t.errors); if (failing) chosen = store.get(failing.traceId) || chosen; }
  }
  if (!chosen) return { used: false, reason: 'no recorded execution matches this question', wants: cls.wantsRuntime };

  // Which spans are citable: everything if it fits; otherwise errors (and their ancestors), requests, spans on the static path, the slowest.
  let rows = flatten(chosen);
  if (rows.length > MAX_REFS) {
    const byId = new Map(rows.map((r) => [r.s.spanId, r]));
    const keep = new Set();
    const addWithParents = (r) => { let cur = r; while (cur && !keep.has(cur.s.spanId)) { keep.add(cur.s.spanId); cur = byId.get(cur.s.parentId); } };
    for (const r of rows) if (r.s.outcome === 'error') addWithParents(r);
    for (const r of rows) if (r.s.kind === 'http.server' || r.s.kind === 'http.client' || r.s.kind === 'dom.event') keep.add(r.s.spanId);
    const nameSet = new Set(names.map((n) => n.name));
    for (const r of rows) if (r.s.fn && nameSet.has(r.s.fn)) addWithParents(r);
    for (const r of [...rows].sort((a, b) => b.s.durMs - a.s.durMs)) { if (keep.size >= MAX_REFS) break; keep.add(r.s.spanId); }
    rows = rows.filter((r) => keep.has(r.s.spanId)).slice(0, MAX_REFS);
  }
  const refOf = new Map(rows.map((r, i) => [r.s.spanId, `R${i + 1}`]));
  let refs = rows.map((r, i) => ({ ref: `R${i + 1}`, spanId: r.s.spanId, traceId: chosen.traceId, name: scrub(r.s.name), kind: r.s.kind, file: r.s.file || null, line: r.s.line || null, durMs: r.s.durMs, outcome: r.s.outcome, stale: !!r.s.stale, error: r.s.error || null }));

  const lines = rows.map((r, i) => {
    const s = r.s;
    const parts = [`[R${i + 1}]${'  '.repeat(Math.min(r.depth, 6))} ${s.name}`, `(${s.kind})`];
    if (s.file) parts.push(`${s.file}:${s.line}`);
    parts.push(ms(s.durMs));
    if (s.attrs?.['http.status'] !== undefined) parts.push(`HTTP ${s.attrs['http.status']}`);
    if (s.outcome === 'error') parts.push(`FAILED ${s.error?.name || 'Error'}: ${s.error?.message || ''}${s.error?.file ? ` (thrown at ${s.error.file}:${s.error.line})` : ''}`);
    const p = refOf.get(s.parentId);
    if (p) parts.push(`parent ${p}`); else if (s.parentId) parts.push('parent not recorded');
    if (s.parentKnown === false) parts.push('linked by timing only');
    if (s.stale) parts.push('STALE: the file changed since this was recorded');
    return escapeTags(scrub(parts.join(' · ')));
  });

  // The four-state comparison of the static path with what ran.
  const spans = chosen.spansFlat;
  const manifests = store.coverage();
  const states = [];
  const seen = new Set();
  for (const n of names) {
    const key = `${n.file}#${n.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const c = classifyFunction(n, spans, manifests);
    states.push({ ...n, state: c.state, ...(c.span ? { ref: refOf.get(c.span.spanId) || null } : {}), ...(c.why ? { why: c.why } : {}) });
  }
  const label = { observed: 'OBSERVED', not_run: 'INSTRUMENTED BUT NOT EXECUTED in this trace', not_instrumented: 'NOT INSTRUMENTED (cannot tell)', unknown: 'UNKNOWN (no instrumentation report)' };
  const stateLines = states.slice(0, 30).map((s) => escapeTags(`${s.qname || s.name} ${s.file}:${s.line} — ${label[s.state]}${s.ref ? ` [${s.ref}]` : ''}${s.why ? ` (${s.why})` : ''}`));

  // The recorded interaction as stages and requests (with their redacted data), each tied to a citable [R#] where one exists.
  let flowText = '';
  try {
    if (chosen.spansFlat.some((s) => s.kind === 'http.client')) flowText = flowForModel(buildFlow({ trace: chosen, index }), { refOf: (id) => refOf.get(id) || null, escape: escapeTags });
  } catch { /* the flow is extra evidence: never let it break an answer */ }

  let analysisText = '';
  try {
    const prev = list.find((t) => t.name === chosen.name && t.traceId !== chosen.traceId && t.t0 < chosen.t0);
    analysisText = analysisBlock({ spans, refOf, prev: prev && store.get(prev.traceId) });
  } catch { /* extra evidence: never let it break an answer */ }

  const recorded = new Date(chosen.t0).toISOString();
  // Fit to the context budget. Pinned: failing steps (with their parents), requests and events, anything the caller pinned.
  const nameSet = new Set(names.map((n) => n.name));
  const pinned = new Set(pinSpanIds);
  const sections = [
    {
      id: 'recorded steps', pinned: true,
      head: [`<runtime_evidence trace="${escapeTags(chosen.name).slice(0, 120)}" recorded="${recorded}" spans="${chosen.spans}" errors="${chosen.errors}">`, 'OBSERVED: each item below really ran. Cite it as [R#].'].join('\n'),
      lines: rows.map((r, i) => ({
        text: lines[i], ref: `R${i + 1}`,
        pin: r.s.outcome === 'error' || ['http.server', 'http.client', 'dom.event'].includes(r.s.kind) || pinned.has(r.s.spanId),
        rank: r.s.durMs + (r.s.fn && nameSet.has(r.s.fn) ? 1e6 : 0),
      })),
      tail: [rows.length < chosen.spansFlat.length ? `(${chosen.spansFlat.length - rows.length} more steps in this trace are not listed)` : '', '</runtime_evidence>'].filter(Boolean).join('\n'),
    },
    { id: 'flow', priority: 2, text: flowText },
    { id: 'analysis', priority: 1, text: analysisText },
    { id: 'executed-or-not comparison', pinned: true, text: stateLines.length ? ['<flow_vs_observed>', ...stateLines, '</flow_vs_observed>'].join('\n') : '' },
    { id: 'rules', pinned: true, text: RUNTIME_RULES },
  ];
  const fit = fitEvidence(sections, budgetTokens);
  const context = fit.text;
  if (fit.droppedRefs.length) refs = refs.filter((r) => !fit.droppedRefs.includes(r.ref));
  const dropNote = droppedNote(fit.dropped);

  const notes = [`Runtime evidence: trace "${chosen.name}" recorded ${recorded.slice(11, 19)} UTC (${chosen.spans} steps${chosen.errors ? `, ${chosen.errors} with errors` : ''}).`];
  const notRun = states.filter((s) => s.state === 'not_run');
  const cannot = states.filter((s) => s.state === 'not_instrumented' || s.state === 'unknown');
  if (notRun.length) notes.push(`Instrumented but not executed in this trace: ${notRun.slice(0, 6).map((s) => `\`${s.name}\``).join(', ')}.`);
  if (cannot.length) notes.push(`Cannot tell whether these ran (not instrumented): ${cannot.slice(0, 6).map((s) => `\`${s.name}\``).join(', ')}.`);
  if (chosen.staleSpans) notes.push(`${chosen.staleSpans} recorded step(s) refer to code that has changed since. Record again to be sure.`);
  notes.push('One recording shows one run. It does not prove other inputs behave the same.');
  if (dropNote) notes.push(dropNote);
  return { used: true, context, rules: RUNTIME_RULES, refs, dropped: fit.dropped, budget: { tokens: fit.used, limit: fit.budget }, trace: { traceId: chosen.traceId, name: chosen.name, t0: chosen.t0, spans: chosen.spans, errors: chosen.errors, staleSpans: chosen.staleSpans || 0 }, states, notes };
}

/** What a developer sees when there is nothing recorded for a question that asks about runtime. */
export const NO_RUNTIME_NOTE = 'No execution was recorded for this question, so this answer comes from the code only. It says what the code can do, not what happened. To see what happened: run the app with `mikiwame trace -- node server.js` and use Trace a click.';
export const NO_RUNTIME_CONTEXT = '<runtime_evidence status="none">No execution was recorded for this question. Do not make claims about what ran, returned, failed or how long anything took. If asked, answer "not observed" and say how to record it.</runtime_evidence>';

export { END };
