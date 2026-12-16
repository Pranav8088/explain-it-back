// CLI side of investigate / fix / verify / data. Same modules as the server; nothing here needs an AI provider
// except `fix propose` without --edits.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ask } from '../src/llm.js';
import { redact, redactPrompt } from '../src/redact.js';
import { defaultTracePath, openTraceStore } from '../src/trace/open.js';
import { rankSuspects } from '../src/investigate/suspects.js';
import { createFixStore, parseFixProposal, readWindow } from '../src/investigate/fix.js';
import { detectTestCommand, runTests, verifyFix } from '../src/investigate/verify.js';
import { buildCase } from '../src/investigate/case.js';
import { buildReport, dataInventory, deleteData } from '../src/investigate/data.js';
import { PROPOSE_SYSTEM, buildProposalMessages } from '../src/investigate/propose.js';
import { llmFromEnv, llmProblem } from '../server/explain-server.js';
import { assertCliConsent } from './commands.js';

const DEFAULT_INDEX = '.explain/index.json';
const rootOf = (indexPath = DEFAULT_INDEX) => dirname(dirname(resolve(indexPath)));

function openTraces(indexPath) {
  const path = defaultTracePath(indexPath || DEFAULT_INDEX);
  if (!path || !existsSync(path)) throw new Error('No recorded traces here. Record one with: mikiwame trace -- node server.js (then use the app).');
  return openTraceStore({ path });
}

/** `mikiwame investigate [traceId]`: ranked suspects from a recording. Works with no AI and no network. */
export function cmdInvestigate({ id, indexPath, report }) {
  const traces = openTraces(indexPath);
  try {
    let tid = id;
    if (!tid) {
      const list = traces.list({ limit: 50 });
      const bad = list.find((t) => t.errors);
      tid = (bad || list[0])?.traceId;
      if (!tid) throw new Error('The trace store is empty. Record one with: mikiwame trace -- node server.js');
    }
    const t = traces.get(tid);
    if (!t) throw new Error(`No trace ${tid}.`);
    const a = rankSuspects(t);
    const verdict = buildCase({ trace: t }).verdict;
    const head = `Verdict (${verdict.confidence} confidence, ${verdict.label}): ${verdict.headline}`;
    if (report) return redact(`${head}\n\n${buildReport({ trace: t, analysis: a })}`);
    const out = [head, '', `Trace ${tid}: ${a.observed.spans} steps ran, ${a.observed.failedSpans} failed${a.observed.httpStatus != null ? `, HTTP ${a.observed.httpStatus}` : ''}. (observed)`, '', a.summary, ''];
    for (const s of a.suspects) out.push(`${s.rank}. ${s.name}${s.file ? `  ${s.file}${s.line ? `:${s.line}` : ''}` : ''}  [${s.role}]${s.stale ? '  (stale: file changed since recording)' : ''}`, ...s.reasons.map((r) => `     ${r}`));
    return redact(out.join('\n'));
  } finally { traces.close?.(); }
}

const confirmed = (yes, what) => { if (!yes) throw new Error(`${what} Re-run with --yes to confirm. Nothing was changed.`); };

/** `mikiwame fix list|show|propose|apply|rollback` */
export async function cmdFix({ sub = 'list', id, indexPath, edits, trace, problem, yes, force, askFn, log = console.log }) {
  const root = rootOf(indexPath);
  const store = createFixStore(root);
  if (sub === 'list') {
    const l = store.list();
    return l.length ? l.map((f) => `${f.id}  ${f.status}  ${f.source}  ${f.files.map((x) => x.file).join(', ')}${f.verification ? `  verified: ${f.verification.verdict}` : ''}`).join('\n') : 'No fixes yet.';
  }
  if (sub === 'show') return `${store.get(id).rationale ? `${store.get(id).rationale}\n\n` : ''}${store.get(id).diff}`;
  if (sub === 'apply') { confirmed(yes, 'Applying a fix changes your files.'); const f = store.apply(id, { confirm: true }); return `Applied ${f.id}. Undo with: mikiwame fix rollback ${f.id}`; }
  if (sub === 'rollback') { const f = store.rollback(id, { force: !!force }); return `Rolled back ${f.id}. Your files are as they were before the fix.`; }
  if (sub !== 'propose') throw new Error('Usage: mikiwame fix list|show <id>|propose|apply <id> --yes|rollback <id>');

  if (edits) { // a fix you wrote: no AI involved
    const j = JSON.parse(readFileSync(edits, 'utf8'));
    const f = store.propose({ edits: Array.isArray(j) ? j : j.edits, rationale: j.rationale || problem || '', source: 'manual' });
    return `Proposed ${f.id} (nothing changed yet).\n\n${f.diff}\n\nApply it: mikiwame fix apply ${f.id} --yes   |   Apply and run your tests: mikiwame verify ${f.id} --yes`;
  }
  let analysis = null; const want = [];
  if (trace) {
    const traces = openTraces(indexPath);
    try { const t = traces.get(trace); if (!t) throw new Error(`No trace ${trace}.`); analysis = rankSuspects(t); } finally { traces.close?.(); }
    for (const s of analysis.suspects.filter((x) => x.file).slice(0, 3)) want.push({ file: s.file, line: s.line || 1 });
  }
  if (!want.length) throw new Error('Give --trace <id> (see mikiwame investigate) or write the fix yourself with --edits <file.json>.');
  const windows = want.map((w) => readWindow(root, w.file, w.line, 30));
  const messages = buildProposalMessages({ problem, analysis, windows });
  let call = askFn;
  if (!call) {
    const llm = llmFromEnv();
    if (!llm || (!llm.apiKey && !llm.baseUrl)) throw new Error('No AI provider is configured. Write the fix yourself with --edits <file.json>, or set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL.');
    if (llmProblem(llm)) throw new Error(llmProblem(llm));
    assertCliConsent(llm, { dir: resolve(root, '.explain') });
    call = (a) => ask({ ...llm, ...redactPrompt(a), maxTokens: 2500 });
  }
  const parsed = parseFixProposal(await call({ system: PROPOSE_SYSTEM, messages }));
  if (!parsed.edits.length) return `The model did not propose a change: ${redact(parsed.rationale)}`;
  const f = store.propose({ ...parsed, source: 'ai', traceId: trace });
  log?.('');
  return `Proposed ${f.id} by an AI model: UNVERIFIED, nothing changed yet.\n\n${f.rationale ? `${f.rationale}\n\n` : ''}${f.diff}\n\nApply and run your tests: mikiwame verify ${f.id} --yes`;
}

/** `mikiwame verify <fix-id> --yes`: run tests, apply, run again; roll back on a regression. */
export async function cmdVerify({ id, indexPath, yes, keep, timeoutMs, run = runTests }) {
  const root = rootOf(indexPath);
  if (!id) { const c = detectTestCommand(root); return c ? `Tests: ${c.command} (${c.source}). Verify a fix with: mikiwame verify <fix-id> --yes` : 'No test script in package.json: nothing to verify with.'; }
  confirmed(yes, 'Verifying applies the fix and runs your project tests.');
  const r = await verifyFix({ root, store: createFixStore(root), id, confirm: true, keepOnRegression: !!keep, timeoutMs, run });
  return `${r.message}\n  before: ${r.before.ok ? 'pass' : 'FAIL'}${r.before.counts ? ` (${r.before.counts.passed} passed, ${r.before.counts.failed} failed)` : ''}\n  after:  ${r.after ? (r.after.ok ? 'pass' : 'FAIL') : 'not run'}${r.after?.counts ? ` (${r.after.counts.passed} passed, ${r.after.counts.failed} failed)` : ''}`;
}

/** `mikiwame data [export <file>|delete <what> --yes]` */
export function cmdData({ sub = 'status', what, indexPath, yes, out }) {
  const root = rootOf(indexPath);
  if (sub === 'status') {
    const i = dataInventory(root);
    return [`Stored in ${i.dir} (this computer only):`, ...i.items.map((x) => `  ${x.key.padEnd(10)} ${x.present ? `${(x.bytes / 1024).toFixed(1)} KB` : '—'.padEnd(8)}  ${x.what}`), '', i.note, 'Delete with: mikiwame data delete <traces|knowledge|index|consent|fixes|all> --yes'].join('\n');
  }
  if (sub === 'delete') { confirmed(yes, `Deleting ${what || 'data'} cannot be undone.`); const r = deleteData(root, what, { confirm: true }); return r.removed.length ? `Deleted: ${r.removed.join(', ')}` : 'Nothing to delete.'; }
  if (sub === 'export') {
    const md = cmdInvestigate({ id: what, indexPath, report: true });
    if (out) { writeFileSync(out, md); return `Wrote ${out} (redacted).`; }
    return md;
  }
  throw new Error('Usage: mikiwame data [status|export [--out file]|delete <what> --yes]');
}
