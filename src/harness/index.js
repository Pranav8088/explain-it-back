// The harness: one orchestration around any model, in front of any retriever.
//   evidence engine  (what happened, what the code says)   classify -> static retrieval (the knowledge engine) ->
//                    runtime evidence from recorded traces -> four-state comparison
//   controlled language (how to say it)                    LANGUAGE_RULES in the prompt, lintLanguage on the output
//   validation gate  (what may be shown)                    citations, runtime claims, secrets, repair once, remove, notes
// The model is replaceable (askFn); nothing here depends on which one it is.
import { buildRuntimeEvidence, NO_RUNTIME_CONTEXT } from './runtime-evidence.js';
import { LANGUAGE_RULES } from './language.js';
import { renderNotes, runGate } from './gate.js';
import { classifyQuery } from './classify.js';

export { buildRuntimeEvidence, classifyQuery, runGate, renderNotes, LANGUAGE_RULES };

/**
 * @param {object} o
 * @param {{list: Function, get: Function, coverage: Function}} [o.traces]
 * @param {object|(() => object|null)} [o.index]  the code index: lets the evidence say where each request's code is (static)
 * @returns hooks for KnowledgeEngine.answer({ harness }) and for the JSON-index path
 */
export function createHarness({ traces, index } = {}) {
  return {
    /** Extra prompt material for a question: runtime evidence (or the statement that there is none) and the language rules. */
    prepare({ question, items, element, lens, traceId }) {
      const runtime = buildRuntimeEvidence({ store: traces, question, items, element, lens, traceId, index: typeof index === 'function' ? index() : index });
      const context = runtime.used ? runtime.context : runtime.wants ? NO_RUNTIME_CONTEXT : '';
      return { runtime, context, rules: LANGUAGE_RULES };
    },
    /** Checks (and if needed repairs) the model's answer, then appends the deterministic evidence notes. */
    async finish({ text, runtime, askFn, system, messages, maxTokens, citations, evidenceText }) {
      const g = await runGate({ text, askFn, system, messages, maxTokens, citations, runtime, evidenceText });
      return { text: g.text + renderNotes(g.gate), gate: g.gate, runtime };
    },
  };
}
