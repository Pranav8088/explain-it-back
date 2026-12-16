// The case file at the top of the Traces view: the verdict first, then where, what happened, the evidence and what was
// NOT observed. Everything comes from the server's deterministic case (GET investigate/case); nothing is invented here.
// DOM nodes and textContent only. The AI is only asked when the developer presses "Explain for me".

const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const KIND = { divergence: 'data changed', error: 'failed', slow: 'slow', status: 'status', flow: 'path' };
const CONF = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' };

/** The question for "Explain for me": the whole case as text, answered simple first and then technical. */
export function explainCasePrompt(c, markdown) {
  return [
    'Explain this case file to me. Use only the evidence in it; where it says something was not observed, say so.',
    '',
    markdown || `${c.verdict.headline}\n${c.whatHappened.join('\n')}`,
    '',
    'Answer in layers, each with a short heading:',
    '1. In simple words: what went wrong, for someone who does not know the code.',
    '2. What it means: why that matters and what is still unknown.',
    '3. Technical: functions, files and lines, and the data that changed.',
    '4. What to do next, as a suggestion for me to review.',
    'Label each claim as observed (shown by the recording) or inferred (your conclusion, and what would confirm it).',
  ].join('\n');
}

/**
 * @param {object} o
 * @param {(spanId: string) => void} o.onOpen             select the span and show its source
 * @param {(c: object, markdown: string) => void} o.onExplain   ask the AI (through the consent-gated path)
 * @param {(markdown: string) => Promise<void>} o.onCopy
 */
export function createCaseFile({ onOpen, onExplain, onCopy }) {
  const el = h('section', 'cf');
  el.setAttribute('aria-label', 'Case file');
  el.hidden = true;

  const open = (spanId, label) => {
    const b = h('button', 'linkish cf-link', label);
    b.type = 'button';
    if (spanId) b.onclick = () => onOpen(spanId); else b.disabled = true;
    return b;
  };
  const list = (title, items, cls) => {
    if (!items.length) return null;
    const box = h('div', 'cf-sec');
    box.append(h('h4', null, title));
    const ul = h('ul', cls || 'cf-list');
    for (const t of items) ul.append(h('li', null, t));
    box.append(ul);
    return box;
  };

  function render(c, markdown) {
    el.replaceChildren();
    el.hidden = false;
    el.dataset.confidence = c.verdict.confidence;
    const head = h('div', 'cf-head');
    head.append(h('span', 'cf-kicker', 'Case file'), h('span', `badge badge--${c.verdict.label}`, c.verdict.label.toUpperCase()), h('span', `cf-conf cf-conf--${c.verdict.confidence}`, CONF[c.verdict.confidence] || c.verdict.confidence));
    const verdict = h('p', 'cf-verdict', c.verdict.headline);
    verdict.setAttribute('role', 'heading');
    verdict.setAttribute('aria-level', '3');
    el.append(head, verdict);
    if (c.verdict.basis?.length) el.append(h('p', 'cf-basis muted', c.verdict.basis.join(' ')));
    if (c.where) {
      const w = h('div', 'cf-where');
      w.append(h('strong', null, 'Where  '), open(c.where.spanId, `${c.where.fn}${c.where.file ? `  ${c.where.file}${c.where.line ? `:${c.where.line}` : ''}` : ''}`));
      el.append(w);
    }
    const what = list('What happened', c.whatHappened, 'cf-list cf-what');
    if (what) el.append(what);
    if (c.evidence.length) {
      const box = h('div', 'cf-sec');
      box.append(h('h4', null, 'Evidence'));
      const ul = h('ul', 'cf-list cf-evidence');
      for (const e of c.evidence) {
        const li = h('li');
        li.append(h('span', `cf-kind cf-kind--${e.kind}`, KIND[e.kind] || e.kind), h('span', `badge badge--${e.label}`, e.label.toUpperCase()), e.spanId ? open(e.spanId, e.text) : h('span', null, e.text));
        ul.append(li);
      }
      box.append(ul);
      el.append(box);
    }
    const next = list('Next steps', c.nextSteps);
    if (next) el.append(next);
    const gaps = list('Not observed', c.gaps, 'cf-list cf-gaps');
    if (gaps) el.append(gaps);
    const bar = h('div', 'cf-actions');
    const ex = h('button', 'tv-primary', 'Explain for me'); ex.type = 'button';
    ex.title = 'Asks the AI to explain this case in plain words, then technically. You approve what is sent.';
    ex.onclick = () => onExplain(c, markdown);
    const cp = h('button', null, 'Copy as report'); cp.type = 'button';
    cp.onclick = () => onCopy(markdown);
    bar.append(ex, cp);
    el.append(bar);
  }

  return { el, show: render, hide() { el.hidden = true; el.replaceChildren(); } };
}
