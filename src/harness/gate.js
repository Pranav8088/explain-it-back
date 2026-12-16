// The final validation gate. A model can write anything; this decides what reaches the developer.
//
//   violations (the answer is NOT shown as written):
//     invalid_citation           a path:line or [E#]/[D#] that points at nothing real
//     unknown_runtime_ref        a [R#] that is not in the runtime evidence
//     unsupported_runtime_claim  "was called / returned / failed / took 40 ms" with no [R#] in the same sentence
//     contradicts_recording      "`f` was not executed" when the recording shows `f` ran
//     unsupported_absence        "`f` did not run" when the evidence cannot show that (not instrumented, unknown, or not on the path)
//     runtime_number_mismatch    a cited time that disagrees with the recorded one
//     secret                     something that looks like a credential (always removed)
//   warnings (shown, and listed): a real location outside the evidence, an identifier in backticks that appears nowhere in the evidence
//
// On violations the model gets ONE chance to repair (told exactly what was wrong). If that fails, the offending
// statements are REMOVED, not softened, and the answer says how many. If nothing usable is left, a deterministic
// evidence summary is shown instead of model prose. The gate's own notes (what was observed, what could not be, what
// was stale, what was removed) are written by code from the evidence, never by the model.
import { redactSecrets } from '../redact.js';
import { lintLanguage } from './language.js';

const CLAIM = /\b(?:was|were|got|been)\s+(?:called|executed|run|invoked|returned|thrown|rejected|sent|received|logged|saved|inserted|updated|deleted)\b|\b(?:executed|invoked|returned|threw|throws? an? error (?:when|because) it ran|failed|timed out|responded|took\s+\d|ran|has run|did run|actually\s+(?:ran|called|returned|failed))\b/i;
// A claim of ABSENCE ("was not executed") is a runtime claim too. It is checked against the four-state comparison, never waved through.
const NEGATION = /\b(?:was|were|did|do|does|is|are)\s*(?:not|n't)\s+(?:executed|run|ran|called|invoked|reached|execute)\b|\b(?:never|not)\s+(?:executed|ran|called|invoked|reached)\b/i;
const HEDGE = /\b(?:suggested step|not observed|no runtime|was not recorded|were not recorded|cannot tell|can't tell|not instrumented|would|should|can|could|may|might|if |when the code|according to the code|the code (?:calls|returns)|unknown)\b/i;
const BUILTINS = new Set('JSON Promise Math Object Array String Number Boolean Date Map Set Error console process window document fetch Headers Request Response URL Buffer require module exports setTimeout clearTimeout setInterval async await then catch finally push pop map filter reduce forEach includes join split slice splice trim replace test exec match keys values entries assign stringify parse resolve reject all race now toString length status json text body headers method path query params'.split(' '));

const rawSentences = (text) => String(text).split(/(?<=[.!?])\s+(?=[A-Z`\[*\-\d])|\n+/).map((s) => s.trim()).filter(Boolean);

function knownWords(...texts) {
  const out = new Set();
  for (const t of texts) for (const w of String(t || '').match(/[A-Za-z_$][\w$]*/g) || []) out.add(w);
  return out;
}

/**
 * Looks at an answer; changes nothing.
 * @param {object} o
 * @param {string} o.text
 * @param {(text: string) => {text: string, status: string, reason?: string}[]} [o.citations]  the evidence engine's citation check
 * @param {object} [o.runtime]    buildRuntimeEvidence() result
 * @param {string} [o.evidenceText]  everything the model was shown (identifiers are checked against it)
 */
export function inspectAnswer({ text, citations, runtime, evidenceText = '' }) {
  const violations = [];
  const warnings = [];
  const list = citations ? citations(text) : [];
  for (const c of list) {
    if (c.status === 'invalid') violations.push({ type: 'invalid_citation', text: c.text, detail: c.reason || 'does not exist' });
    else if (c.status === 'outside_evidence') warnings.push({ type: 'outside_evidence', text: c.text, detail: c.reason || 'real code, but not part of the evidence' });
  }
  const refs = new Map((runtime?.used ? runtime.refs : []).map((r) => [r.ref, r]));
  for (const s of rawSentences(text)) {
    const cited = [...s.matchAll(/\[(R\d+)\]/g)].map((m) => m[1]);
    for (const r of cited) if (!refs.has(r)) violations.push({ type: 'unknown_runtime_ref', text: s, detail: `[${r}] is not in the runtime evidence` });
    // A tool result that only shows what the code says (read_source, search_code, a plan) is citable but proves nothing ran.
    const known = cited.filter((r) => refs.has(r) && refs.get(r).runtime !== false);
    if (NEGATION.test(s)) {
      for (const n of [...s.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?`/g)].map((m) => m[1])) {
        const ran = runtime?.used && runtime.refs.some((r) => r.name === n || r.name === `${n}()`);
        const st = runtime?.used ? runtime.states.find((x) => x.name === n) : null;
        if (ran) violations.push({ type: 'contradicts_recording', text: s, detail: `\`${n}\` is in the recording, so it did run` });
        else if (st?.state !== 'not_run') violations.push({ type: 'unsupported_absence', text: s, detail: `the evidence does not show that \`${n}\` did not run (${st ? st.state.replace('_', ' ') : 'not on the recorded path'}); say "not observed" instead` });
      }
      continue;
    }
    if (CLAIM.test(s) && !HEDGE.test(s) && !known.length && !/^\s*```/.test(s)) {
      violations.push({ type: 'unsupported_runtime_claim', text: s, detail: runtime?.used ? 'asserts execution without citing a [R#] step' : 'asserts execution, but nothing was recorded' });
    }
    if (known.length) {
      for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s)\b/g)) {
        const said = Number(m[1]) * (m[2] === 's' ? 1000 : 1);
        const real = refs.get(known[0]).durMs;
        if (Math.abs(said - real) > Math.max(2, real * 0.25)) violations.push({ type: 'runtime_number_mismatch', text: s, detail: `says ${m[0]}, the recording says ${real < 10 ? real.toFixed(1) : Math.round(real)} ms` });
      }
    }
  }
  const secrets = redactSecrets(text);
  if (secrets.count) violations.push({ type: 'secret', text: '[credential-like text]', detail: `${secrets.count} credential-like string(s)` });
  // Identifiers in backticks that appear nowhere in what the model was shown: likely invented.
  const known = knownWords(evidenceText);
  const unknown = [];
  for (const m of String(text).matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`/g)) {
    const id = m[1];
    const parts = id.split('.');
    if (id.length < 4 || parts.every((p) => BUILTINS.has(p) || known.has(p))) continue;
    if (!parts.some((p) => known.has(p)) && !unknown.includes(id)) unknown.push(id);
  }
  if (unknown.length) warnings.push({ type: 'unverified_identifier', text: unknown.slice(0, 8).map((u) => `\`${u}\``).join(', '), detail: 'named in the answer but not in the evidence the model was given' });
  return { violations, warnings, language: lintLanguage(text) };
}

function removeSentences(text, victims) {
  let out = text;
  for (const v of victims) out = out.replace(v, '');
  return out.split('\n').filter((l) => !/^\s*(?:[-*]|\d+[.)])\s*$/.test(l)).join('\n').replace(/[ \t]+\n/g, '\n').replace(/([^\s])[ \t]{2,}/g, '$1 ').replace(/\n{3,}/g, '\n\n').trim();
}

/** Makes a text safe without a model: credentials redacted, unsupported statements removed, unverifiable locations marked. */
export function sanitize(text, violations) {
  let out = redactSecrets(text).text;
  const removed = [];
  const victims = [];
  for (const v of violations) {
    if (v.type === 'invalid_citation') out = out.split(v.text).join('(location not verified)');
    else if (v.type === 'secret') continue;
    else if (!victims.includes(v.text)) { victims.push(v.text); removed.push(v); }
  }
  return { text: removeSentences(out, victims), removed };
}

function repairPrompt(violations) {
  const lines = violations.filter((v) => v.type !== 'secret').slice(0, 8).map((v) => `- ${v.type.replace(/_/g, ' ')}: "${v.text.slice(0, 140)}" (${v.detail})`);
  return `Your answer contained statements the evidence does not support:\n${lines.join('\n')}\n\nWrite the answer again. Use only the evidence you were given. Cite only locations and [R#] items that exist. For anything that was not recorded, write "not observed". Remove every statement you cannot support. Do not apologise and do not mention this message.`;
}

/** Evidence-only text: used when the model's answer could not be repaired and nothing usable is left. */
export function evidenceOnlySummary(runtime) {
  if (!runtime?.used) return 'The answer could not be checked against the evidence, so it is not shown. Ask a narrower question, or name a function, file or route.';
  const lines = runtime.refs.slice(0, 20).map((r) => `- [${r.ref}] \`${r.name}\`${r.file ? ` (${r.file}:${r.line})` : ''}: ${r.outcome === 'error' ? 'failed' : 'completed'}`);
  return `The explanation could not be checked against the evidence, so only the recorded steps are shown:\n\n${lines.join('\n')}`;
}

/**
 * @param {object} o
 * @param {string} o.text                   the model's answer
 * @param {(o: {system: string, messages: object[], maxTokens: number}) => Promise<string>} o.askFn
 * @param {string} o.system @param {object[]} o.messages @param {number} o.maxTokens
 * @param {(text: string) => object[]} [o.citations] @param {object} [o.runtime] @param {string} [o.evidenceText]
 * @param {boolean} [o.repair=true]
 * @returns {Promise<{text: string, gate: object}>}
 */
export async function runGate({ text, askFn, system, messages, maxTokens, citations, runtime, evidenceText, repair = true }) {
  // The evidence notes are written by code. A model cannot supply its own (it could claim anything), so any it wrote is dropped.
  text = String(text).replace(/\n*(?:-{3,}\s*\n)?\*{0,2}Evidence notes\*{0,2}:?[\s\S]*$/i, '').trimEnd();
  const first = inspectAnswer({ text, citations, runtime, evidenceText });
  let current = text;
  let report = first;
  let repairs = 0;
  const blocking = (r) => r.violations.filter((v) => v.type !== 'secret');
  if (repair && blocking(first).length) {
    try {
      const retry = await askFn({ system, messages: [...messages, { role: 'assistant', content: text }, { role: 'user', content: repairPrompt(first.violations) }], maxTokens });
      repairs = 1;
      const second = inspectAnswer({ text: retry, citations, runtime, evidenceText });
      if (blocking(second).length <= blocking(first).length) { current = retry; report = second; }
    } catch { /* the model is unavailable for the retry: fall through to sanitizing what we have */ }
  }
  let removed = [];
  let status = !first.violations.length ? 'passed' : repairs && !report.violations.length ? 'repaired' : 'sanitized';
  if (report.violations.length) {
    const s = sanitize(current, report.violations);
    current = s.text;
    removed = s.removed;
    if (!current.replace(/\s+/g, '').length || current.length < 20) { current = evidenceOnlySummary(runtime); status = 'failed'; }
  }
  const final = inspectAnswer({ text: current, citations, runtime, evidenceText });
  const notes = [...(runtime?.used ? runtime.notes : [])];
  if (!runtime?.used) notes.push(runtime?.wants ? 'No execution was recorded for this question, so this answer comes from the code only. It says what the code can do, not what happened.' : '');
  if (removed.length) notes.push(`Removed ${removed.length} statement${removed.length === 1 ? '' : 's'} that the evidence does not support.`);
  const replacedCount = report.violations.filter((v) => v.type === 'invalid_citation').length;
  if (replacedCount) notes.push(`Replaced ${replacedCount} location${replacedCount === 1 ? '' : 's'} that do not exist in the code with "(location not verified)".`);
  if (status === 'repaired') notes.push('The first draft contained unsupported statements. It was rewritten once and then passed the checks.');
  const unverified = final.warnings.find((w) => w.type === 'unverified_identifier');
  if (unverified) notes.push(`Not found in the evidence: ${unverified.text}. Check these names before relying on them.`);
  return {
    text: current,
    gate: { status, repairs, replaced: report.violations.filter((v) => v.type === 'invalid_citation').length, violations: first.violations.map((v) => ({ type: v.type, text: v.text.slice(0, 200), detail: v.detail })), removed: removed.length, warnings: final.warnings, language: { percent: final.language.percent, sentences: final.language.sentences, issues: final.language.issues.slice(0, 8) }, notes: notes.filter(Boolean) },
  };
}

/** The deterministic footer: written by code from the evidence, appended after the model's text. */
export function renderNotes(gate) {
  if (!gate?.notes?.length) return '';
  return `\n\n---\n**Evidence notes**\n${gate.notes.map((n) => `- ${n}`).join('\n')}`;
}
