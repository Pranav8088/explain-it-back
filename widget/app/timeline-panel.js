// PERFORMANCE TIMELINE: nodes for click, API call, backend, database query and response, placed from the recorded
// spans only (flow.requests startMs/durMs, plus span start times from the stored trace). A node that the recording has
// no time for is left out, not made up. "View Details" opens a waterfall of the methods from the server's analysis.
import { h, fmtMs, askButton, getJson, keepFocus, primaryRequest } from './dom.js';
import { ANOMALY_LABEL, spansOfMethod } from '../debugger.js';

/** Timeline nodes from real timing. Exported for tests. `spans` and `t0` come from the stored trace when available. */
export function timelineNodes(state, trace) {
  const flow = state?.flow;
  const r = primaryRequest(flow);
  if (!r) return [];
  const spans = trace?.spansFlat || [];
  const t0 = trace?.t0;
  const rel = (s) => (s && Number.isFinite(t0) ? Math.round((s.t0 - t0) * 10) / 10 : null);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const anomalyBy = new Map((state.analysis?.anomalies || []).map((a) => [a.spanId, a]));
  const crit = new Set(state.analysis?.criticalPath || []);
  const click = spans.find((s) => s.kind === 'dom.event');
  const nodes = [];
  const add = (n) => nodes.push({ critical: !!(n.spanId && crit.has(n.spanId)), anomaly: n.spanId ? anomalyBy.get(n.spanId) : null, ...n });
  add({ key: 'click', label: 'Click', ms: click ? rel(click) : 0, spanId: click?.spanId, tone: 'info', exact: !!click });
  add({ key: 'api', label: 'API Call', ms: r.startMs, spanId: r.spanId, tone: 'ok', sub: `${r.method} ${r.path}`, exact: true });
  const server = r.backend?.serverSpanId ? byId.get(r.backend.serverSpanId) : null;
  if (server) add({ key: 'backend', label: 'Backend', ms: rel(server), spanId: server.spanId, tone: 'ok', sub: fmtMs(server.durMs), exact: true });
  for (const st of r.steps || []) {
    const sp = st.spanId ? byId.get(st.spanId) : null;
    if (st.role === 'database' && sp) add({ key: `db:${st.spanId}`, label: 'DB Query', ms: rel(sp), spanId: st.spanId, tone: st.outcome === 'error' ? 'err' : 'ok', sub: `${st.name} ${fmtMs(st.durMs)}`, exact: true });
  }
  add({ key: 'response', label: 'Response', ms: Math.round((r.startMs + r.durMs) * 10) / 10, spanId: r.spanId, tone: r.failed ? 'err' : 'ok', sub: r.status != null ? String(r.status) : 'no response', exact: true });
  for (const n of nodes) { if (n.anomaly && n.tone === 'ok') n.tone = n.anomaly.kind === 'error' ? 'err' : 'warn'; }
  return nodes.filter((n) => Number.isFinite(n.ms)).sort((a, b) => a.ms - b.ms);
}

export function createTimelinePanel(ctx) {
  const root = h('section', 'pn pn-card pn-tl');
  root.setAttribute('aria-label', 'Performance timeline');
  let state = ctx.state || {};
  let open = false;
  let trace = null;
  let traceFor = null;

  async function ensureTrace() {
    const id = state.traceId || state.flow?.traceId;
    if (!id || traceFor === id) return;
    traceFor = id;
    const res = await getJson(ctx, `trace/get?id=${encodeURIComponent(id)}`);
    if (traceFor !== id) return;
    trace = res.ok ? res.body.trace || null : null;
    keepFocus(root, render);
  }

  function nodesView(nodes) {
    const ol = h('ol', 'pn-nodes');
    ol.setAttribute('aria-label', 'Moments in the interaction, in time order');
    nodes.forEach((n, i) => {
      const li = h('li', `pn-node pn-node--${n.tone}${n.critical ? ' is-critical' : ''}`);
      li.dataset.key = n.key; li.dataset.ms = String(n.ms);
      if (i < nodes.length - 1) { const seg = h('span', `pn-seg pn-seg--${nodes[i + 1].tone}`); seg.setAttribute('aria-hidden', 'true'); li.append(seg); }
      const dot = h('span', 'pn-dot'); dot.setAttribute('aria-hidden', 'true');
      li.append(dot, h('span', 'pn-node-l', n.label), h('span', 'pn-node-ms', fmtMs(n.ms) || '0 ms'));
      if (n.sub) li.append(h('span', 'pn-node-sub', n.sub));
      const flags = [];
      if (n.critical) flags.push('on the critical path');
      if (n.anomaly) flags.push(ANOMALY_LABEL[n.anomaly.kind] || n.anomaly.kind);
      if (flags.length) li.append(h('span', 'pn-node-flag', flags.join(', ')));
      li.setAttribute('aria-label', `${n.label} at ${fmtMs(n.ms) || '0 ms'}${n.sub ? `, ${n.sub}` : ''}${flags.length ? `, ${flags.join(', ')}` : ''}`);
      ol.append(li);
    });
    return ol;
  }

  function waterfall() {
    const a = state.analysis;
    const box = h('div', 'pn-wf');
    const methods = a?.methods || [];
    if (!methods.length) { box.append(h('p', 'pn-empty', 'No method timing is available for this recording.')); return box; }
    const spans = trace?.spansFlat || [];
    const t0 = trace?.t0;
    const crit = new Set(a.criticalPath || []);
    const anomalies = a.anomalies || [];
    const rows = methods.map((m) => {
      const ss = spans.length ? spansOfMethod(m, spans) : [];
      const start = ss.length && Number.isFinite(t0) ? Math.min(...ss.map((s) => s.t0)) - t0 : null;
      const end = ss.length && Number.isFinite(t0) ? Math.max(...ss.map((s) => s.t0 + s.durMs)) - t0 : null;
      return { m, start, end, critical: crit.has(m.key) || ss.some((s) => crit.has(s.spanId)), an: anomalies.filter((x) => x.key === m.key) };
    });
    const placed = rows.some((r) => r.start != null);
    rows.sort((x, y) => (placed ? (x.start ?? 1e12) - (y.start ?? 1e12) : y.m.totalMs - x.m.totalMs));
    const span = placed ? Math.max(0.001, ...rows.map((r) => r.end ?? 0)) : Math.max(0.001, ...rows.map((r) => r.m.totalMs));
    box.append(h('p', 'pn-note', placed ? `Each bar starts when the method first ran and ends when it last finished, over ${fmtMs(span)}.` : 'Bars show total time per method. Start times were not available for this recording.'));
    const ul = h('ul', 'pn-wf-list');
    for (const r of rows.slice(0, 14)) {
      const li = h('li', `pn-wf-row${r.critical ? ' is-critical' : ''}${r.m.errors ? ' is-err' : ''}`);
      li.dataset.key = r.m.key;
      const name = h('button', 'pn-wf-name', r.m.name);
      name.type = 'button'; name.dataset.fk = `wf:${r.m.key}`;
      name.title = r.m.file ? `${r.m.file}${r.m.line ? `:${r.m.line}` : ''}` : r.m.name;
      name.setAttribute('aria-label', `${r.m.name}: ${r.m.calls} call${r.m.calls === 1 ? '' : 's'}, ${fmtMs(r.m.selfMs)} self, ${fmtMs(r.m.totalMs)} total${r.critical ? ', on the critical path' : ''}${r.m.errors ? ', failed' : ''}. Select.`);
      name.onclick = () => { ctx.select?.({ kind: 'method', id: r.m.key }); if (r.m.file) ctx.openSource?.(r.m.file, r.m.line); };
      const track = h('span', 'pn-wf-track'); track.setAttribute('aria-hidden', 'true');
      const bar = h('i', 'pn-wf-bar');
      const left = placed ? ((r.start ?? 0) / span) * 100 : 0;
      const width = placed ? (((r.end ?? 0) - (r.start ?? 0)) / span) * 100 : (r.m.totalMs / span) * 100;
      bar.style.left = `${Math.min(99, Math.max(0, left))}%`;
      bar.style.width = `${Math.max(1, Math.min(100 - left, width))}%`;
      track.append(bar);
      const meta = h('span', 'pn-wf-meta', `${fmtMs(r.m.totalMs)}${r.m.calls > 1 ? ` x${r.m.calls}` : ''}`);
      li.append(name, track, meta);
      if (r.critical) li.append(h('span', 'pn-chip pn-chip--crit', 'critical path'));
      for (const an of r.an) { const b = h('span', `pn-chip pn-chip--${an.kind === 'error' ? 'err' : 'warn'}`, ANOMALY_LABEL[an.kind] || an.kind); b.title = an.reason || ''; li.append(b); }
      li.append(askButton(ctx, r.m.name, `Why did ${r.m.name} take ${fmtMs(r.m.totalMs)} (${fmtMs(r.m.selfMs)} of its own)${r.m.errors ? ' and fail' : ''}? Use only the recorded timing.`));
      ul.append(li);
    }
    box.append(ul);
    if (rows.length > 14) box.append(h('p', 'pn-note', `${rows.length - 14} more methods are not shown. They are in the debugger view.`));
    return box;
  }

  function render() {
    root.replaceChildren();
    const head = h('div', 'pn-head');
    head.append(h('h3', 'pn-title', 'Performance Timeline'));
    const nodes = timelineNodes(state, trace);
    const tg = h('button', 'pn-btn', open ? 'Hide Details' : 'View Details');
    tg.type = 'button'; tg.dataset.fk = 'details'; tg.setAttribute('aria-expanded', String(open)); tg.disabled = !nodes.length && !(state.analysis?.methods || []).length;
    tg.onclick = () => { open = !open; keepFocus(root, render); };
    head.append(tg);
    root.append(head);
    if (!nodes.length) { root.append(h('p', 'pn-empty', state.flow ? 'No request with timing was recorded, so there is no timeline. Nothing is estimated.' : 'No interaction recorded yet.')); }
    else {
      root.append(nodesView(nodes));
      const total = nodes[nodes.length - 1].ms - nodes[0].ms;
      root.append(h('p', 'pn-note', `${fmtMs(total)} from the first to the last recorded moment.${trace ? '' : ' Backend moments appear when the stored trace is available.'}`));
    }
    if (open) root.append(waterfall());
    ensureTrace();
  }

  render();
  return { el: root, update(next) { state = next || ctx.state || {}; keepFocus(root, render); }, destroy() { traceFor = null; root.remove(); } };
}
