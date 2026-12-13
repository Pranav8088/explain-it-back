// The question knowledge graph: what was asked, what evidence answered it, and whether that answer can be trusted.
//
// An answer is pinned to the CONTENT HASHES of the code and docs it was based on (and to the relationships it
// used), not to a generation number or a vector. So:
//   - a verified answer is reused only while every pinned hash is still current (same code, same relationships);
//   - once any of that code changes, moves or disappears the answer becomes "stale" and is never served again;
//   - a branch or repository whose code differs cannot reuse it, however similar the question sounds.
// New answers start "unverified". Promotion to "verified" needs a developer's confirmation AND valid citations AND
// fresh evidence. Unverified, rejected and stale answers are never reused.
import { cosine, dequantize, quantize } from './embed.js';
import { conceptOf, queryTerms } from './util.js';
import { labelOf } from './provenance.js';

const FILLER = /^(please|can you|could you|tell me|explain|show me|i want to know|i'd like to know|help me understand)\s+/i;

export function normalizeQuestion(text) {
  let t = String(text || '').toLowerCase().replace(/[`"'“”?!.,;:()]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) t = t.replace(FILLER, '');
  return t.split(' ').map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)).join(' ');
}

/** What identifies the screen element a question was about (so "explain this" on two buttons are two questions). */
export function elementKeyOf(element) {
  if (!element) return '';
  if (element.testId) return String(element.testId).trim().toLowerCase().slice(0, 80);
  if (element.id) return String(element.id).trim().toLowerCase().slice(0, 80);
  const label = String(element.ariaLabel || element.name || element.placeholder || element.text || element.href || '').trim().toLowerCase();
  if (!label) return '';
  const kind = String(element.role || element.tag || '').trim().toLowerCase();
  const ctx = String(element.form?.id || element.form?.ariaLabel || element.form?.name || element.near?.[0] || '').trim().toLowerCase();
  return [kind, ctx, label].filter(Boolean).join('|').slice(0, 120);
}

export const questionKey = ({ normalized, lens, elementKey }) => `${lens || 'explain'}|${elementKey || ''}|${normalized}`;

export class Memory {
  /**
   * @param {import('./store.js').MemoryStore} store
   * @param {import('./store.js').CodeStore} code
   */
  constructor(store, code, embedder) {
    this.store = store;
    this.code = code;
    this.embedder = embedder?.embedOne ? embedder : null;
  }

  describe({ question, lens, element }) {
    const normalized = normalizeQuestion(question);
    const elementKey = elementKeyOf(element);
    return { text: String(question || '').slice(0, 2000), normalized, lens: lens || 'explain', elementKey, key: questionKey({ normalized, lens, elementKey }) };
  }

  /** Stores the question, the answer (unverified) and the evidence it was based on. @returns answer id */
  record({ question, lens, element, pkg, text, validation, confidence, model }) {
    const q = this.describe({ question, lens, element });
    return this.store.transaction(() => {
      const questionId = this.store.upsertQuestion({ ...q, intent: pkg.intent, repoId: pkg.repoId });
      const answerId = this.store.insertAnswer({
        questionId, repoId: pkg.repoId, generation: pkg.generation, gitHead: this.code.generation(pkg.generation)?.git_head || null, text,
        citationStatus: validation?.status || 'none', confidence: confidence?.level || null, confidenceScore: confidence?.score ?? null,
        coverage: pkg.coverage ? { complete: pkg.coverage.complete, score: pkg.coverage.score, stages: pkg.coverage.stages.map((s) => ({ stage: s.stage, label: s.label, status: s.status, note: s.note, evidence: s.evidence })) } : null,
        gaps: pkg.gaps, citations: validation ? { status: validation.status, valid: validation.valid, outside: validation.outside, invalid: validation.invalid, list: validation.citations.slice(0, 40) } : null, model,
      });
      const rows = [];
      for (const it of pkg.items) rows.push({ role: 'item', entity_id: it.id, ref: it.ref, file: it.file, start_line: it.start, end_line: it.end, content_hash: this.code.entity(it.id)?.content_hash || it.contentHash });
      for (const d of pkg.docs) rows.push({ role: 'doc', entity_id: d.id, ref: d.ref, file: d.file, start_line: d.start, end_line: d.end, content_hash: d.contentHash });
      for (const f of pkg.flow) if (f.status === 'resolved' && f.srcId && f.dstId) rows.push({ role: 'edge', ref: `${f.srcId}|${f.type}|${f.dstId}|${f.label}` });
      for (const c of validation?.citations || []) if (c.status === 'valid' && c.file) rows.push({ role: 'cited', file: c.file, start_line: c.line, end_line: c.end });
      this.store.addEvidence(answerId, rows);
      const concepts = [...new Set([...(pkg.analysis?.concepts || []), ...queryTerms(question).map(conceptOf).filter(Boolean)])].map((c) => ({ concept: c }));
      for (const it of pkg.items.slice(0, 12)) concepts.push({ concept: it.qname || it.name, entity_id: it.id });
      this.store.addConcepts(questionId, concepts);
      if (this.embedder) this.store.setQuestionVector(questionId, this.embedder.id, quantize(this.embedder.embedOne(q.normalized)));
      return answerId;
    });
  }

  /** Is every piece of evidence this answer was based on still exactly as it was? */
  freshness(answerId) {
    const a = this.store.answer(answerId);
    if (!a) return { fresh: false, reasons: ['no such answer'] };
    const reasons = [];
    const repo = this.code.meta('repo_id');
    if (a.repo_id && repo && a.repo_id !== repo) reasons.push('answered for a different repository');
    const edgeKeys = new Set();
    for (const ev of this.store.evidence(answerId)) {
      if (ev.role === 'item' || ev.role === 'doc') {
        const now = this.code.entity(ev.entity_id);
        if (!now) reasons.push(`${ev.file}:${ev.start_line} (${ev.entity_id.split('#').pop()}) no longer exists`);
        else if (ev.content_hash && now.content_hash !== ev.content_hash) reasons.push(`${now.file}:${now.start_line} ${now.qname} changed`);
      } else if (ev.role === 'edge') edgeKeys.add(ev.ref);
    }
    for (const key of edgeKeys) {
      const [src, type, dst, label] = key.split('|');
      const still = this.code.edgesFrom(src, [type]).find((e) => e.dst === dst && e.status === 'resolved' && labelOf(e.provenance) === label);
      if (!still) reasons.push(`relationship ${src.split('#').pop()} ${type} ${dst.split('#').pop()} changed`);
    }
    return { fresh: reasons.length === 0, reasons: [...new Set(reasons)].slice(0, 10) };
  }

  /** A verified answer to the same question (same lens, same element) whose evidence is unchanged, or null. */
  findReusable({ question, lens, element }) {
    const q = this.store.questionByKey(this.describe({ question, lens, element }).key);
    if (!q) return null;
    const a = this.store.latestAnswer(q.id, ['verified']);
    if (!a) return null;
    const f = this.freshness(a.id);
    if (!f.fresh) { this.store.setStatus(a.id, 'stale', { reason: f.reasons.join('; ') }); return null; }
    this.store.upsertQuestion({ ...this.describe({ question, lens, element }) });
    return { answer: a, question: q };
  }

  /** Verified, still-fresh answers to similar (not identical) questions: offered to the model as prior knowledge. */
  similarVerified(question, { lens, element, k = 2, min = 0.8 } = {}) {
    if (!this.embedder) return [];
    const me = this.describe({ question, lens, element });
    const qv = this.embedder.embedOne(me.normalized);
    const scored = this.store.questionVectors(this.embedder.id).map((r) => ({ id: r.question_id, score: cosine(qv, dequantize(r.vec)) })).filter((r) => r.score >= min).sort((a, b) => b.score - a.score);
    const out = [];
    for (const s of scored) {
      if (out.length >= k) break;
      const q = this.store.question(s.id);
      if (!q || q.key === me.key) continue;
      const a = this.store.latestAnswer(q.id, ['verified']);
      if (!a || !this.freshness(a.id).fresh) continue;
      out.push({ answerId: a.id, question: q.text, text: a.text.slice(0, 2500), verifiedAt: a.verified_at, similarity: Number(s.score.toFixed(2)), entities: this.store.evidence(a.id).filter((e) => e.role === 'item').map((e) => e.entity_id) });
    }
    return out;
  }

  /**
   * A developer's verdict. "confirm" promotes to verified only if the citations check out and the evidence is current.
   * @returns {{status: string, ok: boolean, reason?: string}}
   */
  feedback(answerId, verdict, { by = null } = {}) {
    const a = this.store.answer(answerId);
    if (!a) return { ok: false, status: null, reason: 'No such answer.' };
    if (verdict === 'reject') { this.store.setStatus(answerId, 'rejected', { reason: 'rejected by a developer', by }); return { ok: true, status: 'rejected' }; }
    if (verdict !== 'confirm') return { ok: false, status: a.status, reason: 'Verdict must be "confirm" or "reject".' };
    const f = this.freshness(answerId);
    if (!f.fresh) { this.store.setStatus(answerId, 'stale', { reason: f.reasons.join('; ') }); return { ok: false, status: 'stale', reason: `The code changed since this answer was given: ${f.reasons.join('; ')}. Ask again.` }; }
    if (a.citation_status !== 'valid') return { ok: false, status: a.status, reason: a.citation_status === 'none' ? 'The answer cites no code, so its claims cannot be checked against the evidence.' : `Some citations do not point at the evidence (${a.citations?.invalid || 0} invalid, ${a.citations?.outside || 0} outside). Not promoted.` };
    this.store.setStatus(answerId, 'verified', { by });
    return { ok: true, status: 'verified' };
  }

  /** After a new generation: answers whose evidence changed become stale. @returns number marked */
  sweepStale() {
    let n = 0;
    for (const a of this.store.answersWithStatus(['verified', 'unverified'])) {
      const f = this.freshness(a.id);
      if (!f.fresh) { this.store.setStatus(a.id, 'stale', { reason: f.reasons.join('; ') }); n++; }
    }
    return n;
  }
}
