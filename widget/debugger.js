// The debugger-style call view of a recorded trace: which methods ran, how often and how long, the critical path, what
// looks unusual, and how this run differs from the previous one. Every number comes from the server's analysis of the
// RECORDED spans (GET investigate/analyze); nothing here is sample data. DOM nodes and textContent only.
// The "?" next to a row asks the AI through the same path as the investigation card, so it is never sent silently.

const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : n >= 10 ? `${Math.round(n)} ms` : `${(+n).toFixed(n < 1 ? 2 : 1)} ms`);
const where = (m) => (m.file ? `${m.file}${m.line ? `:${m.line}` : ''}` : '');

export const ANOMALY_LABEL = { slow: 'slow', error: 'error', outlier: 'outlier' };
const ANOMALY_WORDS = { slow: 'Slow', error: 'Failed', outlier: 'Unusual' };

/** Which spans belong to a method: same name, and the same file when both sides know it. */
export function spansOfMethod(m, spans) {
  return spans.filter((s) => (s.fn || s.name) === m.name && (!m.file || !s.file || s.file === m.file));
}

/** Plain-words lines for a comparison with the previous run. */
export function diffLines(diff) {
  if (!diff) return [];
  const out = [];
  const list = (a) => (a || []).map((x) => (typeof x === 'string' ? x : x.key || x.name)).filter(Boolean);
  const nm = (k) => String(k).split(/[:#]/).pop();
  for (const k of list(diff.added)) out.push({ kind: 'added', text: `${nm(k)} ran this time but not last time.`, key: k });
  for (const k of list(diff.missing)) out.push({ kind: 'missing', text: `${nm(k)} ran last time but not this time.`, key: k });
  for (const s of diff.slower || []) out.push({ kind: 'slower', text: `${nm(s.key)} is slower: ${fmt(s.baseMs)} before, ${fmt(s.otherMs)} now (${Number(s.ratio).toFixed(1)}x).`, key: s.key });
  for (const k of list(diff.newErrors)) out.push({ kind: 'error', text: `${nm(k)} failed this time and did not before.`, key: k });
  for (const c of diff.statusChanges || []) out.push({ kind: 'status', text: `${c.key ? `${nm(c.key)}: ` : ''}status changed${(c.base ?? c.from) !== undefined ? ` from ${c.base ?? c.from} to ${c.other ?? c.to}` : ''}.`, key: c.key });
  return out;
}

const SORTS = {
  selfMs: ['Self time', (a, b) => b.selfMs - a.selfMs],
  totalMs: ['Total time', (a, b) => b.totalMs - a.totalMs],
  calls: ['Calls', (a, b) => b.calls - a.calls],
  errors: ['Errors', (a, b) => b.errors - a.errors || b.selfMs - a.selfMs],
};

/**
 * @param {object} o
 * @param {(question: string) => void} o.ask               sends a question through the existing consent-gated path
 * @param {(method: object|null) => void} o.onSelect       a method was chosen (or cleared)
 * @param {(key: string) => Promise<void>} o.onCompare     user asked to compare with the previous run
 * @param {(on: boolean) => Promise<void>} [o.onFlowCompare] user toggled "compare data journey with the passing run"
 */
export function createDebugger({ ask, onSelect, onCompare, onFlowCompare }) {
  const el = h('section', 'dbg');
  el.setAttribute('aria-label', 'Methods in this trace');
  el.hidden = true;
  let data = null; // { analysis, spans, trace }
  let sort = 'selfMs';
  let showAll = false;
  let selectedKey = null;
  let canCompare = false;
  let diffBox = null;
  let flow = null; // the server's data journey for this trace, or null when unavailable
  let flowCompare = false;
  const flowOpen = new Set();
  let flowAll = false;
  const flowEl = h('div', 'dbg-flow');

  const ask$ = (label, question) => {
    const b = h('button', 'inv-why dbg-why', '?');
    b.type = 'button';
    b.title = 'Ask the AI about this';
    b.setAttribute('aria-label', `Ask the AI about ${label}`);
    b.onclick = (e) => { e.stopPropagation(); ask(question); };
    return b;
  };

  const methodQuestion = (m) => `Explain the method ${m.name}${where(m) ? ` (${where(m)})` : ''} in this recorded trace [key: ${m.key}]. The recording shows ${m.calls} call${m.calls === 1 ? '' : 's'}, ${fmt(m.selfMs)} spent in the method itself, ${fmt(m.totalMs)} including what it calls, slowest call ${fmt(m.maxMs)}, ${m.errors} error${m.errors === 1 ? '' : 's'}. What does it do, why does it take this long or fail, and what should I look at? Separate what was recorded from what the code says.`;
  const anomalyQuestion = (a, m) => `Why is ${m?.name || a.key} flagged as ${ANOMALY_LABEL[a.kind] || a.kind} in this recorded trace [key: ${a.key}]? The analysis says: ${a.reason}. What could cause it and what should I check? Separate what was recorded from what the code says.`;

  function strip(label, ids, tip) {
    const box = h('div', 'dbg-crit');
    box.append(h('span', 'dbg-crit-label', label));
    const wrap = h('span', 'dbg-crit-steps');
    const byId = new Map(data.spans.map((s) => [s.spanId, s]));
    ids.slice(0, 12).forEach((id, i) => {
      const s = byId.get(id);
      if (!s) return;
      if (i) wrap.append(h('span', 'dbg-arrow', '›'));
      const b = h('button', 'linkish dbg-step', s.name);
      b.type = 'button';
      b.title = `${tip}: ${s.name} (${fmt(s.durMs)})`;
      b.onclick = () => onSelect({ spanId: id });
      wrap.append(b);
    });
    if (ids.length > 12) wrap.append(h('span', 'muted', ` … +${ids.length - 12} more`));
    box.append(wrap);
    return box;
  }

  function row(m, max, anomalies) {
    const li = h('li', 'dbg-row');
    li.setAttribute('role', 'row');
    li.dataset.key = m.key;
    const isSel = selectedKey === m.key;
    li.setAttribute('aria-selected', String(isSel));
    const main = h('button', 'dbg-main');
    main.type = 'button';
    main.setAttribute('aria-pressed', String(isSel));
    main.setAttribute('aria-label', `${m.name}: ${m.calls} call${m.calls === 1 ? '' : 's'}, ${fmt(m.selfMs)} self, ${fmt(m.totalMs)} total${m.errors ? `, ${m.errors} error${m.errors === 1 ? '' : 's'}` : ''}. Select to highlight its steps.`);
    const name = h('span', 'dbg-name', m.name);
    name.title = where(m) || m.name;
    const bar = h('span', 'dbg-bar');
    bar.setAttribute('aria-hidden', 'true');
    const i = h('i');
    i.style.width = `${Math.max(1, Math.min(100, (m.selfMs / max) * 100))}%`;
    if (m.errors) i.dataset.err = 'true';
    bar.append(i);
    main.append(name, h('span', 'dbg-num', String(m.calls)), h('span', 'dbg-num', fmt(m.selfMs)), h('span', 'dbg-num', fmt(m.totalMs)), h('span', m.errors ? 'dbg-num dbg-bad' : 'dbg-num', m.errors ? String(m.errors) : '–'), bar);
    main.onclick = () => select(isSel ? null : m.key);
    li.append(main);
    for (const a of anomalies.filter((x) => x.key === m.key)) {
      const b = h('span', `dbg-badge dbg-badge--${a.kind}`, ANOMALY_WORDS[a.kind] || a.kind);
      b.title = a.reason;
      li.append(b);
    }
    li.append(ask$(m.name, methodQuestion(m)));
    return li;
  }

  function select(key) {
    selectedKey = key;
    const m = key ? data.analysis.methods.find((x) => x.key === key) : null;
    render();
    onSelect(m ? { method: m } : null);
    // Rebuilding the list drops keyboard focus: put it back on the row the person just used.
    [...el.querySelectorAll('.dbg-row')].find((r) => r.dataset.key === key)?.querySelector('.dbg-main')?.focus();
  }

  function methodPanel(m) {
    const p = h('div', 'dbg-sel');
    p.setAttribute('aria-label', `Recorded values of ${m.name}`);
    const spans = spansOfMethod(m, data.spans);
    const shapes = new Set();
    for (const s of spans) {
      (s.args || []).forEach((a, i) => shapes.add(`arg ${i + 1}: ${shapeLabel(a)}`));
      if (s.ret) shapes.add(`returned: ${shapeLabel(s.ret)}`);
    }
    p.append(h('div', 'dbg-sel-head', `${m.name} ran ${m.calls} time${m.calls === 1 ? '' : 's'} (average ${fmt(m.avgMs)}, slowest ${fmt(m.maxMs)})${where(m) ? ` · ${where(m)}` : ''}`));
    if (shapes.size) {
      const ul = h('ul', 'dbg-shapes');
      for (const s of [...shapes].slice(0, 10)) ul.append(h('li', null, s));
      p.append(h('div', 'muted', 'What went in and out (shape only, values are hidden unless capture level is "values"):'), ul);
    } else p.append(h('p', 'muted', 'No arguments or return values were captured for this method.'));
    p.append(h('p', 'muted', 'Its steps are highlighted in the list below; the code is shown under the step details.'));
    return p;
  }

  function render() {
    el.replaceChildren();
    if (!data) { el.hidden = true; return; }
    const { analysis: a } = data;
    const methods = a.methods || [];
    if (!methods.length) { el.hidden = true; return; }
    el.hidden = false;
    const head = h('div', 'dbg-head');
    head.append(h('strong', null, 'Methods'), h('span', 'badge badge--observed', 'OBSERVED'), h('span', 'muted', `${methods.length} method${methods.length === 1 ? '' : 's'} ran`));
    el.append(head);
    if (flow) { renderFlow(); el.append(flowEl); }

    const anomalies = (a.anomalies || []);
    const byKey = new Map(methods.map((m) => [m.key, m]));
    // Anomalies first: they are what a person should look at.
    if (anomalies.length) {
      const box = h('div', 'dbg-anoms');
      box.append(h('div', 'dbg-sub', 'Worth a look'));
      const ul = h('ul', 'dbg-alist');
      for (const an of [...anomalies].sort((x, y) => (y.score || 0) - (x.score || 0)).slice(0, 5)) {
        const m = byKey.get(an.key);
        const li = h('li');
        li.append(h('span', `dbg-badge dbg-badge--${an.kind}`, ANOMALY_WORDS[an.kind] || an.kind));
        const b = h('button', 'linkish', m?.name || an.key);
        b.type = 'button';
        b.onclick = () => (m ? select(m.key) : onSelect({ spanId: an.spanId }));
        li.append(b, h('span', 'muted', ` ${an.reason}`), ask$(m?.name || an.key, anomalyQuestion(an, m)));
        ul.append(li);
      }
      box.append(ul);
      el.append(box);
    }
    if ((a.criticalPath || []).length) el.append(strip('Critical path', a.criticalPath, 'The chain of steps that decided how long this took'));

    const bar = h('div', 'dbg-bar-row');
    const sel = h('select', 'dbg-sort');
    sel.setAttribute('aria-label', 'Sort methods by');
    for (const [k, [label]] of Object.entries(SORTS)) { const o = h('option', null, label); o.value = k; o.selected = k === sort; sel.append(o); }
    sel.onchange = () => { sort = sel.value; render(); };
    bar.append(h('span', 'muted', 'Sort by'), sel);
    if (canCompare) {
      const cmp = h('button', 'dbg-cmp', 'Compare with previous run');
      cmp.type = 'button';
      cmp.title = 'Compare against the previous recording of the same entry point';
      cmp.onclick = async () => { cmp.disabled = true; try { await onCompare(); } finally { cmp.disabled = false; } };
      bar.append(cmp);
    }
    el.append(bar);

    const sorted = [...methods].sort(SORTS[sort][1]);
    const hot = new Set(a.hot || []);
    const shown = showAll ? sorted : [...sorted.filter((m) => hot.has(m.key) || m.key === selectedKey), ...sorted.filter((m) => !hot.has(m.key) && m.key !== selectedKey)].slice(0, 6);
    const max = Math.max(0.001, ...methods.map((m) => m.selfMs));
    const table = h('div', 'dbg-table');
    table.setAttribute('role', 'table');
    table.setAttribute('aria-label', 'Methods, hottest first');
    const hd = h('div', 'dbg-th');
    hd.setAttribute('aria-hidden', 'true');
    hd.append(h('span', null, 'Method'), h('span', null, 'Calls'), h('span', null, 'Self'), h('span', null, 'Total'), h('span', null, 'Errors'));
    table.append(hd);
    const ul = h('ul', 'dbg-list');
    ul.setAttribute('role', 'rowgroup');
    for (const m of shown) ul.append(row(m, max, anomalies));
    table.append(ul);
    el.append(table);
    if (methods.length > 6) {
      const more = h('button', 'linkish', showAll ? 'Show fewer' : `Show all ${methods.length} methods`);
      more.type = 'button';
      more.setAttribute('aria-expanded', String(showAll));
      more.onclick = () => { showAll = !showAll; render(); };
      el.append(more);
    }
    if (selectedKey && byKey.get(selectedKey)) el.append(methodPanel(byKey.get(selectedKey)));
    el.append(h('p', 'muted dbg-note', 'Self = time in the method itself; Total includes what it calls. Computed from what was recorded; steps that were not instrumented do not appear.'));
    if (diffBox) el.append(diffBox);
  }

  // ---------- data journey ----------
  const clip = (t, n = 60) => { const x = String(t); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  /** A short human form of a recorded shape, e.g. object{3 keys: id, name, role}, string(12), array[0]. */
  function humanShape(d) {
    if (!d || typeof d !== 'object') return 'missing';
    const red = d.redacted ? ' (redacted)' : '';
    switch (d.t) {
      case 'object': {
        const keys = d.keys || [];
        const n = Number.isFinite(d.n) ? d.n : keys.length;
        const shown = keys.slice(0, 6).map((k) => clip(k, 24)).join(', ');
        return `${d.class && d.class !== 'Object' ? `${clip(d.class, 24)} ` : ''}object{${plural(n, 'key')}${shown ? `: ${shown}${keys.length > 6 || n > keys.length ? ', …' : ''}` : ''}}`;
      }
      case 'array': return `array[${d.n ?? '?'}]${d.of ? ` of ${clip(d.of, 24)}` : ''}`;
      case 'string': return `string(${d.n ?? '?'})${d.redacted ? ' redacted' : d.v != null ? ` "${clip(d.v, 40)}"` : ''}`;
      case 'number': case 'boolean': return d.redacted ? `${d.t} redacted` : d.v != null ? `${d.t} ${clip(d.v, 24)}` : d.t;
      case 'null': return 'null';
      case 'undefined': return 'missing';
      default: return `${clip(d.t || 'unknown', 24)}${red}`;
    }
  }
  const CHANGE_WORDS = { appeared: 'appeared', disappeared: 'disappeared', type: 'type changed', 'became-null': 'became null', 'became-empty': 'became empty', length: 'length changed', keys: 'keys changed', value: 'value changed' };
  const WHERE_WORDS = { arg: 'going in', ret: 'coming out', capture: 'captured' };
  const spanName = (spanId, key) => data.spans.find((s) => s.spanId === spanId)?.name || String(key || '').split(/[:#]/).pop() || 'a method';

  function divergenceSentence(dv) {
    const m = spanName(dv.spanId, dv.key);
    return `In ${m} the field ${dv.path} was ${humanShape(dv.before)} before and is ${humanShape(dv.after)} after.`;
  }
  const divergenceQuestion = (dv) => `Here the recorded data first went wrong: in the method ${spanName(dv.spanId, dv.key)} [key: ${dv.key}] the field ${dv.path} changed from ${humanShape(dv.before)} to ${humanShape(dv.after)} (${dv.kind}${dv.reason ? `: ${dv.reason}` : ''}). Why might that happen, is it the cause of the problem, and what should I check? Separate what was recorded from what the code says.`;
  const journeyQuestion = (j) => {
    const hops = j.hops || [];
    const chain = hops.slice(0, 8).map((p) => `${spanName(p.spanId, p.key)} ${WHERE_WORDS[p.where] || p.where}: ${humanShape(p.shape)}${p.change ? ` [${CHANGE_WORDS[p.change] || p.change}]` : ''}`).join(' -> ');
    return `Follow the field ${j.path} through the recorded methods: ${chain || 'no hops recorded'}. Did the data change in a way that explains the problem, and what should I look at? Separate what was recorded from what the code says.`;
  };

  function renderFlow() {
    flowEl.replaceChildren();
    flowEl.setAttribute('role', 'region');
    flowEl.setAttribute('aria-label', 'Data journey');
    const dv = flow.first;
    const card = h('div', dv ? 'dbg-first dbg-first--bad' : 'dbg-first');
    card.append(h('div', 'dbg-sub', 'Where the data first went wrong'));
    if (dv) {
      const body = h('div', 'dbg-first-row');
      const main = h('button', 'dbg-first-main');
      main.type = 'button';
      main.setAttribute('aria-label', `${divergenceSentence(dv)} Select that step.`);
      main.append(h('span', 'dbg-first-text', divergenceSentence(dv)));
      const ba = h('span', 'dbg-first-ba');
      ba.append(h('code', null, humanShape(dv.before)), h('span', 'dbg-arrow', ' → '), h('code', null, humanShape(dv.after)));
      main.append(ba);
      if (dv.reason) main.append(h('span', 'muted dbg-first-reason', dv.reason));
      main.onclick = () => onSelect({ spanId: dv.spanId });
      body.append(main, ask$(`the first data change in ${spanName(dv.spanId, dv.key)}`, divergenceQuestion(dv)));
      card.append(body);
    } else {
      card.append(h('p', 'dbg-first-ok', 'The data kept its shape through every recorded method.'), h('p', 'muted dbg-note', 'Only methods that were recorded are covered; anything that ran outside them is not checked.'));
    }
    flowEl.append(card);

    const journeys = flow.journeys || [];
    if (!journeys.length) return;
    const head = h('div', 'dbg-flow-head');
    head.append(h('div', 'dbg-sub', `Data journey (${plural(journeys.length, 'path')})`));
    if (onFlowCompare) {
      const t = h('button', 'dbg-cmp dbg-flow-cmp', 'Compare with passing run');
      t.type = 'button';
      t.setAttribute('aria-pressed', String(flowCompare));
      t.title = 'Compare each hop against the previous recording of this entry point';
      t.onclick = async () => { flowCompare = !flowCompare; t.setAttribute('aria-pressed', String(flowCompare)); t.disabled = true; try { await onFlowCompare(flowCompare); } finally { t.disabled = false; } };
      head.append(t);
    }
    flowEl.append(head);
    const ul = h('ul', 'dbg-jlist');
    const list = flowAll ? journeys : journeys.slice(0, 6);
    list.forEach((j, idx) => ul.append(journeyRow(j, idx, dv)));
    flowEl.append(ul);
    if (journeys.length > 6) {
      const more = h('button', 'linkish', flowAll ? 'Show fewer' : `Show all ${journeys.length} paths`);
      more.type = 'button';
      more.setAttribute('aria-expanded', String(flowAll));
      more.onclick = () => { flowAll = !flowAll; renderFlow(); flowEl.querySelector('.dbg-flow-more')?.focus(); };
      more.classList.add('dbg-flow-more');
      flowEl.append(more);
    }
  }

  function journeyRow(j, idx, dv) {
    const hops = j.hops || [];
    const id = `${j.path}`;
    const open = flowOpen.has(id);
    const li = h('li', 'dbg-j');
    const top = h('div', 'dbg-j-top');
    const b = h('button', 'dbg-j-main');
    b.type = 'button';
    b.dataset.path = id;
    b.setAttribute('aria-expanded', String(open));
    const changes = hops.filter((p) => p.change).length;
    b.setAttribute('aria-label', `Data journey of ${j.path}: ${plural(hops.length, 'hop')}${changes ? `, ${plural(changes, 'change')}` : ', no change'}. ${open ? 'Collapse' : 'Expand'}.`);
    b.append(h('span', 'dbg-j-caret', open ? '▾' : '▸'), h('code', 'dbg-j-path', j.path), h('span', 'muted', plural(hops.length, 'hop')));
    if (changes) b.append(h('span', 'dbg-badge dbg-badge--error', plural(changes, 'change')));
    b.onclick = () => { if (open) flowOpen.delete(id); else flowOpen.add(id); renderFlow(); [...flowEl.querySelectorAll('.dbg-j-main')].find((x) => x.dataset.path === id)?.focus(); };
    top.append(b, ask$(`the data journey of ${j.path}`, journeyQuestion(j)));
    li.append(top);
    if (open) {
      const ol = h('ol', 'dbg-hops');
      for (const p of hops) {
        const isDv = !!(dv && p.change && p.spanId === dv.spanId && j.path === dv.path);
        const hi = h('li', isDv ? 'dbg-hop dbg-hop--first' : 'dbg-hop');
        const nm = h('button', 'linkish dbg-hop-name', spanName(p.spanId, p.key));
        nm.type = 'button';
        nm.title = 'Show this step';
        nm.onclick = () => onSelect({ spanId: p.spanId });
        hi.append(nm, h('span', 'muted', ` ${WHERE_WORDS[p.where] || p.where}${p.index != null ? ` ${p.index + 1}` : ''}: `), h('code', 'dbg-hop-shape', humanShape(p.shape)));
        if (p.change) hi.append(h('span', 'dbg-badge dbg-badge--error', CHANGE_WORDS[p.change] || p.change));
        if (isDv) hi.append(h('span', 'dbg-badge dbg-badge--first', 'first change'));
        ol.append(hi);
      }
      if (!hops.length) ol.append(h('li', 'muted', 'No hops were recorded for this path.'));
      li.append(ol);
    }
    void idx;
    return li;
  }

  function shapeLabel(d) {
    if (!d || typeof d !== 'object') return '?';
    if (d.t === 'object') return `object{${(d.keys || []).join(', ')}${d.n > (d.keys || []).length ? ', …' : ''}}`;
    if (d.t === 'array') return `array(${d.n}${d.of ? ` of ${d.of}` : ''})`;
    if (d.t === 'string' || d.t === 'bytes') return `${d.t}(${d.n})`;
    return d.redacted ? `${d.t} [redacted]` : d.t;
  }

  function showDiff(diff, via) {
    const lines = diffLines(diff);
    diffBox = h('div', 'dbg-diff');
    diffBox.setAttribute('role', 'region');
    diffBox.setAttribute('aria-label', 'Comparison with the previous run');
    diffBox.append(h('div', 'dbg-sub', 'Compared with the previous run'));
    if (!lines.length) diffBox.append(h('p', 'muted', 'No difference found: the same methods ran, none got noticeably slower and no new errors appeared.'));
    else {
      const ul = h('ul', 'dbg-dlist');
      for (const l of lines.slice(0, 20)) {
        const li = h('li', `dbg-d dbg-d--${l.kind}`);
        li.append(h('span', null, l.text));
        if (l.key) li.append(ask$(String(l.key).split(/[:#]/).pop(), `Compared with the previous run of this trace, ${l.text} [key: ${l.key}] Why might that be, and is it a problem? Separate what was recorded from what the code says.`));
        ul.append(li);
      }
      if (lines.length > 20) ul.append(h('li', 'muted', `… and ${lines.length - 20} more`));
      diffBox.append(ul);
    }
    void via;
    render();
  }

  return {
    el,
    setData(analysis, spans, trace, { compare = false } = {}) {
      data = analysis ? { analysis, spans, trace } : null;
      selectedKey = null; showAll = false; diffBox = null; canCompare = compare;
      flow = null; flowCompare = false; flowAll = false; flowOpen.clear();
      render();
    },
    /** Replace the "compare" outcome: a diff, or a plain-words reason there is none. */
    setDiff(diff, via) { if (data) showDiff(diff, via); },
    setMessage(text) { if (!data) return; diffBox = h('div', 'dbg-diff'); diffBox.append(h('p', 'muted', text)); render(); },
    /** The data journey (investigate/dataflow), or null when the server cannot provide it. */
    setFlow(f) { flow = f && typeof f === 'object' ? f : null; if (data) render(); },
    clear() { data = null; selectedKey = null; diffBox = null; flow = null; flowCompare = false; flowOpen.clear(); render(); },
    get selectedKey() { return selectedKey; },
  };
}
