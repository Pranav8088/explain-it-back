// Context budgeting: fit the runtime evidence into a token budget with a stated policy, and say what was left out.
//
// Policy (in this order):
//   1. Pinned content is never dropped (a pinned section is never dropped whole; its lines are dropped individually unless pinned): the failing span and its parents, request/event spans, the four-state comparison
//      (it is what lets an answer say "not observed"), the rules, and anything the caller pinned (first divergence).
//   2. Lines (steps) go first, lowest rank first: slow and on-the-static-path steps outrank the rest.
//   3. Then whole optional sections, lowest priority first (analysis before flow).
// Whatever is dropped is returned, so the answer can report it as a gap and the model can never cite a step it was not shown.
export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 4);

/**
 * @param {{id: string, head?: string, lines?: {text: string, pin?: boolean, rank?: number, ref?: string}[], tail?: string, text?: string, pinned?: boolean, priority?: number}[]} sections
 * @param {number} budgetTokens
 * @returns {{text: string, used: number, budget: number, dropped: {id: string, kind: 'line'|'section', ref?: string, tokens: number}[], droppedRefs: string[], overBudget: boolean}}
 */
export function fitEvidence(sections, budgetTokens) {
  const secs = sections.filter(Boolean).map((s) => ({ ...s, lines: s.lines ? s.lines.map((l) => ({ ...l })) : null, gone: false }));
  const render = (s) => (s.gone ? '' : s.lines ? [s.head, ...s.lines.filter((l) => !l.gone).map((l) => l.text), s.tail].filter(Boolean).join('\n') : s.text || '');
  const total = () => estimateTokens(secs.map(render).filter(Boolean).join('\n'));
  const dropped = [];
  const droppedRefs = [];
  const budget = Math.max(200, Math.floor(budgetTokens || 0)) || 6000;

  if (total() > budget) {
    const lines = secs.flatMap((s) => (s.lines || []).filter((l) => !l.pin).map((l) => ({ s, l })));
    lines.sort((a, b) => (a.l.rank ?? 0) - (b.l.rank ?? 0));
    for (const { s, l } of lines) {
      if (total() <= budget) break;
      l.gone = true;
      dropped.push({ id: s.id, kind: 'line', ref: l.ref, tokens: estimateTokens(l.text) });
      if (l.ref) droppedRefs.push(l.ref);
    }
  }
  if (total() > budget) {
    for (const s of [...secs].filter((x) => !x.pinned).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))) {
      if (total() <= budget) break;
      if (!render(s)) continue;
      dropped.push({ id: s.id, kind: 'section', tokens: estimateTokens(render(s)) });
      for (const l of s.lines || []) if (l.ref && !l.gone) droppedRefs.push(l.ref);
      s.gone = true;
    }
  }
  const text = secs.map(render).filter(Boolean).join('\n');
  const used = estimateTokens(text);
  return { text, used, budget, dropped, droppedRefs, overBudget: used > budget };
}

/** The gap line that reports what budgeting removed. */
export function droppedNote(dropped) {
  if (!dropped?.length) return '';
  const steps = dropped.filter((d) => d.kind === 'line').length;
  const sections = dropped.filter((d) => d.kind === 'section').map((d) => d.id);
  const bits = [];
  if (steps) bits.push(`${steps} lower-ranked recorded step${steps === 1 ? '' : 's'}`);
  if (sections.length) bits.push(`the ${sections.join(' and ')} section${sections.length === 1 ? '' : 's'}`);
  return `Left out to fit the context budget: ${bits.join(' and ')}. The failing step, requests and the executed-or-not comparison were always kept.`;
}
