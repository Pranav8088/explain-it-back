// SOURCE REFERENCE: the code around the selected step or request, fetched from GET source (redacted by the server,
// restricted to indexed files). The line that ran is marked; the buttons switch between the places a request touched.
import { h, locText, askButton, getJson, keepFocus, selectionOf, primaryRequest } from './dom.js';
import { highlightLine } from './highlight.js';

const STATE_WORD = { observed: 'observed', static: 'code says', unknown: 'unknown', not_observed: 'not observed' };

/** The places a person can look at for the current selection. Exported for tests. */
export function locationsFor(state, s = {}) {
  const flow = state?.flow;
  const reqs = flow?.requests || [];
  const r = Number.isInteger(s.reqIdx) && reqs[s.reqIdx] ? reqs[s.reqIdx] : primaryRequest(flow);
  const out = [];
  // The source route only takes repository-relative paths. A recorded path may be absolute: map it to a known relative
  // path it ends with, else leave it out rather than offer a place that cannot be shown.
  const known = new Set([...(flow?.stages || []).map((x) => x.file), ...reqs.flatMap((q) => [q.frontend?.file, q.backend?.file, q.backend?.handler?.file])].filter((f) => f && !/^([A-Za-z]:|\/)/.test(f)));
  const rel = (f) => (!f || !/^([A-Za-z]:|\/)/.test(f) ? f : [...known].find((k) => f.replace(/\\/g, '/').endsWith(`/${k}`)) || null);
  const push = (key, label, file0, line, st) => { const file = rel(file0); if (file && !out.some((o) => o.key === key)) out.push({ key, label, file, line: line || 1, state: st }); };
  if (s.loc?.file) push('stage', s.loc.label || 'Selected step', s.loc.file, s.loc.line, s.loc.state);
  const w = state?.case?.where;
  if (w?.file) push('where', 'Verdict location', w.file, w.line, 'observed');
  if (r) {
    push('frontend', 'Frontend', r.frontend?.file, r.frontend?.line, r.frontend?.state);
    const b = r.backend || {};
    push('backend', 'Backend', b.handler?.file || b.file, b.handler?.line || b.line, b.state);
    for (const st of (r.steps || []).slice(0, 8)) push(`step:${st.spanId || st.name}`, st.name, st.file, st.line, st.static ? 'static' : 'observed');
  }
  return out;
}

export function createSourcePanel(ctx) {
  const root = h('section', 'pn pn-card pn-src');
  root.setAttribute('aria-label', 'Source reference');
  const sel = selectionOf(ctx);
  let state = ctx.state || {};
  let expanded = false;
  let view = { key: '', status: 'idle' };
  let token = 0;
  const cache = new Map();

  function active() {
    const s = sel.get();
    const list = locationsFor(state, s);
    const pick = (k) => list.find((l) => l.key === k);
    const explicit = s.stage !== undefined || Number.isInteger(s.reqIdx);
    return { list, cur: pick(s.locKey) || (s.loc?.file ? pick('stage') : null) || (explicit ? pick('backend') || pick('frontend') : pick('where') || pick('backend') || pick('frontend')) || list[0] || null };
  }

  async function load(loc) {
    const lines = expanded ? 40 : 8;
    const key = `${loc.file}:${loc.line}:${lines}`;
    if (view.key === key && view.status !== 'idle') return;
    view = { key, status: 'loading' };
    const mine = ++token;
    if (cache.has(key)) { view = { key, status: 'ok', data: cache.get(key) }; return; }
    const res = await getJson(ctx, `source?file=${encodeURIComponent(loc.file)}&line=${loc.line}&context=${lines}`);
    if (mine !== token) return;
    if (res.ok && Array.isArray(res.body.lines)) { cache.set(key, res.body); view = { key, status: 'ok', data: res.body }; } else view = { key, status: 'error', error: res.error || 'The source could not be loaded.' };
    keepFocus(root, render);
  }

  function code(data, loc) {
    const hash = /\.(py|rb|sh)$/.test(data.file || '');
    const box = h('div', 'pn-code-view');
    box.tabIndex = 0;
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', `Code of ${data.file} around line ${data.line}`);
    for (const ln of data.lines) {
      const hit = ln.n === data.line;
      const row = h('div', `pn-ln${hit ? ' is-hit' : ''}`);
      if (hit) row.setAttribute('aria-current', 'location');
      const g = h('span', 'pn-gutter');
      if (hit) { const m = h('span', 'pn-hitmark'); m.setAttribute('aria-hidden', 'true'); g.append(m); }
      g.append(h('span', 'pn-lnno', String(ln.n)));
      const t = h('span', 'pn-ltext');
      if (ln.text) t.append(highlightLine(ln.text, { hash })); else t.append(document.createTextNode(' '));
      row.append(g, t);
      if (hit) { const sr = h('span', 'pn-sr', ' (the line this step points to)'); row.append(sr); }
      box.append(row);
    }
    queueMicrotask(() => { const hit = box.querySelector('.is-hit'); if (hit) box.scrollTop = Math.max(0, hit.offsetTop - box.clientHeight / 2 + hit.offsetHeight / 2); });
    return box;
  }

  function render() {
    root.classList.toggle('is-expanded', expanded);
    root.replaceChildren();
    const { list, cur } = active();
    const head = h('div', 'pn-head');
    head.append(h('h3', 'pn-title', 'Source Reference'));
    const vf = h('button', 'pn-btn', expanded ? 'Collapse' : 'View File');
    vf.type = 'button'; vf.dataset.fk = 'viewfile'; vf.disabled = !cur;
    vf.setAttribute('aria-expanded', String(expanded));
    vf.setAttribute('aria-label', expanded ? 'Show fewer lines of the file' : 'View a larger part of the file');
    vf.onclick = () => { expanded = !expanded; view = { key: '', status: 'idle' }; keepFocus(root, render); };
    head.append(vf);
    root.append(head);
    if (!cur) { root.append(h('p', 'pn-empty', state.flow ? 'No source location is known for this recording. Select a step in the flow once the code index covers it.' : 'No interaction recorded yet.')); return; }
    if (list.length > 1) {
      const sw = h('div', 'pn-locs');
      sw.setAttribute('role', 'group'); sw.setAttribute('aria-label', 'Places this touched');
      for (const l of list) {
        const b = h('button', `pn-loc${l.key === cur.key ? ' is-on' : ''}`, l.label);
        b.type = 'button'; b.dataset.fk = `loc:${l.key}`; b.setAttribute('aria-pressed', String(l.key === cur.key));
        b.title = `${locText(l.file, l.line)} (${STATE_WORD[l.state] || l.state || 'unknown'})`;
        b.onclick = () => { sel.set({ locKey: l.key }); ctx.openSource?.(l.file, l.line); };
        sw.append(b);
      }
      root.append(sw);
    }
    const path = h('div', 'pn-path-row');
    const p = h('code', 'pn-file', locText(cur.file, cur.line)); p.title = cur.file;
    path.append(p, h('span', `pn-chip pn-chip--${cur.state === 'observed' ? 'ok' : 'info'}`, STATE_WORD[cur.state] || 'code says'));
    path.append(askButton(ctx, locText(cur.file, cur.line), `Explain what the code at ${locText(cur.file, cur.line)} does in this flow. Separate what was recorded from what the code says.`));
    root.append(path);
    load(cur);
    if (view.status === 'ok') {
      if (view.data.symbol) root.append(h('p', 'pn-note', `Inside ${view.data.symbol.name} (${view.data.symbol.kind || 'function'}, line ${view.data.symbol.line}).`));
      root.append(code(view.data, cur));
      if (view.data.stale) root.append(h('p', 'pn-note pn-note--warn', 'This file changed since it was indexed, so line numbers may be off. Run: mikiwame index'));
    } else if (view.status === 'error') root.append(h('p', 'pn-empty pn-error', view.error));
    else root.append(h('p', 'pn-empty', 'Loading the code...'));
  }

  const off = sel.on(() => keepFocus(root, render));
  render();
  return { el: root, update(next) { state = next || ctx.state || {}; keepFocus(root, render); }, destroy() { token++; off(); root.remove(); } };
}
