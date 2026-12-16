// EVIDENCE: what the case file rests on, each item labelled by how it is known (observed / code says / inferred), the
// data journey with its changes, and the gaps (what the recording does not show). Every row has a "?" that asks the AI.
import { h, askButton, keepFocus } from './dom.js';

const KIND = { divergence: 'data changed', error: 'failed', slow: 'slow', status: 'status', flow: 'path' };
const HOW = { observed: 'observed', static: 'code says', inferred: 'inferred' };
const CHANGE = { appeared: 'appeared', disappeared: 'disappeared', type: 'type changed', 'became-null': 'became null', 'became-empty': 'became empty', length: 'length changed', keys: 'keys changed', value: 'value changed' };
const WHERE = { arg: 'going in', ret: 'coming out', capture: 'captured' };
const fnOf = (key) => String(key || '').split(/[#:]/).pop() || 'a method';

/** A recorded shape in a few words: type and size, never a value. */
function shapeWords(d) {
  if (!d || typeof d !== 'object') return 'missing';
  if (d.redacted) return `${d.t || 'value'} (hidden)`;
  switch (d.t) {
    case 'object': return `object${Array.isArray(d.keys) ? ` {${d.keys.slice(0, 5).join(', ')}${d.keys.length > 5 ? ', …' : ''}}` : ''}`;
    case 'array': return `list of ${d.n ?? '?'}`;
    case 'string': return `string(${d.n ?? '?'})`;
    case 'undefined': return 'missing';
    default: return String(d.t || 'unknown');
  }
}

export function createEvidencePanel(ctx) {
  const root = h('section', 'pn pn-card pn-ev');
  root.setAttribute('aria-label', 'Evidence');
  let state = ctx.state || {};
  let showAll = false;

  const row = (cls, label, subject, question, children) => {
    const li = h('li', `pn-ev-row ${cls || ''}`);
    li.append(label, children, askButton(ctx, subject, question));
    return li;
  };
  const how = (v) => h('span', `pn-chip pn-how pn-how--${HOW[v] ? v : 'inferred'}`, HOW[v] || v || 'inferred');
  const section = (title, count, note) => {
    const s = h('div', 'pn-ev-sec');
    const hd = h('div', 'pn-ev-sec-head');
    hd.append(h('h4', 'pn-subtitle', title), h('span', 'pn-count', String(count)));
    s.append(hd);
    if (note) s.append(h('p', 'pn-note', note));
    return s;
  };

  function render() {
    root.replaceChildren();
    const c = state.case;
    const df = state.dataflow;
    const head = h('div', 'pn-head');
    head.append(h('h3', 'pn-title', 'Evidence'));
    root.append(head);
    if (!c && !df && !state.flow) { root.append(h('p', 'pn-empty', 'No interaction recorded yet. Evidence appears here after a recording.')); return; }
    if (c?.verdict) {
      const v = h('div', 'pn-ev-verdict');
      v.append(how(c.verdict.label), h('span', 'pn-chip pn-chip--muted', `${c.verdict.confidence || 'unknown'} confidence`), h('p', 'pn-ev-headline', c.verdict.headline));
      root.append(v);
    }

    const ev = c?.evidence || [];
    const s1 = section('Evidence', ev.length, ev.length ? null : 'The case file has no evidence items for this recording.');
    if (ev.length) {
      const ul = h('ul', 'pn-ev-list');
      for (const e of ev) {
        const t = h('span', 'pn-ev-text');
        if (e.spanId) { const b = h('button', 'pn-link', e.text); b.type = 'button'; b.dataset.fk = `ev:${e.spanId}`; b.onclick = () => ctx.select?.({ kind: 'span', id: e.spanId }); t.append(b); } else t.textContent = e.text;
        ul.append(row('', h('span', 'pn-chip pn-chip--muted', KIND[e.kind] || e.kind || 'item'), e.kind || 'this evidence', `Explain this evidence and what it proves: ${e.text}`, (() => { const w = h('span', 'pn-ev-main'); w.append(how(e.label), t); return w; })()));
      }
      s1.append(ul);
    }
    root.append(s1);

    const journeys = df?.journeys || [];
    const first = df?.first;
    const s2 = section('Data journey', journeys.length, journeys.length ? 'Shapes only: values are never shown. Recorded from the methods that ran.' : (df ? 'No data paths were recorded.' : 'Not observed: data journey needs a recording with values watched.'));
    if (first) {
      const f = h('div', 'pn-ev-first');
      f.append(h('span', 'pn-chip pn-chip--err', 'first wrong value'), h('span', null, `In ${fnOf(first.key)}, ${first.path} was ${shapeWords(first.before)} before and is ${shapeWords(first.after)} after${first.reason ? ` (${first.reason})` : ''}.`), askButton(ctx, 'the first wrong value', `Here the recorded data first went wrong: in ${fnOf(first.key)} the field ${first.path} changed from ${shapeWords(first.before)} to ${shapeWords(first.after)}. What could cause that and what should I check? Separate what was recorded from what the code says.`));
      s2.append(f);
    }
    if (journeys.length) {
      const ul = h('ul', 'pn-ev-list');
      for (const j of (showAll ? journeys : journeys.slice(0, 6))) {
        const hops = j.hops || [];
        const chain = h('ol', 'pn-hops');
        for (const p of hops.slice(0, 10)) {
          const li = h('li', `pn-hop${p.change ? ' is-change' : ''}`);
          li.append(h('span', 'pn-hop-fn', fnOf(p.key)), h('span', 'pn-hop-sh', `${WHERE[p.where] || p.where || ''} ${shapeWords(p.shape)}`.trim()));
          if (p.change) li.append(h('span', 'pn-chip pn-chip--warn', CHANGE[p.change] || p.change));
          chain.append(li);
        }
        const wrap = h('span', 'pn-ev-main');
        wrap.append(h('code', 'pn-path', j.path), chain);
        const changes = hops.filter((p) => p.change).length;
        ul.append(row('', how('observed'), `the data journey of ${j.path}`, `Follow the field ${j.path} through the recorded methods: ${hops.slice(0, 8).map((p) => `${fnOf(p.key)} ${WHERE[p.where] || ''} ${shapeWords(p.shape)}${p.change ? ` [${CHANGE[p.change] || p.change}]` : ''}`).join(' -> ') || 'no hops recorded'}. Did the data change in a way that explains the problem? Separate what was recorded from what the code says.`, (() => { const w = h('span', 'pn-ev-journey'); w.append(wrap, changes ? h('span', 'pn-chip pn-chip--warn', `${changes} change${changes === 1 ? '' : 's'}`) : h('span', 'pn-chip pn-chip--ok', 'unchanged')); return w; })()));
      }
      s2.append(ul);
      if (journeys.length > 6) { const m = h('button', 'pn-link', showAll ? 'Show fewer' : `Show all ${journeys.length} paths`); m.type = 'button'; m.dataset.fk = 'more'; m.setAttribute('aria-expanded', String(showAll)); m.onclick = () => { showAll = !showAll; keepFocus(root, render); }; s2.append(m); }
    }
    root.append(s2);

    const gaps = [...(c?.gaps || [])];
    for (const st of state.flow?.stages || []) if (st.state === 'not_observed') gaps.push(`${st.label}${st.detail ? `: ${st.detail}` : ''}`);
    const uniq = [...new Set(gaps)];
    const s3 = section('Not observed', uniq.length, uniq.length ? 'What the recording does not show. None of this is guessed.' : 'Nothing is known to be missing from this recording.');
    if (uniq.length) {
      const ul = h('ul', 'pn-ev-list');
      for (const g of uniq) ul.append(row('pn-ev-gap', h('span', 'pn-chip pn-chip--dashed', 'not observed'), 'this gap', `The recording does not show this: ${g} What would I need to record to see it?`, h('span', 'pn-ev-text', g)));
      s3.append(ul);
    }
    root.append(s3);

    const codeSays = (state.flow?.stages || []).filter((st) => st.state === 'static');
    if (codeSays.length) {
      const s4 = section('What the code says', codeSays.length, 'Read from the code index. This is not proof it ran.');
      const ul = h('ul', 'pn-ev-list');
      for (const st of codeSays) ul.append(row('', how('static'), st.label, `The code index says: ${st.label}${st.file ? ` (${st.file}${st.line ? `:${st.line}` : ''})` : ''}. What does this step do, and does the recording confirm it ran?`, h('span', 'pn-ev-text', `${st.label}${st.file ? `  ${st.file}${st.line ? `:${st.line}` : ''}` : ''}`)));
      s4.append(ul);
      root.append(s4);
    }
  }

  render();
  return { el: root, update(next) { state = next || ctx.state || {}; keepFocus(root, render); }, destroy() { root.remove(); } };
}
