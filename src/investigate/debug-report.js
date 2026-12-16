// Evidence and question for "what went wrong in the data flow". The evidence is a [R#]-cited block in the same shape the
// harness produces (`runtime` object), so the model's answer goes through the SAME validation gate (runGate): a claim
// without a real [R#] is flagged or removed. Nothing here calls a model.
import { escapeTags } from '../escape.js';
import { scrub } from '../trace/redact.js';
import { RUNTIME_RULES } from '../harness/runtime-evidence.js';

const MAX_REFS = 40;
const text = (v) => { if (v === undefined || v === null) return 'absent'; if (typeof v === 'string') return v; try { return JSON.stringify(v); } catch { return String(v); } };
const clean = (v, n = 160) => escapeTags(scrub(text(v))).slice(0, n);
/** A recorded shape in a few readable words: `object{3 keys: id, name, role}`, `string(12)`, `array[0]`. Values only if present (already redacted). */
function shapeWords(sh) {
  if (!sh || typeof sh !== 'object') return text(sh);
  const v = sh.redacted ? ' redacted' : sh.v !== undefined ? ` = ${text(sh.v)}` : '';
  switch (sh.t) {
    case 'string': return `string(${sh.n ?? '?'})${v}`;
    case 'array': return `array[${sh.n ?? '?'}]${sh.of ? ` of ${sh.of}` : ''}`;
    case 'object': return `object{${sh.n ?? '?'} keys${Array.isArray(sh.keys) && sh.keys.length ? `: ${sh.keys.join(', ')}` : ''}}`;
    case undefined: return text(sh);
    default: return `${sh.t}${v}`;
  }
}

/**
 * @param {object} o
 * @param {object[]} o.spans      the session's spans (a root `debug session` and `logpoint` spans)
 * @param {object} [o.dataflow]   { journeys, divergences, first, stats }
 * @param {object} [o.analysis]   analyzeSpans result (optional)
 * @param {object} [o.diff]       diffSpans result (optional)
 * @returns {{used: boolean, context: string, rules: string, refs: object[], states: object[], notes: string[], trace: object|null, first: object|null}}
 */
export function buildDebugEvidence({ spans = [], dataflow, analysis, diff } = {}) {
  const ordered = (Array.isArray(spans) ? spans : []).filter((s) => s && typeof s.spanId === 'string').sort((a, b) => a.t0 - b.t0);
  if (!ordered.length) return { used: false, context: '', rules: RUNTIME_RULES, refs: [], states: [], notes: [], trace: null, first: null };
  const first = dataflow?.first || dataflow?.divergences?.[0] || null;
  const shown = new Set(ordered.slice(0, MAX_REFS).map((s) => s.spanId));
  // The divergent span and the steps around it must stay citable even when the session is long.
  const idx = first ? ordered.findIndex((s) => s.spanId === first.spanId) : -1;
  if (idx >= 0) for (let i = Math.max(0, idx - 2); i <= Math.min(ordered.length - 1, idx + 2); i++) shown.add(ordered[i].spanId);
  const rows = ordered.filter((s) => shown.has(s.spanId)).slice(0, MAX_REFS + 5);
  const refOf = new Map(rows.map((s, i) => [s.spanId, `R${i + 1}`]));
  const refs = rows.map((s, i) => ({ ref: `R${i + 1}`, spanId: s.spanId, traceId: s.traceId, name: scrub(s.name), kind: s.kind, file: s.file || null, line: s.line || null, durMs: s.durMs || 0, outcome: s.outcome || 'ok', stale: false, error: s.error || null }));
  const cite = (id) => (refOf.get(id) ? ` [${refOf.get(id)}]` : '');

  const lines = rows.map((s, i) => {
    const caps = s.attrs?.captures && Object.keys(s.attrs.captures).length ? ` captured ${clean(s.attrs.captures, 220)}` : '';
    const where = s.file ? ` ${s.file}:${s.line}` : '';
    return escapeTags(scrub(`[R${i + 1}] ${s.name} (${s.kind})${where}${caps}`));
  });

  const out = [`<runtime_evidence trace="debug session" spans="${ordered.length}" errors="${ordered.filter((s) => s.outcome === 'error').length}">`, 'OBSERVED: each item below really ran while the process was watched (shapes only; no values unless the developer asked). Cite it as [R#].', ...lines];
  if (rows.length < ordered.length) out.push(`(${ordered.length - rows.length} more steps in this session are not listed)`);
  out.push('</runtime_evidence>');

  const df = ['<data_flow>'];
  for (const j of (dataflow?.journeys || []).slice(0, 5)) {
    const steps = (Array.isArray(j.steps) ? j.steps : Array.isArray(j.hops) ? j.hops : []).slice(0, 8)
      .map((st) => `${clean(st.fn || st.key || st.name || st.file || '?', 60)}${st.line ? `:${st.line}` : ''}${st.where ? ` (${st.where})` : ''} = ${clean(shapeWords(st.shape ?? st.after ?? st.value), 90)}${st.change ? ` [${st.change}]` : ''}${cite(st.spanId)}`);
    df.push(`journey ${clean(j.path || j.name || j.key, 80)}: ${steps.join(' -> ') || 'no steps'}`);
  }
  if (first) {
    df.push(`FIRST DIVERGENCE: ${clean(first.path, 100)} in ${clean(first.key, 100)}: ${clean(first.kind, 40)}: ${clean(first.before)} -> ${clean(first.after)}${first.reason ? ` (${clean(first.reason, 200)})` : ''}${cite(first.spanId)}`);
    if (idx >= 0) {
      const chain = [];
      for (let i = Math.max(0, idx - 2); i <= Math.min(ordered.length - 1, idx + 2); i++) {
        const s = ordered[i];
        chain.push(`${i === idx ? '>>' : ''}${clean(s.fn || s.name, 60)}${s.file ? ` ${s.file}:${s.line}` : ''}${cite(s.spanId)}`);
      }
      df.push(`call chain around it (in time order): ${chain.join(' -> ')}`);
    }
    for (const d of (dataflow?.divergences || []).filter((d) => d !== first).slice(0, 4)) df.push(`later divergence: ${clean(d.path, 80)} in ${clean(d.key, 80)}: ${clean(d.before, 60)} -> ${clean(d.after, 60)}${cite(d.spanId)}`);
  } else df.push('No divergence was found in the watched data.');
  df.push('</data_flow>');
  out.push(df.join('\n'));

  if (analysis?.anomalies?.length) {
    const a = ['<runtime_analysis>'];
    for (const x of analysis.anomalies.filter((y) => y.kind !== 'orphan').slice(0, 5)) a.push(escapeTags(scrub(`anomaly (${x.kind}): ${x.key} - ${x.reason}${cite(x.spanId)}`)));
    a.push('</runtime_analysis>');
    if (a.length > 2) out.push(a.join('\n'));
  }
  if (diff && (diff.newErrors?.length || diff.slower?.length)) out.push(escapeTags(scrub(`<diff_vs_previous>new errors=${diff.newErrors?.length || 0} slower=${diff.slower?.length || 0}</diff_vs_previous>`)));
  out.push(RUNTIME_RULES);

  const t0 = ordered[0].t0;
  return {
    used: true, context: out.join('\n'), rules: RUNTIME_RULES, refs, states: [],
    notes: ['Runtime evidence: a short watch of the running process (shapes of data at the chosen lines, not values). It shows what happened in this window only.'],
    trace: { traceId: ordered[0].traceId, name: 'debug session', t0, spans: ordered.length, errors: 0, staleSpans: 0 },
    first,
  };
}

/** The question: a layered explanation, each claim labelled by how it is known. `evidence` is buildDebugEvidence().context. */
export function explainDebugPrompt({ evidence, question } = {}) {
  const ctx = typeof evidence === 'string' ? evidence : evidence?.context || '';
  return [
    'A developer watched a running program with non-pausing tracepoints. The data that flowed through the watched methods is below.',
    question ? `Their question: ${escapeTags(String(question).slice(0, 500))}` : 'Find what went wrong with the data and why.',
    '',
    ctx,
    '',
    'Answer in five layers, each with a short heading:',
    '1. Simple explanation: what went wrong, in plain words for someone who does not know the code.',
    '2. How the data moved: the journey of the key values through the methods, in order.',
    '3. Where it went wrong: the exact method and line where the data first changed shape or went missing, and why.',
    '4. What to change: a suggested change, as a suggestion only for the developer to review. Do not say anything was changed.',
    '5. What to verify: how to check the change worked (a test, another watch).',
    'Label every claim [runtime] (shown by a cited [R#]), [code] (shown by source code you were given) or [inferred] (your conclusion; say what would confirm it). If the evidence does not show something, say "not observed". Only shapes were observed, never values: do not guess values.',
  ].join('\n');
}
