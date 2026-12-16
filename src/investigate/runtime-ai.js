// The AI side of runtime analysis. Everything here is a pure decision or a piece of text; nothing here runs code.
// Safety boundary: at runtime only OBSERVATION may be adjusted automatically (capture level, sampling, logpoints that
// read values and never pause). Behaviour and code are never changed here: a change is a proposal that goes through
// the fix propose / apply / verify flow with the developer's approval.
import { LEVELS, isSensitiveKey } from '../trace/redact.js';
import { escapeTags } from '../escape.js';
import { flowForModel } from './flow.js';
import { analyzeSpansJs } from '../engine/runtime.js';

export const MAX_LOGPOINTS = 5;
const MAX_AUTO_LEVEL = 'detailed'; // `values` is a developer's explicit choice, never an automatic one

const inProject = (f) => typeof f === 'string' && f && !/(^|[\\/])node_modules([\\/]|$)/.test(f) && !/^([a-zA-Z]:|[\\/]|node:|file:)/.test(f) && !f.split(/[\\/]/).includes('..');

/**
 * Decide how to observe more closely. Pure. Raises the capture level only when a suspect function exists, never lowers it,
 * and picks at most MAX_LOGPOINTS locations inside the project.
 * @param {{methods?: object[], anomalies?: object[]}} analysis
 * @param {{level?: string, sampleRate?: number, names?: Record<string, string[]>}} [o]  names: key -> local variable names worth reading
 */
export function adaptiveCapture(analysis, { level = 'basic', sampleRate = 1, names = {} } = {}) {
  const current = LEVELS.includes(level) ? level : 'basic';
  const methods = new Map((analysis?.methods || []).map((m) => [m.key, m]));
  const logpoints = []; const seen = new Set();
  for (const a of analysis?.anomalies || []) {
    if (a.kind !== 'error' && a.kind !== 'slow' && a.kind !== 'outlier') continue;
    const m = methods.get(a.key);
    if (!m || !inProject(m.file) || !Number.isInteger(m.line) || m.line < 1) continue;
    const id = `${m.file}:${m.line}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const capture = (names[a.key] || []).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && !isSensitiveKey(n)).slice(0, 8);
    logpoints.push({ file: m.file, line: m.line, capture });
    if (logpoints.length >= MAX_LOGPOINTS) break;
  }
  const raise = logpoints.length > 0 && LEVELS.indexOf(current) < LEVELS.indexOf(MAX_AUTO_LEVEL);
  return { level: raise ? MAX_AUTO_LEVEL : current, sampleRate: logpoints.length ? 1 : sampleRate, logpoints };
}

/**
 * Likely causes, best first. `observed` = a recorded fact; `inferred` = a conclusion from facts, to be checked.
 * @returns {{key: string, label: 'observed'|'inferred', reason: string, score: number}[]}
 */
export function suspectsFromAnalysis(analysis, diff) {
  const out = new Map();
  const add = (key, label, reason, score) => {
    const cur = out.get(key);
    if (cur) { cur.score += score; if (label === 'observed') cur.label = 'observed'; if (!cur.reason.includes(reason)) cur.reason += `; ${reason}`; } else out.set(key, { key, label, reason, score });
  };
  for (const a of analysis?.anomalies || []) {
    if (a.kind === 'orphan') continue;
    add(a.key, a.kind === 'outlier' ? 'inferred' : 'observed', a.reason, a.kind === 'error' ? 3 + a.score : 1 + a.score);
  }
  const total = analysis?.stats?.rootMs || 0;
  for (const k of analysis?.hot || []) {
    const m = (analysis.methods || []).find((x) => x.key === k);
    if (m && total > 0 && m.selfMs / total >= 0.3) add(k, 'observed', `${m.selfMs} ms of its own time in this run`, 0.5 + m.selfMs / total);
  }
  for (const s of diff?.slower || []) add(s.key, 'observed', `${s.ratio}x slower than the earlier run (${s.baseMs} to ${s.otherMs} ms)`, 1 + Math.min(2, s.ratio / 5));
  for (const e of diff?.newErrors || []) add(e.key, 'observed', `fails now with ${typeof e.error === 'string' ? e.error : e.error?.name || 'Error'}, did not before`, 4);
  for (const k of diff?.added || []) add(k, 'inferred', 'runs now and did not in the earlier run', 0.5);
  for (const k of diff?.missing || []) add(k, 'inferred', 'ran before and did not run now', 0.5);
  for (const c of diff?.statusChanges || []) add(c.key, 'observed', `status changed from ${c.base} to ${c.other}`, 2);
  return [...out.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).map((s) => ({ ...s, score: Math.round(s.score * 100) / 100 }));
}

/** The question to the model about one run. Layered answer, labelled by how each claim is known. */
export function explainRunPrompt({ analysis, diff, flow } = {}) {
  const e = (s) => escapeTags(String(s ?? ''));
  const lines = ['Explain this recorded run to the developer. Use only the evidence below.', ''];
  if (analysis) {
    lines.push('<run_analysis>', `spans=${analysis.stats?.spans ?? 0} errors=${analysis.stats?.errors ?? 0} total=${analysis.stats?.rootMs ?? 0} ms`);
    for (const k of (analysis.hot || []).slice(0, 5)) { const m = (analysis.methods || []).find((x) => x.key === k); if (m) lines.push(e(`hot: ${m.key} calls=${m.calls} self=${m.selfMs} ms total=${m.totalMs} ms errors=${m.errors}`)); }
    for (const a of (analysis.anomalies || []).slice(0, 8)) lines.push(e(`anomaly(${a.kind}): ${a.key} - ${a.reason}`));
    lines.push('</run_analysis>');
  }
  const sus = suspectsFromAnalysis(analysis, diff).slice(0, 5);
  if (sus.length) lines.push('<suspects>', ...sus.map((s, i) => e(`${i + 1}. [${s.label}] ${s.key} - ${s.reason}`)), '</suspects>');
  if (diff) lines.push('<diff_vs_previous>', e(`added=${(diff.added || []).length} missing=${(diff.missing || []).length} slower=${(diff.slower || []).length} new_errors=${(diff.newErrors || []).length} status_changes=${(diff.statusChanges || []).length}`), '</diff_vs_previous>');
  if (flow) lines.push(typeof flow === 'string' ? e(flow) : flowForModel(flow, { escape: escapeTags }));
  lines.push('',
    'Answer in four layers, each with a short heading:',
    '1. Simple explanation: what happened, in plain words for someone who does not know the code.',
    '2. How it ran: the order of steps and where the time went.',
    '3. Technical details: functions, files and lines, errors and timings.',
    '4. Why, and what to change: the most likely cause and a suggested change. A change is only a suggestion for the developer to review; do not say it was made.',
    'Label every claim [runtime] (shown by the recording), [code] (shown by the source code) or [inferred] (your conclusion; say what would confirm it). If the evidence does not show something, say "not observed".');
  return lines.join('\n');
}

/**
 * The observation hint sent back to a traced process with its delivery answer: "look closer at these functions".
 * Built from the recording the batch belongs to. OBSERVATION ONLY: a higher capture level (never `values`) and at most
 * MAX_LOGPOINTS logpoints that read variable shapes and never pause. It cannot change what the app does.
 * @param {{get: (id: string) => object|null}} store  the trace store
 * @param {object[]} events  the batch that was just stored
 * @returns {{level: string, logpoints: {file: string, line: number, capture: string[]}[]} | null}  null when nothing looks wrong
 */
export function controlForBatch(store, events) {
  const ids = [...new Set((Array.isArray(events) ? events : []).filter((e) => e?.type === 'span' && typeof e.traceId === 'string').map((e) => e.traceId))].slice(0, 3);
  const logpoints = []; const seen = new Set();
  for (const id of ids) {
    let trace = null;
    try { trace = store.get(id); } catch { /* a bad id is simply not analysed */ }
    if (!trace?.spansFlat?.length) continue;
    const d = adaptiveCapture(analyzeSpansJs(trace.spansFlat), { level: 'basic' });
    for (const lp of d.logpoints) { const k = `${lp.file}:${lp.line}`; if (!seen.has(k) && logpoints.length < MAX_LOGPOINTS) { seen.add(k); logpoints.push(lp); } }
  }
  return logpoints.length ? { level: MAX_AUTO_LEVEL, logpoints } : null;
}

/**
 * What a traced process accepts from a hint, whoever sent it (the process re-checks; it never trusts the server's checks).
 * Returns the safe subset: a level no higher than `detailed`, and logpoints that are project-relative files with a valid line.
 */
export function acceptControl(hint, { activeLogpoints = 0 } = {}) {
  if (!hint || typeof hint !== 'object') return null;
  const level = LEVELS.includes(hint.level) && LEVELS.indexOf(hint.level) <= LEVELS.indexOf(MAX_AUTO_LEVEL) ? hint.level : null;
  const logpoints = [];
  for (const lp of Array.isArray(hint.logpoints) ? hint.logpoints : []) {
    if (activeLogpoints + logpoints.length >= MAX_LOGPOINTS) break;
    if (!inProject(lp?.file) || !Number.isInteger(lp.line) || lp.line < 1 || lp.line > 10_000_000) continue;
    logpoints.push({ file: lp.file.replace(/\\/g, '/'), line: lp.line, capture: (Array.isArray(lp.capture) ? lp.capture : []).filter((n) => typeof n === 'string' && /^[A-Za-z_$][\w$]*$/.test(n) && !isSensitiveKey(n)).slice(0, 8) });
  }
  return level || logpoints.length ? { level, logpoints } : null;
}
