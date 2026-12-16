// One answer, end to end, inside the harness:
//   evidence (already prepared) -> optional bounded tool loop -> optional structured verdict -> self-check -> gate -> notes
// With the agent switched off this is exactly the single-shot path: one model call, then the gate.
//
// What is optional is chosen by `agent` ({tools, verdict, verify, budgets}); see agentFromEnv. Nothing here knows which
// provider is behind askFn: a model without tool support makes the answer degrade to one shot, and the notes say so.
import { redactSecrets } from '../redact.js';
import { renderNotes, inspectAnswer, runGate } from './gate.js';
import { runToolLoop, TOOL_RULES } from './agent.js';
import { createHarnessTrace } from './trace.js';
import { VERDICT_RULES, checkVerdict, parseVerdict, renderVerdict, verdictRepairPrompt } from './verdict.js';

/** `EXPLAIN_AGENT`: off (default) | tools | verdict | full (tools + verdict). `EXPLAIN_AGENT_VERIFY=1` adds one model verification call. */
export function agentFromEnv(env = process.env) {
  const mode = String(env.EXPLAIN_AGENT || 'off').trim().toLowerCase();
  if (!['tools', 'verdict', 'full'].includes(mode)) return null;
  return { tools: mode === 'tools' || mode === 'full', verdict: mode === 'verdict' || mode === 'full', verify: /^(1|true|yes)$/i.test(String(env.EXPLAIN_AGENT_VERIFY || '')) };
}

const wordsOf = (t) => { const s = new Set(); for (const w of String(t || '').match(/[A-Za-z_$][\w$]*/g) || []) s.add(w); return s; };

/** The refs the model may cite: recorded steps, tool results, and the [E#]/[D#] items printed in the evidence text. */
function citableRefs(runtime, toolRefs, evidenceText) {
  const m = new Map();
  for (const r of runtime?.used ? runtime.refs : []) m.set(r.ref, { ...r, runtime: true });
  for (const r of toolRefs) m.set(r.ref, r);
  for (const x of String(evidenceText || '').matchAll(/\[((?:E|D)\d+)\]/g)) if (!m.has(x[1])) m.set(x[1], { ref: x[1], runtime: false, code: true });
  return m;
}

function gateRuntime(runtime, toolRefs) {
  if (!toolRefs.length) return runtime;
  const base = runtime?.used ? runtime : { states: [], notes: [], refs: [], wants: runtime?.wants };
  const notes = runtime?.used ? runtime.notes : [runtime?.wants ? 'No execution was recorded for this question, so this answer comes from the code only. It says what the code can do, not what happened.' : ''];
  return { ...runtime, ...base, used: true, notes, states: base.states || [], refs: [...(base.refs || []), ...toolRefs] };
}

/** Drops the evidence entries named by problems, and what is left unsayable becomes a gap. */
function dropClaims(v, problems) {
  const bad = (e) => problems.some((p) => p.text && (p.text === e.claim || String(p.text).includes(e.claim)));
  const out = { ...v, evidence: v.evidence.filter((e) => !bad(e)), gaps: [...v.gaps] };
  // A suggested step is checked like any claim (as written, without the label the final text adds); a flagged one is dropped.
  out.nextSteps = v.nextSteps.filter((st) => !problems.some((p) => p.text && String(p.text).includes(st)));
  const n = v.evidence.length - out.evidence.length;
  if (n) out.gaps.push(`${n} claim${n === 1 ? '' : 's'} could not be backed by the evidence and ${n === 1 ? 'was' : 'were'} removed.`);
  if (problems.some((p) => p.type === 'invalid_location' && out.where)) { out.gaps.push(`The location the model named (${out.where.file}${out.where.line ? `:${out.where.line}` : ''}) could not be verified, so it is not shown.`); out.where = { ...out.where, file: null, line: null }; if (!out.where.fn) out.where = null; }
  if (problems.some((p) => p.type === 'unknown_function') && out.where) out.where = { ...out.where, fn: null };
  if (out.where && !out.where.file && !out.where.fn) out.where = null;
  if (problems.some((p) => p.text && String(p.text).includes(v.headline))) { out.headline = 'The evidence does not support a firm conclusion; see what is shown below.'; out.confidence = 'low'; }
  return out;
}

async function verifyWithModel({ verdict, refText, askFn, trace }) {
  const items = verdict.evidence.map((e, i) => ({ i, claim: e.claim, shown: e.ref ? refText(e.ref) : null })).filter((x) => x.shown);
  if (!items.length) return verdict;
  try {
    const reply = await askFn({
      system: 'You check claims against evidence. For each numbered claim, decide whether the evidence text next to it supports it. Reply with ONE JSON object: {"unsupported": [numbers of claims the evidence does not support]}. Nothing else.',
      messages: [{ role: 'user', content: items.map((x) => `Claim ${x.i}: ${x.claim}\nEvidence: ${String(x.shown).slice(0, 700)}`).join('\n\n') }],
      maxTokens: 300,
    });
    const bad = new Set(((/\{[\s\S]*\}/.exec(String(reply)) && JSON.parse(/\{[\s\S]*\}/.exec(String(reply))[0]).unsupported) || []).filter(Number.isInteger));
    trace.add('verify', { checked: items.length, unsupported: bad.size });
    if (!bad.size) return verdict;
    return { ...verdict, evidence: verdict.evidence.filter((_, i) => !bad.has(i)), gaps: [...verdict.gaps, `${bad.size} claim${bad.size === 1 ? '' : 's'} removed: a second look at the evidence did not support ${bad.size === 1 ? 'it' : 'them'}.`] };
  } catch { trace.add('verify', { checked: items.length, failed: true }); return verdict; }
}

/**
 * @param {object} o
 * @param {{text: string, runtime: object}} o.prepared   from harness.prepare
 * @param {Function} o.askFn                            ({system, messages, maxTokens}) => Promise<string>; askFn.turn is the tool-capable call
 * @param {string} o.system @param {object[]} o.messages @param {number} o.maxTokens
 * @param {(text: string) => object[]} [o.citations] @param {string} [o.evidenceText]
 * @param {object|null} [o.agent]  {tools, verdict, verify, budgets}
 * @param {object|null} [o.toolbox]
 * @returns {Promise<{text: string, gate: object, verdict: object|null, harness: object[], refs: string[]}>}  refs: the [R#] items the answer could cite
 */
export async function respond({ prepared, askFn, system, messages, maxTokens, citations, evidenceText = '', agent = null, toolbox = null }) {
  const trace = createHarnessTrace();
  const runtime = prepared.runtime;
  if (runtime?.dropped?.length) trace.add('context_dropped', { items: runtime.dropped.length, tokens: runtime.budget?.tokens });
  const tools = !!(agent?.tools && toolbox && typeof askFn.turn === 'function');
  const wantsVerdict = !!agent?.verdict;

  // Plain single-shot path: unchanged behaviour.
  if (!agent || (!tools && !wantsVerdict)) {
    const text = await askFn({ system, messages, maxTokens });
    const g = await runGate({ text, askFn, system, messages, maxTokens, citations, runtime, evidenceText });
    return { text: g.text + renderNotes(g.gate), gate: g.gate, verdict: null, harness: trace.toJSON(), refs: runtime?.used ? runtime.refs.map((r) => r.ref) : [] };
  }

  const sys = [system, tools ? TOOL_RULES : '', wantsVerdict ? VERDICT_RULES : '', tools && runtime?.used ? `Recorded run id for get_flow and get_dataflow: ${runtime.trace.traceId}` : ''].filter(Boolean).join('\n\n');
  const refStart = (runtime?.used ? runtime.refs.length : 0) + 1;
  let first = ''; let toolRefs = []; let results = new Map();
  if (tools) {
    const loop = await runToolLoop({ turnFn: askFn.turn, toolbox, system: sys, messages, maxTokens, refStart, budgets: agent.budgets, trace });
    first = loop.text; toolRefs = loop.toolRefs; results = loop.results;
    if (loop.degraded) first = '';
  }
  if (!first.trim()) { first = await askFn({ system: sys, messages, maxTokens }); trace.add('turn', { step: 1, tools: 0, single_shot: true }); }

  const grt = gateRuntime(runtime, toolRefs);
  const refs = citableRefs(runtime, toolRefs, evidenceText);
  const known = wordsOf(evidenceText);
  for (const t of results.values()) for (const w of wordsOf(t)) known.add(w);
  const refText = (ref) => {
    if (results.has(ref)) return results.get(ref);
    const m = new RegExp(`^\\[${ref}\\].*$`, 'm').exec(runtime?.context || '');
    return m ? m[0] : null;
  };
  const finishText = async (text, status) => {
    const g = await runGate({ text, askFn, system: sys, messages, maxTokens, citations, runtime: grt, evidenceText: `${evidenceText}\n${[...results.values()].join('\n')}`, repair: !wantsVerdict });
    if (status && g.gate.status === 'passed') {
      g.gate.status = status;
      if (status === 'repaired') { g.gate.repairs = Math.max(g.gate.repairs || 0, 1); g.gate.notes.push('The first draft could not be accepted as written. It was rewritten once and then passed the checks.'); }
      else g.gate.notes.push('Some statements the evidence does not support were removed before the final check.');
    }
    return g;
  };

  let verdict = null;
  let g;
  if (!wantsVerdict) {
    g = await finishText(first);
  } else {
    let parsed = parseVerdict(first);
    let repaired = false; let repairOk = false;
    const repair = async (problems) => {
      repaired = true; trace.add('repair', { why: problems.length });
      try { return await askFn({ system: sys, messages: [...messages, { role: 'assistant', content: first }, { role: 'user', content: verdictRepairPrompt(problems) }], maxTokens }); } catch { return null; }
    };
    if (!parsed.ok) {
      const again = await repair(parsed.errors);
      if (again != null) parsed = parseVerdict(again);
    }
    if (!parsed.ok) {
      trace.add('verdict', { ok: false, errors: parsed.errors?.length || 0 });
      // The structured form failed twice: show the written answer, through the same gate.
      g = await finishText(redactSecrets(first).text);
    } else {
      const problemsOf = (v) => [
        ...checkVerdict(v, { refs, locationExists: citations ? (file, line) => !citations(`${file}:${line || 1}`).some((c) => c.status === 'invalid') : undefined, knowsName: (n) => known.has(n) || n.length < 3 }),
        ...inspectAnswer({ text: renderVerdict(v), citations, runtime: grt, evidenceText }).violations.filter((x) => x.type !== 'secret' && x.type !== 'invalid_citation'),
      ];
      verdict = parsed.verdict;
      let problems = problemsOf(verdict);
      if (problems.length && !repaired) {
        const again = await repair(problems);
        const p2 = again != null ? parseVerdict(again) : { ok: false };
        if (p2.ok) { const pr2 = problemsOf(p2.verdict); if (pr2.length <= problems.length) { verdict = p2.verdict; problems = pr2; repairOk = true; } }
      }
      trace.add('selfcheck', { problems: problems.length });
      const dropped = problems.length > 0;
      if (dropped) verdict = dropClaims(verdict, problems);
      if (agent.verify) verdict = await verifyWithModel({ verdict, refText, askFn, trace });
      trace.add('verdict', { ok: true, evidence: verdict.evidence.length, confidence: verdict.confidence });
      g = await finishText(renderVerdict(verdict, { final: true }), dropped ? 'sanitized' : repairOk ? 'repaired' : null);
    }
  }
  trace.add('gate', { status: g.gate.status, removed: g.gate.removed });
  const line = trace.noteLine();
  if (line) g.gate.notes.push(line);
  g.gate.harness = trace.toJSON();
  return { text: g.text + renderNotes(g.gate), gate: g.gate, verdict, harness: g.gate.harness, refs: [...refs.keys()].filter((r) => r.startsWith('R')) };
}
