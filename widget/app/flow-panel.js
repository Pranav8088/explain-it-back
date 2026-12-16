// EXECUTION FLOW: Frontend -> API request -> Backend -> Database -> Response, built only from the recorded flow
// (GET investigate/flow). Each card says how it is known: observed (it ran, with proof), code says (read from the code
// index, not proof it ran), not observed (nothing shows it), failed. A card exists only if the evidence has a step for
// it: no database step, no database card.
import { h, icon, fmtMs, locText, askButton, keepFocus, selectionOf } from './dom.js';

const RANK = { observed: 0, static: 1, not_observed: 2 };
const STATE_WORDS = { observed: 'Observed', static: 'Code says', not_observed: 'Not observed', failed: 'Failed' };
const STATE_TIP = {
  observed: 'Observed: the recording shows this ran.',
  static: 'Code says: read from the code index. It is not proof that it ran.',
  not_observed: 'Not observed: nothing in the recording shows this.',
  failed: 'Failed: this step reported an error.',
};
const ROLE_WORD = { middleware: 'Middleware', controller: 'Handler', service: 'Service', database: 'Database', other: 'Backend code' };
const fnOf = (key) => String(key || '').split(/[#:]/).pop();

/** Group the flow's stages into the cards a person expects. Exported so tests can check the mapping. */
export function buildCards(state) {
  const flow = state?.flow;
  const stages = flow?.stages || [];
  const reqs = flow?.requests || [];
  const reqOf = (st) => reqs.find((r) => r.spanId === st.ref);
  const groups = [];
  const by = {};
  const add = (key, title, iconName, st) => {
    if (!by[key]) { by[key] = { key, title, icon: iconName, members: [] }; groups.push(by[key]); }
    by[key].members.push(st);
  };
  for (const st of stages) {
    if (st.key === 'click' || st.key === 'handler') add('frontend', 'Frontend', 'monitor', st);
    else if (st.key === 'request') add('request', 'API Request', 'cloud', st);
    else if (st.key === 'route') add('backend', 'Backend', 'server', st);
    else if (/^step-/.test(st.key)) add(st.role === 'database' ? 'database' : 'backend', st.role === 'database' ? 'Database' : 'Backend', st.role === 'database' ? 'database' : 'server', st);
    else if (st.key === 'response') add('response', 'Response', 'response', st);
    else if (st.key === 'ui') add('ui', 'Page update', 'monitor', st);
    else add(st.key, st.label, 'server', st);
  }
  const first = state?.dataflow?.first || null;
  const where = state?.case?.where || null;
  return groups.map((g) => {
    const ms = g.members;
    const failed = ms.some((m) => m.failed);
    const worst = ms.reduce((a, m) => (RANK[m.state] > RANK[a] ? m.state : a), 'observed');
    const isFirst = !!first && ms.some((m) => (m.ref && m.ref === first.spanId) || (m.label || '').endsWith(`: ${fnOf(first.key)}`));
    const isWhere = !!where && ms.some((m) => m.ref && m.ref === where.spanId);
    const located = ms.find((m) => m.failed && m.file) || ms.find((m) => ((first && m.ref === first.spanId) || (where && m.ref === where.spanId)) && m.file) || (g.key === 'backend' ? ms.find((m) => m.role === 'controller' && m.file) : null) || [...ms].reverse().find((m) => m.file) || null;
    const card = { key: g.key, title: g.title, icon: g.icon, state: failed ? 'failed' : worst, members: ms, isFirst, isWhere, loc: located ? { file: located.file, line: located.line, state: located.locationState || located.state, label: g.title } : null, line1: '', line2: '', reason: '' };
    const req = reqOf(ms[0]);
    if (g.key === 'frontend') {
      const hnd = ms.find((m) => m.key === 'handler');
      const click = ms.find((m) => m.key === 'click');
      card.line1 = card.loc ? locText(card.loc.file, card.loc.line) : (hnd?.label || '').replace(/^[^:]*:\s*/, '');
      card.line2 = click ? click.label.replace(/^User clicks\s*/, 'Click ') : (hnd?.label || '');
    } else if (g.key === 'request') {
      card.line1 = req ? `${req.method} ${req.path}` : ms[0].label.replace(/^Request sent:\s*/, '');
      card.line2 = req ? fmtMs(req.durMs) : '';
    } else if (g.key === 'backend') {
      card.line1 = card.loc ? locText(card.loc.file, card.loc.line) : '';
      const roles = [...new Set(ms.filter((m) => m.role).map((m) => ROLE_WORD[m.role] || m.role))];
      card.line2 = roles.length ? roles.join(' + ') : (ms[0].state === 'static' ? 'Route from the code' : 'Received it');
    } else if (g.key === 'database') {
      card.line1 = card.loc ? locText(card.loc.file, card.loc.line) : '';
      card.line2 = ms.map((m) => (m.label || '').replace(/^[^:]*:\s*/, '')).join(', ');
    } else if (g.key === 'response') {
      card.line1 = ms[0].label.replace(/^Response returns:\s*/, '');
      card.line2 = req ? `${fmtMs(req.durMs)} round trip` : '';
    } else {
      card.line1 = card.loc ? locText(card.loc.file, card.loc.line) : '';
      card.line2 = (ms[0].label || '').replace(/^[^:]*:\s*/, '');
    }
    card.reason = ms.map((m) => m.detail).filter(Boolean).join(' ');
    return card;
  });
}

function badge(state) {
  const b = h('span', `pn-badge pn-badge--${state}`);
  b.append(icon(state === 'observed' ? 'check' : state === 'static' ? 'code' : state === 'failed' ? 'cross' : 'dash', 12));
  b.append(h('span', 'pn-sr', STATE_WORDS[state]));
  b.title = STATE_TIP[state];
  return b;
}

export function createFlowPanel(ctx) {
  const root = h('section', 'pn pn-card pn-flow');
  root.setAttribute('aria-label', 'Execution flow');
  const sel = selectionOf(ctx);
  let state = ctx.state || {};
  let cards = [];

  function choose(card) {
    sel.set({ stage: card.key, loc: card.loc || null, reqIdx: undefined });
    ctx.select?.({ kind: 'stage', id: card.key });
    if (card.loc?.file) ctx.openSource?.(card.loc.file, card.loc.line);
  }

  function render() {
    root.replaceChildren();
    const head = h('div', 'pn-head');
    head.append(h('h3', 'pn-title', 'Execution Flow'));
    const flow = state.flow;
    root.append(head);
    cards = buildCards(state);
    if (!cards.length) {
      root.append(h('p', 'pn-empty', flow ? 'This recording has no steps to show. Nothing is guessed to fill the gap.' : 'No interaction recorded yet. Record a click to see what happened.'));
      return;
    }
    const chips = h('div', 'pn-legend');
    for (const s of ['observed', 'static', 'not_observed']) { const c = h('span', 'pn-legend-i'); c.append(badge(s), h('span', null, STATE_WORDS[s])); chips.append(c); }
    head.append(chips);
    const chain = h('ol', 'pn-chain');
    chain.setAttribute('aria-label', 'Steps, in the order they happened');
    const cur = sel.get().stage;
    cards.forEach((c, i) => {
      const li = h('li', 'pn-chain-i');
      const b = h('button', `pn-stage pn-stage--${c.state}`);
      b.type = 'button';
      b.dataset.key = c.key;
      b.dataset.fk = `stage:${c.key}`;
      b.dataset.state = c.state;
      b.setAttribute('aria-pressed', String(cur === c.key));
      b.setAttribute('aria-label', `${c.title}: ${STATE_WORDS[c.state]}. ${c.line1}${c.line2 ? `, ${c.line2}` : ''}.${c.isFirst ? ' The data first went wrong here.' : ''}${c.isWhere ? ' The verdict points here.' : ''}${c.loc ? ' Opens its source.' : ''}`);
      const top = h('span', 'pn-stage-top');
      const ic = h('span', 'pn-stage-ico'); ic.append(icon(c.icon, 26));
      top.append(ic);
      const tr = h('span', 'pn-stage-title');
      tr.append(h('span', 'pn-stage-name', c.title), badge(c.state));
      b.append(top, tr, h('span', 'pn-stage-l1', c.line1 || ' '), h('span', 'pn-stage-l2', c.line2 || ' '));
      if (c.state === 'not_observed' || c.state === 'static') b.title = c.reason || STATE_TIP[c.state];
      if (c.isFirst) { const m = h('span', 'pn-marker pn-marker--first'); m.append(icon('flag', 12), h('span', null, 'first wrong value')); b.append(m); }
      if (c.isWhere && !c.isFirst) { const m = h('span', 'pn-marker pn-marker--where'); m.append(icon('flag', 12), h('span', null, 'verdict here')); b.append(m); }
      if (c.state === 'not_observed') b.append(h('span', 'pn-stage-why', c.reason || 'Nothing in the recording shows this step.'));
      b.onclick = () => choose(c);
      li.append(b);
      if (i < cards.length - 1) { const a = h('span', 'pn-arrow'); a.append(icon('arrow', 22)); li.append(a); }
      chain.append(li);
    });
    const scroller = h('div', 'pn-chain-scroll');
    scroller.tabIndex = 0;
    scroller.setAttribute('role', 'group');
    scroller.setAttribute('aria-label', 'Execution flow, scrolls sideways');
    scroller.append(chain);
    root.append(scroller);
    const v = state.case?.verdict;
    if (v?.headline) {
      const row = h('div', 'pn-verdict');
      row.append(h('span', `pn-chip pn-chip--${v.label === 'observed' ? 'ok' : 'info'}`, v.label || 'inferred'), h('span', 'pn-verdict-t', v.headline), askButton(ctx, 'the verdict', `Explain this verdict using only the recorded evidence: ${v.headline}`));
      root.append(row);
    }
    for (const n of (flow?.notes || []).slice(0, 2)) root.append(h('p', 'pn-note', n));
  }

  const off = sel.on(() => keepFocus(root, render));
  render();
  return {
    el: root,
    update(next) { state = next || ctx.state || {}; keepFocus(root, render); },
    destroy() { off(); root.remove(); },
  };
}
