// Local, LLM-free navigation: "go to pricing", "click subscribe", "scroll to faq", "back".

const PATTERNS = [
  { type: 'back', re: /^(?:please\s+)?(?:go\s+)?back$/i },
  { type: 'scroll', re: /^(?:please\s+)?(?:scroll to|jump to)\s+(?:the\s+)?(.+?)(?:\s+section)?$/i },
  { type: 'click', re: /^(?:please\s+)?(?:click|press|tap)\s+(?:on\s+)?(?:the\s+)?(.+?)(?:\s+button)?$/i },
  { type: 'navigate', re: /^(?:please\s+)?(?:go to|open|take me to|navigate to)\s+(?:the\s+)?(.+?)(?:\s+page)?$/i },
];

export function parseIntent(text) {
  const t = String(text).trim().replace(/[.!?]+$/, '');
  for (const { type, re } of PATTERNS) {
    const m = t.match(re);
    if (m) return { type, query: (m[1] || '').trim() };
  }
  return null;
}

const tokens = (s) => String(s).toLowerCase().match(/[a-z0-9]+/g) || [];

/** 0..1 — how well a label matches the user's words. */
export function scoreMatch(label, query) {
  const l = tokens(label);
  const q = tokens(query);
  if (!l.length || !q.length) return 0;
  if (l.join(' ') === q.join(' ')) return 1;
  const hit = q.filter((w) => l.includes(w)).length;
  if (hit === q.length) return 0.8;
  return (hit / q.length) * 0.6;
}

const SELECTORS = {
  navigate: 'a[href], [role="link"], button',
  click: 'button, a[href], [role="button"], input[type="submit"], input[type="button"]',
  scroll: 'h1, h2, h3, h4, h5, h6, [id]',
};

const labelOf = (el) =>
  (el.getAttribute('aria-label') || el.textContent || el.value || el.title || el.id || '').trim();

export function findTarget(doc, intent, { exclude, threshold = 0.5 } = {}) {
  let best = null;
  let bestScore = 0;
  for (const el of doc.querySelectorAll(SELECTORS[intent.type])) {
    if (exclude && (el === exclude || exclude.contains(el))) continue;
    const s = scoreMatch(labelOf(el), intent.query);
    if (s > bestScore) {
      best = el;
      bestScore = s;
    }
  }
  return bestScore >= threshold ? { el: best, label: labelOf(best).slice(0, 60) } : null;
}

/** @returns {{handled:boolean, message:string}} handled=false means "couldn't do it locally". */
export function performIntent(doc, win, intent, opts = {}) {
  if (intent.type === 'back') {
    win.history.back();
    return { handled: true, message: 'Going back.' };
  }
  const target = findTarget(doc, intent, opts);
  if (!target) return { handled: false, message: `I couldn't find "${intent.query}" on this page.` };
  if (intent.type === 'scroll') {
    target.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return { handled: true, message: `Scrolled to "${target.label}".` };
  }
  target.el.scrollIntoView({ block: 'center' });
  target.el.click();
  return {
    handled: true,
    message: intent.type === 'click' ? `Clicked "${target.label}".` : `Opening "${target.label}".`,
  };
}
