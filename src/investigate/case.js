// The case file: ONE verdict for a recorded run, backed by evidence. Assembled only from deterministic analysis of the
// recording (flow stages, runtime anomalies, the data journey's first divergence, the comparison with an earlier run).
// No AI call, no network, no clock, no randomness: the same recording gives the same case, and every string passes
// through the redaction filter, so a secret or an email in a recorded message never reaches the case.
// Ranking, strongest first: a failed step with a data divergence nearby > a data divergence > an error > slow > nothing.
import { analyzeSpansJs, diffSpansJs } from '../engine/runtime.js';
import { analyzeDataflowJs } from '../engine/dataflow.js';
import { scrub } from '../trace/redact.js';
import { buildFlow } from './flow.js';

const NEAR = 2; // a divergence within this many steps (in time order) of a failed step counts as "nearby"
const MAX_EVIDENCE = 8;
const SLOW_MS = 100; // a step must spend this long on its own to be called slow here (the analysis flags smaller shares too)
const clean = (s, n = 240) => scrub(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, n);
const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n * 10) / 10} ms`);
const fnOf = (key) => String(key || '').split(/[#:]/).pop();
const tick = (s) => `\`${s}\``;
const at = (file, line) => (file ? `${file}${line ? `:${line}` : ''}` : '');

/** A recorded shape in a few plain words. Never a value, and never the size of a sensitive value: only the kind. */
export function shapeWords(sh) {
  if (!sh || typeof sh !== 'object') return 'nothing';
  switch (sh.t) {
    case 'object': {
      if (typeof sh.class === 'string' && sh.class && sh.class !== 'Object') return `${/^[AEIOU]/i.test(sh.class) ? 'an' : 'a'} ${clean(sh.class, 60)} object`;
      const keys = Array.isArray(sh.keys) ? sh.keys.filter((k) => typeof k === 'string') : [];
      if (!keys.length) return 'an object';
      const total = Math.max(keys.length, Number.isInteger(sh.n) ? sh.n : 0);
      const more = total - 3;
      return `an object with ${keys.slice(0, 3).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
    }
    case 'array': return `a list of ${sh.n ?? '?'}`;
    case 'string': return 'a text value';
    case 'number': case 'bigint': return 'a number';
    case 'boolean': return 'a true/false value';
    case 'null': return 'null';
    case 'undefined': return 'undefined';
    case 'present': return 'something';
    default: return `a ${sh.t}`;
  }
}

/** `arg0.email` -> { what: 'the `email` field', field: 'email', root: 'argument 1' } */
function pathWords(path) {
  const m = /^(arg(\d+)|ret|capture\.([^.]+))(?:\.(.+))?$/.exec(String(path || ''));
  if (!m) return { what: tick(path), field: null, root: tick(path) };
  const root = m[2] !== undefined ? `argument ${Number(m[2]) + 1}` : m[1] === 'ret' ? 'the return value' : `the variable ${tick(m[3])}`;
  const field = m[4] || null;
  return { what: field ? `${tick(field)} in ${root}` : root, field, root };
}

function divergenceSentence(d, prevKey) {
  const { what, field, root } = pathWords(d.path);
  const cur = tick(fnOf(d.key));
  const prev = prevKey ? tick(fnOf(prevKey)) : null;
  const was = shapeWords(d.before); const now = shapeWords(d.after);
  const lost = Array.isArray(d.before?.keys) && Array.isArray(d.after?.keys) ? d.before.keys.filter((k) => !d.after.keys.includes(k)) : [];
  if (d.kind === 'vs-base') return `${what} in ${cur} is different from the earlier run: it was ${was}, now it is ${now}.`;
  const from = prev ? `${prev} had` : 'The earlier step had';
  switch (d.kind) {
    case 'disappeared': return field ? `${from} ${tick(field)} in ${root}, but ${cur} got it without it.` : `${from} ${root}, but ${cur} got nothing there.`;
    case 'became-null': return `${what} was a real value${prev ? ` in ${prev}` : ''}, but ${cur} got null.`;
    case 'became-empty': return `${what} had content${prev ? ` in ${prev}` : ''}, but ${cur} got it empty.`;
    case 'type': return `${what} changed type between ${prev || 'the earlier step'} and ${cur}: it was ${was}, now it is ${now}.`;
    case 'length': return `${what} got shorter between ${prev || 'the earlier step'} and ${cur}.`;
    case 'keys': return `${what} lost ${lost.length ? lost.map(tick).join(', ') : 'some keys'} between ${prev || 'the earlier step'} and ${cur}.`;
    default: return `${what} changed between ${prev || 'the earlier step'} and ${cur}.`;
  }
}

/**
 * @param {object} o
 * @param {object} o.trace   from the trace store: { traceId, name, t0, durMs, spansFlat, ... }
 * @param {object} [o.base]  an earlier recording of the same thing, for "what changed"
 * @param {object} [o.index] the code index (static locations in the flow)
 * @returns {object} the case; see the shape in the README of this file's callers (server route investigate/case)
 */
export function buildCase({ trace, base, index } = {}) {
  const spans = Array.isArray(trace?.spansFlat) ? trace.spansFlat.filter((s) => s && typeof s.spanId === 'string') : [];
  const baseSpans = Array.isArray(base?.spansFlat) ? base.spansFlat : null;
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const order = [...spans].sort((a, b) => a.t0 - b.t0 || (a.spanId < b.spanId ? -1 : 1));
  const posOf = new Map(order.map((s, i) => [s.spanId, i]));
  const analysis = analyzeSpansJs(spans);
  const df = analyzeDataflowJs(spans, baseSpans || undefined);
  const diff = baseSpans ? diffSpansJs(baseSpans, spans) : null;
  let flow = null; try { flow = buildFlow({ trace: { ...trace, spansFlat: spans }, index }); } catch { /* a flow is optional */ }
  const methodOf = (key) => analysis.methods.find((m) => m.key === key);
  const failed = (s) => s.outcome === 'error' || !!s.error;
  const isAncestor = (a, b) => { for (let cur = byId.get(b)?.parentId, n = 0; cur && n < 200; cur = byId.get(cur)?.parentId, n++) if (cur === a) return true; return false; };
  const near = (a, b) => a === b || isAncestor(a, b) || isAncestor(b, a) || Math.abs((posOf.get(a) ?? -99) - (posOf.get(b) ?? 99)) <= NEAR;

  // the steps that started a failure: failed, and nothing below them failed
  const origins = spans.filter((s) => failed(s) && !spans.some((k) => k.parentId === s.spanId && failed(k))).sort((a, b) => a.t0 - b.t0 || (a.spanId < b.spanId ? -1 : 1));
  const prevOf = (d) => { const j = df.journeys.find((x) => x.path === d.path); const i = j ? j.hops.findIndex((h) => h.spanId === d.spanId) : -1; return i > 0 ? j.hops[i - 1].key : null; };
  const divs = df.divergences.filter((d) => byId.has(d.spanId));
  const firstDiv = df.first && byId.has(df.first.spanId) ? df.first : divs[0] || null;
  const nearDiv = origins.length ? divs.find((d) => origins.some((o) => near(o.spanId, d.spanId))) : null;
  const badStatus = spans.filter((s) => String(s.kind).startsWith('http.') && Number.isInteger(s.attrs?.['http.status']) && s.attrs['http.status'] >= 400);
  const slow = analysis.anomalies.filter((a) => a.kind === 'slow' && a.score >= SLOW_MS && byId.has(a.spanId));

  const slowerRuns = (diff?.slower || []).filter((x) => x.otherMs - x.baseMs >= SLOW_MS / 4);
  const evidence = [];
  const add = (kind, text, label, spanId) => { if (evidence.length < MAX_EVIDENCE && !evidence.some((e) => e.kind === kind && e.text === clean(text))) evidence.push({ kind, text: clean(text), label, spanId: spanId || null }); };
  const whereOf = (spanId, key) => {
    const s = byId.get(spanId); const m = methodOf(key || (s && (s.file ? `${s.file}#${s.fn || s.name}` : s.fn || s.name)));
    const file = s?.error?.file || s?.file || m?.file || null;
    const line = s?.error?.file ? s.error.line : s?.line || m?.line || null;
    return { key: key || m?.key || s?.fn || s?.name || '', file: file ? clean(file, 200) : null, line: line || null, fn: clean(s?.fn || s?.name || fnOf(key), 120), spanId };
  };

  for (const d of [nearDiv, ...divs].filter(Boolean).filter((d, i, a) => a.indexOf(d) === i).slice(0, 3)) add('divergence', divergenceSentence(d, prevOf(d)), d.kind === 'vs-base' ? 'inferred' : 'observed', d.spanId);
  for (const o of origins.slice(0, 3)) add('error', `${tick(o.fn || o.name)} failed${o.error ? ` with ${o.error.name}${o.error.message ? `: ${o.error.message}` : ''}` : ''}${o.error?.file ? ` (thrown at ${at(o.error.file, o.error.line)})` : ''}.`, 'observed', o.spanId);
  for (const s of badStatus.slice(0, 2)) add('status', `${tick(s.name)} answered with HTTP ${s.attrs['http.status']}.`, 'observed', s.spanId);
  for (const c of diff?.statusChanges || []) { const s = spans.find((x) => (x.file ? `${x.file}#${x.fn || x.name}` : x.fn || x.name) === c.key); add('status', `${tick(fnOf(c.key))} now answers ${c.other}; the earlier run answered ${c.base}.`, 'observed', s?.spanId); }
  for (const e of diff?.newErrors || []) { const s = spans.find((x) => (x.file ? `${x.file}#${x.fn || x.name}` : x.fn || x.name) === e.key && failed(x)); add('error', `${tick(fnOf(e.key))} fails now and did not in the earlier run.`, 'observed', s?.spanId); }
  for (const a of slow.slice(0, 2)) add('slow', `${tick(fnOf(a.key))} spent ${a.reason}.`, 'observed', a.spanId);
  for (const s of slowerRuns.slice(0, 2)) { const sp = spans.find((x) => (x.file ? `${x.file}#${x.fn || x.name}` : x.fn || x.name) === s.key); add('slow', `${tick(fnOf(s.key))} is slower than in the earlier run: ${ms(s.baseMs)} before, ${ms(s.otherMs)} now.`, 'observed', sp?.spanId); }
  const chain = (flow?.requests || []).find((r) => !r.thirdParty)?.steps?.filter((s) => !s.static).slice(0, 5) || [];
  if (chain.length) add('flow', `On the server the request went through: ${chain.map((s) => s.name).join(' -> ')}.`, 'observed', chain[0].spanId);

  // ---- the verdict ----
  let tier; let headline; let confidence; let label; let whereAt = null; const basis = [];
  const o0 = origins[0];
  if (o0 && nearDiv) {
    tier = 1; confidence = 'high'; label = 'inferred';
    headline = `${divergenceSentence(nearDiv, prevOf(nearDiv))} Then ${tick(o0.fn || o0.name)} failed${o0.error ? ` with ${o0.error.name}` : ''}.`;
    whereAt = whereOf(nearDiv.spanId, nearDiv.key);
    basis.push('A step failed and the recorded data shape changed right next to it (observed).', 'That the change caused the failure is inferred from the order of events.');
  } else if (firstDiv) {
    tier = 2; confidence = 'medium'; label = 'inferred';
    headline = divergenceSentence(firstDiv, prevOf(firstDiv));
    whereAt = whereOf(firstDiv.spanId, firstDiv.key);
    basis.push('The recorded data shape changed between steps (observed).', 'No step failed next to it, so this is a lead, not proof of a bug (inferred).');
  } else if (o0 || badStatus.length) {
    tier = 3; confidence = 'medium'; label = 'observed';
    const f = o0 || byId.get(badStatus[0].spanId);
    headline = o0 ? `${tick(o0.fn || o0.name)} failed${o0.error ? ` with ${o0.error.name}${o0.error.message ? `: ${clean(o0.error.message, 100)}` : ''}` : ''}.` : `${tick(f.name)} answered with HTTP ${f.attrs['http.status']}.`;
    whereAt = whereOf(f.spanId);
    basis.push(o0 ? 'A step ended with an error and nothing below it failed (observed).' : 'A request ended with an error status (observed).', 'The recording does not show why; no data change was found before it.');
  } else if (slow.length || slowerRuns.length) {
    tier = 4; confidence = 'low'; label = 'inferred';
    const a = slow[0]; const s = slowerRuns[0];
    headline = a ? `Nothing failed. ${tick(fnOf(a.key))} took most of the time: ${a.reason}.` : `Nothing failed. ${tick(fnOf(s.key))} is slower than in the earlier run (${ms(s.baseMs)} to ${ms(s.otherMs)}).`;
    whereAt = a ? whereOf(a.spanId, a.key) : whereOf(spans.find((x) => (x.file ? `${x.file}#${x.fn || x.name}` : x.fn || x.name) === s.key)?.spanId, s.key);
    basis.push('A step used a large share of the time (observed).', 'This is a performance lead, not a bug (inferred).');
  } else {
    tier = 5; confidence = 'low'; label = 'observed';
    headline = 'No problem found in what was recorded.';
    basis.push('No failed step, no error status, no data change between steps and no slow step in this recording.');
  }
  if (whereAt && !whereAt.file && !whereAt.spanId) whereAt = null;

  // ---- what happened ----
  const what = [];
  const sources = [...new Set(spans.map((s) => s.source).filter(Boolean))];
  what.push(`${clean(trace?.name || 'This run', 80)}: ${spans.length} step${spans.length === 1 ? '' : 's'} in ${ms(trace?.durMs || analysis.stats.rootMs || 0)}${sources.length ? `, recorded in the ${sources.join(' and ')}` : ''}.`);
  if (flow?.trigger?.label) what.push(`It started when the user clicked “${clean(flow.trigger.label, 60)}”.`);
  const req = (flow?.requests || []).find((r) => !r.thirdParty);
  if (req) what.push(`The page sent ${req.method} ${clean(req.path, 100)}${req.status !== null ? ` and got ${req.status}` : ' and got no response'}.`);
  if (tier < 5) what.push(tier === 4 ? headline : evidence.find((e) => e.kind === 'divergence' || e.kind === 'error' || e.kind === 'status')?.text || headline);
  if (tier === 1) what.push(`${tick(o0.fn || o0.name)} failed${o0.error ? ` with ${clean(`${o0.error.name}: ${o0.error.message || ''}`, 120)}` : ''}.`);
  if (tier === 5) what.push('Every step finished normally.');
  if (diff && (diff.added.length || diff.missing.length)) what.push(`Compared with the earlier run, ${diff.added.length} step${diff.added.length === 1 ? ' is' : 's are'} new and ${diff.missing.length} did not run this time.`);

  // ---- not observed ----
  const gaps = [];
  const shaped = spans.some((s) => (Array.isArray(s.args) && s.args.length) || s.ret !== undefined || (s.attrs?.captures && Object.keys(s.attrs.captures).length));
  if (!shaped) gaps.push('Argument and return shapes were not recorded, so a value that went missing between steps could not be checked.');
  if (!spans.some((s) => s.kind === 'function')) gaps.push('No function steps were recorded; only requests or events are visible.');
  if (!baseSpans) gaps.push('This run was not compared with an earlier run, so a change in behaviour could not be seen.');
  for (const n of flow?.notes || []) if (!/One recording shows one run/.test(n)) gaps.push(n);
  const stale = spans.filter((s) => s.stale).length;
  if (stale) gaps.push(`${stale} step${stale === 1 ? ' was' : 's were'} recorded against code that has since changed; line numbers may be off.`);
  if (trace?.truncated) gaps.push(`${trace.truncated} steps were dropped because the recording was full.`);
  gaps.push('One recording shows one run. It does not prove other inputs behave the same.');

  // ---- next steps ----
  const next = [];
  if (whereAt?.file) next.push(`Open ${tick(at(whereAt.file, whereAt.line))} and read ${tick(whereAt.fn)}.`);
  if (tier <= 2) next.push('Check where that value is dropped, renamed or replaced between the two steps.');
  if (tier === 3 && !shaped) next.push('Record again with capture level "detailed" (EXPLAIN_TRACE_LEVEL=detailed) to see which data reached the failing step.');
  if (tier <= 3 && !baseSpans) next.push('Compare with a recording where it worked to see exactly what differs.');
  if (tier === 4) next.push('Look at what that step waits for (a query, a request, a loop) before changing anything.');
  if (tier === 5) next.push('If you expected a problem, record the failing case, or use the same input that failed for the user.');

  return {
    traceId: trace?.traceId ?? null,
    title: clean(trace?.name || 'Recorded run', 120),
    verdict: { headline: clean(headline, 400), confidence, basis: basis.map((b) => clean(b)), label },
    where: whereAt ? { key: clean(whereAt.key, 200), file: whereAt.file, line: whereAt.line, fn: whereAt.fn, spanId: whereAt.spanId || null } : null,
    whatHappened: what.slice(0, 5).map((w) => clean(w, 300)),
    evidence,
    nextSteps: next.map((n) => clean(n)),
    gaps: [...new Set(gaps)].map((g) => clean(g, 300)),
  };
}

/** The case as markdown for a bug report. Built from the case only (already redacted). */
export function caseToMarkdown(c) {
  if (!c) return '';
  const L = [`# Case file: ${c.title}`, '', `**Verdict (${c.verdict.confidence} confidence, ${c.verdict.label}):** ${c.verdict.headline}`, ''];
  if (c.where) L.push(`**Where:** \`${at(c.where.file, c.where.line) || c.where.fn}\` (${c.where.fn})`, '');
  L.push('## What happened', '', ...c.whatHappened.map((w) => `- ${w}`), '');
  if (c.evidence.length) L.push('## Evidence', '', ...c.evidence.map((e) => `- [${e.kind}, ${e.label}] ${e.text}`), '');
  if (c.nextSteps.length) L.push('## Next steps', '', ...c.nextSteps.map((n) => `- ${n}`), '');
  L.push('## Not observed', '', ...c.gaps.map((g) => `- ${g}`), '', '---', 'Observed = recorded as it ran. Inferred = a judgement from what was observed.');
  return scrub(L.join('\n'));
}
