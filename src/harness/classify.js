// Query understanding: what is being asked, so the harness retrieves the right evidence. Deterministic, no model.
const RUNTIME = /\b(what happened|actually|did (it|this|the)|does (it|this) (run|get called|execute)|was (it|this)\b|were (they|the)|when i (click|press|submit)|after (i|the) (click|submit)|last (request|click|error|call)|just now|failed|failing|fails|error|exception|threw|crash|slow|took|duration|latency|timeout|500|404|status code|not (updating|working|saving|showing)|why (is|does|did)n?'?t?)\b/i;
const FAILURE = /\b(fail\w*|error|exception|threw|crash\w*|broke\w*|500|not (updating|working|saving|showing)|doesn't work|bug)\b/i;
const SLOW = /\b(slow|latency|took|duration|timeout|performance|how long)\b/i;

/**
 * @returns {{intent: 'runtime'|'flow'|'bugs'|'quiz'|'explain', wantsRuntime: boolean, failure: boolean, slow: boolean, identifiers: string[]}}
 */
export function classifyQuery(question, { lens = 'explain', element } = {}) {
  const q = String(question || '');
  const identifiers = [...new Set([...q.matchAll(/`([^`\n]{2,80})`/g)].map((m) => m[1]).concat([...q.matchAll(/\b([a-z]+[A-Z]\w*|[A-Z][a-z]+[A-Z]\w*|\w+_\w+)\b/g)].map((m) => m[1])))].slice(0, 12);
  const wantsRuntime = RUNTIME.test(q) || lens === 'runtime';
  const failure = FAILURE.test(q);
  const slow = SLOW.test(q);
  const intent = lens === 'bugs' ? 'bugs' : lens === 'quiz' ? 'quiz' : wantsRuntime ? 'runtime' : lens === 'flow' ? 'flow' : 'explain';
  return { intent, wantsRuntime, failure, slow, identifiers, hasElement: !!element };
}
