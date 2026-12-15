// What Explain It Back keeps on disk, how to export an investigation, and how to delete it all.
// Everything lives in <project>/.explain. Nothing is kept anywhere else and nothing is uploaded.
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../redact.js';

const ITEMS = [
  { key: 'traces', files: ['traces.db', 'traces.db-wal', 'traces.db-shm'], what: 'Recorded executions: function names, file and line, timings, request paths (no bodies, headers or typed values).' },
  { key: 'knowledge', files: ['knowledge.db', 'knowledge.db-wal', 'knowledge.db-shm'], what: 'The knowledge graph built from your code and docs (rebuildable with `explain index`).' },
  { key: 'index', files: ['index.json', 'graph.json'], what: 'The code index: file paths, function names, call edges.' },
  { key: 'consent', files: ['consent.json'], what: 'Which AI providers you allowed to receive project data.' },
  { key: 'fixes', files: ['fixes', 'backups'], what: 'Fix proposals and the original files saved before a fix was applied. Deleting these removes the ability to roll back.' },
];

function sizeOf(p) {
  try {
    const s = statSync(p);
    if (!s.isDirectory()) return s.size;
    return readdirSync(p).reduce((a, n) => a + sizeOf(join(p, n)), 0);
  } catch { return 0; }
}

export function dataInventory(root) {
  const dir = join(root, '.explain');
  return {
    dir,
    items: ITEMS.map((it) => ({ key: it.key, what: it.what, bytes: it.files.reduce((a, f) => a + sizeOf(join(dir, f)), 0), present: it.files.some((f) => existsSync(join(dir, f))) })),
    note: 'Stored on this computer only. Exports and logs are redacted; the files above are not uploaded anywhere.',
  };
}

/** Deletes one kind of stored data (or "all", which keeps only the developer token so the running server is not locked out). */
export function deleteData(root, what, { confirm } = {}) {
  if (confirm !== true) throw Object.assign(new Error('Deleting data needs explicit confirmation (confirm: true). Nothing was deleted.'), { status: 400, code: 'confirm' });
  const keys = what === 'all' ? ITEMS.map((i) => i.key) : [what];
  const dir = join(root, '.explain');
  const removed = [];
  for (const key of keys) {
    const it = ITEMS.find((i) => i.key === key);
    if (!it) throw Object.assign(new Error(`Unknown data kind "${what}". Use one of: ${ITEMS.map((i) => i.key).join(', ')}, all.`), { status: 400, code: 'bad_kind' });
    for (const f of it.files) {
      const p = join(dir, f);
      if (existsSync(p)) { rmSync(p, { recursive: true, force: true }); removed.push(f); }
    }
  }
  return { removed, kept: what === 'all' ? ['dev-token'] : [] };
}

const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

/** A markdown report of one investigation: what was observed, what is inferred, the fix and its verification. Redacted. */
export function buildReport({ trace, analysis, fix }) {
  const L = [];
  L.push('# Investigation report', '');
  if (trace) {
    L.push(`**Recording** \`${trace.traceId}\` — ${trace.name || 'trace'} — ${trace.spans ?? trace.spansFlat?.length ?? '?'} steps, ${ms(trace.durMs || 0)}${trace.errors ? `, ${trace.errors} failed` : ''}`, '');
  }
  if (analysis) {
    L.push('## What was observed', '');
    L.push(`- ${analysis.observed?.spans ?? 0} steps ran; ${analysis.observed?.failedSpans ?? 0} failed.`);
    if (analysis.observed?.httpStatus != null) L.push(`- HTTP status ${analysis.observed.httpStatus}.`);
    L.push('', '## What is inferred', '', analysis.summary, '');
    for (const s of analysis.suspects || []) L.push(`${s.rank}. **${s.name}** ${s.file ? `\`${s.file}${s.line ? `:${s.line}` : ''}\`` : ''} (${s.role}) — ${s.reasons.join(' ')}`);
    L.push('');
  }
  if (fix) {
    L.push('## Proposed fix', '', `Status: ${fix.status}${fix.source === 'ai' ? ' (proposed by an AI model; unverified until tests run)' : ''}`, '');
    if (fix.rationale) L.push(fix.rationale, '');
    L.push('```diff', fix.diff || '', '```', '');
    if (fix.verification) L.push('## Verification', '', fix.verification.message, '', `Before: ${fix.verification.before?.ok ? 'pass' : 'fail'} · After: ${fix.verification.after?.ok ? 'pass' : 'fail'}`, '');
  }
  L.push('---', 'Observed = recorded as it ran. Inferred = a judgement from what was observed. Anything not listed here was not checked.');
  return redact(L.join('\n'));
}
