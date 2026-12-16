// The centre panels of the dashboard. Each mount function renders into `el` and returns { update(state), destroy() }.
// `ctx` = { server, headers(), state: { traceId, flow, analysis, dataflow, case, autopilot }, subscribe(fn), ask(q),
//           openSource(file, line), select({ kind, id }) }. Panels mounted with the same ctx share one selection.
import { h } from './dom.js';
import { createFlowPanel } from './flow-panel.js';
import { createRequestsPanel } from './requests-panel.js';
import { createSourcePanel } from './source-panel.js';
import { createTimelinePanel } from './timeline-panel.js';
import { createEvidencePanel } from './evidence-panel.js';

function host(el, ctx, parts, layout) {
  el.classList.add('pn-host');
  const panels = parts.map((make) => make(ctx));
  layout(el, panels.map((p) => p.el));
  const off = typeof ctx.subscribe === 'function' ? ctx.subscribe((s) => { for (const p of panels) p.update(s || ctx.state); }) : null;
  return {
    update(state) { for (const p of panels) p.update(state || ctx.state); },
    destroy() { if (typeof off === 'function') off(); for (const p of panels) p.destroy(); el.classList.remove('pn-host'); },
  };
}

const single = (make) => (el, ctx) => host(el, ctx, [make], (root, [a]) => { a.classList.add('pn-full'); root.replaceChildren(a); });

export const mountRequests = single(createRequestsPanel);
export const mountSource = single(createSourcePanel);
export const mountTimeline = single(createTimelinePanel);
export const mountEvidence = single(createEvidencePanel);

/** Flow on top across the width; requests bottom-left; source bottom-middle with the timeline under it. */
export function mountOverview(el, ctx) {
  return host(el, ctx, [createFlowPanel, createRequestsPanel, createSourcePanel, createTimelinePanel], (root, [flow, reqs, src, tl]) => {
    const grid = h('div', 'pn-grid');
    const mid = h('div', 'pn-col');
    mid.append(src, tl);
    grid.append(flow, reqs, mid);
    root.replaceChildren(grid);
  });
}
