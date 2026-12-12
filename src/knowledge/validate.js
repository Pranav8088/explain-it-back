// Checks an answer against the evidence it was given, and computes confidence WITHOUT asking the model.
//   citation statuses: valid (inside an evidence item or doc), outside_evidence (real code, but not in the package),
//                      invalid (no such file, or the line does not exist)
//   confidence: coverage of the flow, certainty of the relationships used, citation validity.

const CITE = /(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,6}):(\d+)(?:\s*[-–]\s*(\d+))?/g;
const REF = /\[(E|D)(\d+)\]/g;

export function extractCitations(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(CITE)) {
    const key = `${m[1]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'path', file: m[1], line: Number(m[2]), end: m[3] ? Number(m[3]) : Number(m[2]), text: m[0] });
  }
  for (const m of String(text || '').matchAll(REF)) {
    const key = `${m[1]}${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'ref', ref: key, text: m[0] });
  }
  return out;
}

/**
 * @param {object} pkg   evidence package
 * @param {string} text  the answer
 * @param {import('./store.js').CodeStore} [code]  to tell "real code outside the package" from "invented"
 */
export function validateAnswer(pkg, text, code) {
  const ranges = [...pkg.items.map((i) => ({ ref: i.ref, file: i.file, start: i.start, end: i.end })), ...pkg.docs.map((d) => ({ ref: d.ref, file: d.file, start: d.start, end: d.end })), ...(pkg.located?.matches || []).map((m) => ({ ref: null, file: m.file, start: m.line, end: m.line }))];
  const results = [];
  for (const c of extractCitations(text)) {
    if (c.kind === 'ref') {
      const hit = ranges.find((r) => r.ref === c.ref);
      results.push({ ...c, status: hit ? 'valid' : 'invalid', reason: hit ? null : 'no such evidence item' });
      continue;
    }
    const sameFile = ranges.filter((r) => r.file === c.file || r.file.endsWith('/' + c.file));
    const inRange = sameFile.find((r) => c.line >= r.start - 2 && c.line <= r.end + 2);
    if (inRange) { results.push({ ...c, file: inRange.file, status: 'valid', ref: inRange.ref }); continue; }
    const fileRow = code?.file(c.file) || (sameFile[0] && code?.file(sameFile[0].file));
    if (fileRow && c.line <= fileRow.lines) results.push({ ...c, status: 'outside_evidence', reason: 'real code, but not part of the evidence the answer was based on' });
    else if (fileRow) results.push({ ...c, status: 'invalid', reason: `${c.file} has only ${fileRow.lines} lines` });
    else results.push({ ...c, status: sameFile.length ? 'outside_evidence' : 'invalid', reason: sameFile.length ? 'line outside the evidence shown' : 'file not in the evidence or the index' });
  }
  const n = (s) => results.filter((r) => r.status === s).length;
  const status = !results.length ? 'none' : n('valid') === results.length ? 'valid' : n('invalid') === results.length ? 'invalid' : 'partial';
  const claimsGap = /\b(not found|could not (find|resolve)|unresolved|not in the (evidence|code)|missing|unknown|no .* (found|detected))\b/i.test(text);
  return { status, total: results.length, valid: n('valid'), outside: n('outside_evidence'), invalid: n('invalid'), citations: results, mentionsGaps: claimsGap };
}

/** Deterministic confidence: never self-reported by the model. */
export function confidence(pkg, validation) {
  if (!pkg.items.length) return { level: 'low', score: 0, reasons: ['no matching code was found'] };
  const reasons = [];
  const used = pkg.flow.filter((f) => f.type !== 'CONTAINS');
  const verified = used.filter((f) => f.label === 'verified').length;
  const edgeScore = used.length ? verified / used.length : pkg.items.some((i) => i.origin === 'element' || i.origin === 'seed') ? 0.7 : 0.4;
  if (used.length) reasons.push(`${verified}/${used.length} relationships verified`);
  const cov = pkg.coverage ? pkg.coverage.score : 1;
  if (pkg.coverage) reasons.push(`${Math.round(cov * 100)}% of the applicable flow stages found`);
  const cite = !validation ? 0.7 : validation.status === 'valid' ? 1 : validation.status === 'none' ? 0.5 : validation.status === 'partial' ? 0.55 : 0.1;
  if (validation) reasons.push(validation.total ? `${validation.valid}/${validation.total} citations inside the evidence` : 'no citations');
  const gapPenalty = Math.min(0.3, pkg.gaps.filter((g) => g.type === 'edge' || g.type === 'stage').length * 0.05);
  let score = Math.max(0, Math.min(1, 0.4 * edgeScore + 0.3 * cov + 0.3 * cite - gapPenalty));
  // A citation that points at nothing real is a fabricated claim: the answer cannot be "high" confidence.
  if (validation?.invalid) { score = Math.min(score, 0.6); reasons.push(`${validation.invalid} citation(s) point at code that does not exist`); }
  if (pkg.coverage && !pkg.coverage.complete) score = Math.min(score, 0.74);
  return { level: score >= 0.75 ? 'high' : score >= 0.5 ? 'medium' : 'low', score: Number(score.toFixed(2)), reasons };
}
