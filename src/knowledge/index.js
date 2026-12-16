// The knowledge engine: one object the CLI and the server use.
//
//   const engine = await openKnowledge({ dir: '.explain', root: '.' });
//   await engine.build();                                  // incremental; { full: true } rebuilds
//   const r = await engine.answer({ question, askFn });    // retrieve -> LLM -> validate -> remember
//   engine.feedback(r.answerId, 'confirm');                // promote to verified (if evidence checks out)
//
// Needs Node >= 22.5 (built-in node:sqlite). KnowledgeEngine.available() says whether it can run.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildKnowledge } from './build.js';
import { createHashEmbedder, embedderFromEnv } from './embed.js';
import { COMPACT_RULES, EVIDENCE_RULES, formatEvidence, NOTHING_FOUND } from './format.js';
import { Memory } from './memory.js';
import { detectMeta, report, statusReport } from './reports.js';
import { analyzeQuestion, retrieveEvidence } from './retrieve.js';
import { sqliteAvailable, unavailableReason } from './sqlite.js';
import { CodeStore, MemoryStore } from './store.js';
import { confidence, validateAnswer } from './validate.js';
import { createFlatVectorStore } from './vectors.js';
import { observationsFor, observe, screenMap } from './runtime.js';
import { classifyQuery } from '../harness/classify.js';

export { analyzeQuestion, detectMeta, formatEvidence, validateAnswer, confidence };
export const KNOWLEDGE_FILE = 'knowledge.db';
export const MEMORY_FILE = 'memory.db';

/**
 * How much evidence a model gets, and in which style. Small local models get a smaller, compact package.
 * EXPLAIN_CONTEXT_TOKENS overrides the budget; EXPLAIN_PROMPT_STYLE=compact|full overrides the style.
 */
export function contextProfile(llm = {}, env = process.env) {
  const local = !!llm?.baseUrl && /localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\.local\b/.test(llm.baseUrl);
  const budget = Number(env.EXPLAIN_CONTEXT_TOKENS) || (local ? 3000 : 8000);
  const style = env.EXPLAIN_PROMPT_STYLE === 'full' || env.EXPLAIN_PROMPT_STYLE === 'compact' ? env.EXPLAIN_PROMPT_STYLE : local || budget < 4000 ? 'compact' : 'full';
  return { budgetTokens: budget, style, maxTokens: local ? 900 : 1800, local };
}

export class KnowledgeEngine {
  static available() { return sqliteAvailable(); }
  static unavailableReason() { return unavailableReason(); }

  /** @param {{code: CodeStore, memory?: MemoryStore|null, embedder?: object|null, root?: string}} o */
  constructor({ code, memory = null, embedder = createHashEmbedder(), root = '.' }) {
    this.code = code;
    this.root = root;
    this.embedder = embedder;
    // Query-time embedding must use the same model the index was built with; otherwise skip vectors.
    const built = code.meta('embedder');
    this.queryEmbedder = embedder && (!built || built === embedder.id) && embedder.embedOne ? embedder : built?.startsWith('hash-') ? createHashEmbedder() : null;
    this.vectors = this.queryEmbedder ? createFlatVectorStore(code, { model: this.queryEmbedder.id }) : null;
    this.memory = memory ? new Memory(memory, code, this.queryEmbedder) : null;
  }

  async build(o = {}) {
    const stats = await buildKnowledge({ code: this.code, root: this.root, embedder: this.embedder, ...o });
    this.vectors?.invalidate();
    if (this.memory) stats.staleAnswers = this.memory.sweepStale();
    return stats;
  }

  retrieve({ question, element, pageUrl, lens, budgetTokens = 8000, usePrior = true } = {}) {
    const priorAnswers = usePrior && this.memory ? this.memory.similarVerified(question || '', { lens, element }) : [];
    const observations = element ? observationsFor(this, element) : [];
    return retrieveEvidence({ code: this.code, vectors: this.vectors, embedder: this.queryEmbedder }, { question, element, pageUrl, lens, budgetTokens, priorAnswers, observations });
  }

  prompt(pkg, { style = 'full' } = {}) {
    return { context: pkg.found ? formatEvidence(pkg, { style }) : NOTHING_FOUND, rules: style === 'compact' ? COMPACT_RULES : EVIDENCE_RULES };
  }

  /**
   * The whole pipeline. Never calls the model for questions about the knowledge itself or for a reusable verified answer.
   * @param {object} o
   * @param {(o:{system:string, messages:object[], maxTokens:number}) => Promise<string>} o.askFn
   * @param {(context:string) => string} [o.systemFor]  builds the system prompt from the evidence text (lens rules etc.)
   * @param {object[]} [o.messages]  conversation; the last user message is the question unless `question` is given
   * @param {ReturnType<import('../harness/index.js').createHarness>} [o.harness]  runtime evidence, controlled language and the validation gate
   * @param {string} [o.traceId]  pin the recorded execution the developer selected
   */
  async answer({ question, messages, element, pageUrl, lens = 'explain', askFn, systemFor, profile = contextProfile(), lastAnswerId, remember = true, fresh = false, model, harness, traceId } = {}) {
    question = question || [...(messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    const meta = detectMeta(question);
    if (meta) return { text: report(this, meta, { answerId: lastAnswerId }), sources: [], answerId: null, evidence: { kind: 'report', report: meta, deterministic: true } };
    // A question about what happened needs a fresh look at the recordings: a remembered static answer cannot answer it.
    const wantsRuntime = harness ? classifyQuery(question, { lens, element }).wantsRuntime : false;
    if (!fresh && !wantsRuntime && this.memory && lens !== 'quiz') {
      const hit = this.memory.findReusable({ question, lens, element });
      if (hit) {
        const a = hit.answer;
        return {
          text: a.text, answerId: a.id,
          sources: this.memory.store.evidence(a.id).filter((e) => e.role === 'item').slice(0, 12).map((e) => ({ file: e.file, line: e.start_line, name: e.entity_id.split('#').pop() })),
          evidence: { reused: { answerId: a.id, verifiedAt: a.verified_at, note: 'Verified answer reused: every piece of code it was based on is unchanged.' }, confidence: { level: a.confidence, score: a.confidence_score }, coverage: a.coverage, gaps: a.gaps, citations: a.citations, status: 'verified' },
        };
      }
    }
    const pkg = this.retrieve({ question, element, pageUrl, lens, budgetTokens: profile.budgetTokens });
    // Nothing in the code matched: say so, with the closest real names, instead of letting a model improvise a
    // generic answer. No AI call, no cost, nothing invented.
    if (!pkg.found) return { text: this.#notFound(question, pkg), sources: [], answerId: null, evidence: { kind: 'not-found', deterministic: true, gaps: pkg.gaps.slice(0, 5) }, pkg };
    const { context, rules } = this.prompt(pkg, { style: profile.style });
    const prepared = harness && lens !== 'quiz' ? harness.prepare({ question, items: pkg.items, element, lens, traceId }) : null;
    const fullContext = prepared?.context ? `${context}\n${prepared.context}` : context;
    const system = (systemFor ? systemFor(fullContext) : fullContext) + '\n\n' + rules + (prepared ? `\n\n${prepared.rules}` : '');
    const convo = messages?.length ? messages : [{ role: 'user', content: question }];
    let text; let gate = null; let verdict = null; let harnessLog;
    if (prepared) {
      // One answer inside the harness: the model call (single-shot, or the bounded tool loop), the self-check and the final
      // gate (citations, runtime claims, credentials) all run before anything is shown.
      const citations = (t) => validateAnswer(pkg, t, this.code).citations;
      const evidenceText = `${fullContext}\n${question}`;
      const f = typeof harness.respond === 'function'
        ? await harness.respond({ prepared, askFn, system, messages: convo, maxTokens: profile.maxTokens, citations, evidenceText })
        : await harness.finish({ text: await askFn({ system, messages: convo, maxTokens: profile.maxTokens }), runtime: prepared.runtime, askFn, system, messages: convo, maxTokens: profile.maxTokens, citations, evidenceText });
      text = f.text; gate = f.gate; verdict = f.verdict; harnessLog = f.harness;
    } else {
      text = await askFn({ system, messages: convo, maxTokens: profile.maxTokens });
    }
    const runtimeUsed = !!prepared?.runtime.used;
    const validation = validateAnswer(pkg, text, this.code);
    const conf = confidence(pkg, validation);
    if (gate && gate.status !== 'passed') {
      conf.score = Math.min(conf.score, 0.6);
      conf.level = conf.score >= 0.5 ? 'medium' : 'low';
      conf.reasons.push(gate.status === 'failed' ? 'the answer could not be checked and was replaced' : `the validation gate ${gate.status === 'repaired' ? 'repaired' : 'removed'} unsupported statements`);
    }
    let answerId = null;
    // An answer that leaned on a recording is about one run: it is never stored as reusable knowledge.
    if (remember && this.memory && pkg.found && lens !== 'quiz' && !runtimeUsed) {
      try { answerId = this.memory.record({ question, lens, element, pkg, text, validation, confidence: conf, model }); } catch { /* memory is best effort: never fail an answer over it */ }
    }
    return {
      text,
      answerId,
      sources: pkg.items.slice(0, 20).map((i) => ({ file: i.file, line: i.start, name: i.qname })).concat(pkg.docs.slice(0, 4).map((d) => ({ file: d.file, line: d.start, name: d.heading }))),
      evidence: {
        status: answerId ? 'unverified' : null,
        confidence: conf,
        coverage: pkg.coverage && { complete: pkg.coverage.complete, score: pkg.coverage.score, stages: pkg.coverage.stages.map((s) => ({ stage: s.stage, label: s.label, status: s.status, note: s.note })) },
        gaps: pkg.gaps.slice(0, 15),
        citations: { status: validation.status, valid: validation.valid, outside: validation.outside, invalid: validation.invalid, list: validation.citations.slice(0, 20).map((c) => ({ text: c.text, status: c.status, reason: c.reason || null })) },
        generation: pkg.generation,
        tokens: pkg.tokens,
        gate,
        ...(verdict ? { verdict } : {}),
        ...(harnessLog?.length ? { harness: harnessLog } : {}),
        recording: prepared ? (runtimeUsed ? { used: true, trace: prepared.runtime.trace, refs: prepared.runtime.refs.slice(0, 40), states: prepared.runtime.states.slice(0, 30).map((s) => ({ name: s.name, file: s.file, line: s.line, state: s.state, ref: s.ref || null })) } : { used: false, reason: prepared.runtime.reason }) : undefined,
      },
      pkg,
      system,
    };
  }

  /** Stores a recorded click (requests the running app made), matched to routes. */
  observe(o) { return observe(this, o); }
  /** Every interactive element of a screen against the code graph. */
  screenMap(o) { return screenMap(this, o); }
  /** The answer when no code matched: what was searched, the nearest real names, and how to ask better. */
  #notFound(question, pkg) {
    const terms = (pkg.analysis?.terms || []).slice(0, 6);
    const near = [];
    const seen = new Set();
    for (const h of this.code.fts(terms, 30)) {
      const e = this.code.entity(h.entity_id);
      if (!e || seen.has(e.qname) || ['directory', 'repository'].includes(e.kind)) continue;
      seen.add(e.qname);
      near.push(`\`${e.qname}\` (${e.file}:${e.start_line ?? 1})`);
      if (near.length >= 5) break;
    }
    return [
      `I couldn't find code in this repository that answers "${String(question).slice(0, 120)}", so I won't guess.`,
      terms.length ? `Searched for: ${terms.map((t) => `\`${t}\``).join(', ')}.` : '',
      near.length ? `Closest matches in the code:\n${near.map((n) => `- ${n}`).join('\n')}` : 'Nothing in the index is even close.',
      'To get a precise answer: select the element on screen with the target button, or name a function, file or route (for example "how does `createOrder` work?" or "what calls POST /api/orders?"). If the code changed recently, re-run `mikiwame index`.',
    ].filter(Boolean).join('\n\n');
  }

  feedback(answerId, verdict, o) { if (!this.memory) throw new Error('Question memory is off.'); return this.memory.feedback(Number(answerId), verdict, o); }
  report(kind, o) { return report(this, kind, o); }
  status() { return statusReport(this); }
  close() { this.code.close(); this.memory?.store.close(); }
}

/**
 * Opens (creating if needed) the knowledge engine for a repository.
 * @param {{dir?: string, root?: string, memory?: boolean, embedder?: object, codePath?: string, memoryPath?: string}} o
 */
export function openKnowledge({ dir = '.explain', root = '.', memory = true, embedder, codePath, memoryPath } = {}) {
  if (!sqliteAvailable()) throw new Error(unavailableReason());
  const base = resolve(dir);
  if (!codePath || !memoryPath) mkdirSync(base, { recursive: true });
  const code = new CodeStore(codePath || join(base, KNOWLEDGE_FILE));
  const mem = memory ? new MemoryStore(memoryPath || join(base, MEMORY_FILE)) : null;
  let emb = embedder;
  if (emb === undefined) { try { emb = embedderFromEnv(); } catch { emb = createHashEmbedder(); } }
  return new KnowledgeEngine({ code, memory: mem, embedder: emb, root });
}

/** Is there a knowledge graph next to this index? */
export const hasKnowledge = (dir) => existsSync(join(resolve(dir), KNOWLEDGE_FILE));
