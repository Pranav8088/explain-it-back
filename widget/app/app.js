// mikiwame dashboard: boot, state, polling, tabs and the contract with the centre panels (widget/app/panels.js).
// All data comes from the server's /explain routes. Nothing here is sample data.
import { createAiPanel } from './ai-panel.js';
import { TAB_PANEL, buildShell } from './shell.js';
import { createApi, createStore, h, makeHeaders, serverBase, storeToken } from './state.js';

const THEME_KEY = 'mikiwame:theme';
const POLL_MS = 3000;
const DEFAULT_WATCH_MS = 90_000;

const server = serverBase();
const headers = makeHeaders();
const api = createApi({ server, headers });
const root = document.getElementById('app');

const store = createStore({
  server, config: null, loaded: false, access: 'ok',
  traces: [], traceId: null, manual: false,
  trace: null, flow: null, analysis: null, dataflow: null, case: null, autopilot: null,
  avail: { case: null, autopilot: null }, // false = this server has no such route (hidden, not an error)
  view: 'investigation', tab: 'overview', source: null, selection: null, errors: {},
});
const { state } = store;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- theme ----------
const effectiveTheme = () => document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
function applyTheme(mode) {
  if (mode) document.documentElement.dataset.theme = mode; else delete document.documentElement.dataset.theme;
  shell.setThemeIcon(effectiveTheme());
}

// ---------- the AI panel and the shell ----------
const panelOpen = (on) => { root.dataset.panel = on ? 'open' : ''; };
const ai = createAiPanel({ server, headers, traceId: () => state.traceId, onOpen: () => panelOpen(true) });
ai.el.addEventListener('ai-close', () => { panelOpen(false); root.querySelector('.panel-toggle')?.focus(); });
const shell = buildShell(root, {
  aiEl: ai.el,
  on: {
    nav: (view) => setView(view),
    tab: (tab) => setTab(tab),
    trace: (id) => { if (id) { store.set({ manual: true }); selectTrace(id); } },
    quick: (q) => ai.ask(q.question),
    newQuestion: () => ai.focusInput(),
    stop: () => {},
    theme: () => { const next = effectiveTheme() === 'dark' ? 'light' : 'dark'; try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ } applyTheme(next); },
    panel: (force) => { const on = force === undefined ? root.dataset.panel !== 'open' : !!force; panelOpen(on); if (on) ai.focusInput(); },
    token: (t) => { storeToken(t); store.set({ access: 'ok', loaded: false }); pollConfig(); pollTraces(); },
  },
});
try { applyTheme(localStorage.getItem(THEME_KEY) || null); } catch { applyTheme(null); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && root.dataset.panel === 'open') { panelOpen(false); root.querySelector('.panel-toggle')?.focus(); } });

// ---------- navigation (the hash keeps a view and tab linkable) ----------
const VIEWS = ['investigation', 'graph', 'settings', 'about'];
function setView(view) { if (VIEWS.includes(view)) { store.set({ view }); writeHash(); } }
function setTab(tab) { if (TAB_PANEL[tab]) { store.set({ tab, view: 'investigation' }); writeHash(); } }
function writeHash() { const v = state.view === 'investigation' ? `investigation/${state.tab}` : state.view; if (location.hash !== `#${v}`) history.replaceState(null, '', `#${v}`); }
function readHash() {
  const [v, t] = location.hash.slice(1).split('/');
  const patch = {};
  if (VIEWS.includes(v)) patch.view = v;
  if (t && TAB_PANEL[t]) patch.tab = t;
  if (Object.keys(patch).length) store.set(patch);
}
addEventListener('hashchange', readHash);

// ---------- the contract with the centre panels ----------
const ctx = {
  server,
  headers,
  state,
  subscribe: (fn) => store.subscribe(fn),
  ask: (question) => ai.ask(question),
  openSource(file, line) {
    store.set({ source: { file, line: Number(line) || 1 } });
    if (state.tab !== 'overview' && state.tab !== 'source') setTab('source'); else if (state.view !== 'investigation') setView('investigation');
  },
  select(sel) { store.set({ selection: sel && sel.kind ? { kind: sel.kind, id: sel.id } : null }); },
};

let panels = null; // the module from ./panels.js once it loads
let panelTries = 0;
let cleanups = [];
async function loadPanels() {
  try {
    panels = await import(panelTries ? `./panels.js?retry=${panelTries}` : './panels.js');
    mountTab();
  } catch {
    panels = null;
    if (++panelTries < 15) setTimeout(loadPanels, 4000);
  }
}
async function mountTab() {
  for (const fn of cleanups) { try { fn(); } catch { /* a panel's cleanup must not break the page */ } }
  cleanups = [];
  const tab = state.tab;
  const body = shell.layout(tab);
  const kind = TAB_PANEL[tab];
  let mount = panels?.[kind];
  if (kind === 'flow' && panels) { // the flow diagram alone: its factory is exported by the panel module
    try { const { createFlowPanel } = await import('./flow-panel.js'); mount = (el, c) => { const p = createFlowPanel(c); p.el.classList.add('pn-full'); el.replaceChildren(p.el); const off = c.subscribe((s) => p.update(s || c.state)); p.update(c.state); return () => { off(); p.destroy(); }; }; } catch { mount = null; }
  }
  if (state.tab !== tab) return; // the tab changed while the module loaded
  if (typeof mount !== 'function') { body.append(h('p', 'muted loading-panels', panels ? 'This panel is not available in this build.' : 'Loading panels\u2026')); return; }
  try {
    const out = mount(body, ctx);
    if (typeof out === 'function') cleanups.push(out);
    else if (typeof out?.destroy === 'function') cleanups.push(() => out.destroy());
    queueMicrotask(() => store.set({})); // panels draw on change: give the new ones the current state
  } catch (e) {
    console.error('mikiwame: a panel failed', e);
    body.replaceChildren(h('p', 'muted', `This panel could not be drawn: ${e.message}`));
  }
}

// ---------- data ----------
let detailCtrl = null;
async function loadDetails(id) {
  detailCtrl?.abort();
  const ctrl = detailCtrl = new AbortController();
  const { signal } = ctrl;
  const q = encodeURIComponent(id);
  const get = (path) => api(path, { signal });
  const stale = () => signal.aborted || state.traceId !== id;
  store.set({ trace: null, flow: null, analysis: null, dataflow: null, case: null, errors: {} });
  const tasks = [
    get(`trace/get?id=${q}`).then((r) => { if (!stale()) store.set({ trace: r.ok ? r.data.trace : null }); }),
    get(`investigate/flow?id=${q}`).then((r) => { if (!stale()) store.set({ flow: r.ok ? r.data.flow : null, errors: { ...state.errors, ...(r.ok ? {} : { flow: r.data?.error || `Request failed (${r.status})` }) } }); }),
    get(`investigate/analyze?id=${q}`).then((r) => { if (!stale()) store.set({ analysis: r.ok ? r.data : null }); }),
    get(`investigate/dataflow?id=${q}`).then((r) => { if (!stale()) store.set({ dataflow: r.ok ? r.data : null }); }),
    get(`investigate/case?id=${q}`).then((r) => { if (!stale()) store.set({ case: r.ok ? r.data.case ?? r.data : null, avail: { ...state.avail, case: r.status === 404 && /not found/i.test(r.data?.error || 'not found') && !/trace/i.test(r.data?.error || '') ? false : state.avail.case ?? true } }); }),
  ];
  try { await Promise.all(tasks); } catch (e) { if (e?.name !== 'AbortError') throw e; }
}
function selectTrace(id) {
  if (state.traceId === id) return;
  store.set({ traceId: id, source: null, selection: null });
  loadDetails(id);
}

async function pollTraces() {
  if (document.hidden) return;
  const r = await api('trace/list?limit=50').catch(() => null);
  if (!r) return;
  if (r.status === 403) { store.set({ access: 'denied', loaded: true, traces: [] }); return; }
  if (r.status === 0) { store.set({ access: 'offline', loaded: true }); return; }
  if (!r.ok) { store.set({ loaded: true }); return; }
  const traces = r.data.traces || [];
  const patch = { access: 'ok', loaded: true };
  if (!same(traces, state.traces)) patch.traces = traces;
  store.set(patch);
  const newest = traces[0]?.traceId || null;
  const pick = state.manual && traces.some((t) => t.traceId === state.traceId) ? state.traceId : newest;
  if (pick && pick !== state.traceId) selectTrace(pick);
  else if (pick) {
    // The same recording grew (more spans arrived): reload its views.
    const t = traces.find((x) => x.traceId === pick);
    if (t && state.trace && t.spans !== state.trace.spans) loadDetails(pick);
  }
}

async function pollConfig() {
  const r = await api('config').catch(() => null);
  if (r?.ok && !same(r.data, state.config)) store.set({ config: r.data });
  else if (r && !r.ok && r.status === 0) store.set({ access: 'offline' });
}

// The clock counts only while the autopilot is armed or watching; otherwise it says Idle.
let armedSince = null;
const active = () => !!state.autopilot && (state.autopilot.state === 'armed' || !!state.autopilot.watching);
async function pollAutopilot() {
  if (document.hidden || state.avail.autopilot === false || state.access !== 'ok') return;
  const r = await api('investigate/autopilot').catch(() => null);
  if (!r) return;
  if (r.status === 404) { store.set({ avail: { ...state.avail, autopilot: false }, autopilot: null }); return; }
  if (!r.ok) return;
  if (!same(r.data, state.autopilot)) store.set({ autopilot: r.data, avail: { ...state.avail, autopilot: true } });
}
store.subscribe(() => { if (active() && armedSince === null) armedSince = Date.now(); else if (!active()) armedSince = null; });
const elapsed = () => {
  if (armedSince === null) return 0;
  const left = state.autopilot?.windowEndsAt ? state.autopilot.windowEndsAt - Date.now() : null; // when the window length is known, count from its start
  return left !== null && left <= DEFAULT_WATCH_MS ? Math.max(0, (DEFAULT_WATCH_MS - left) / 1000) : (Date.now() - armedSince) / 1000;
};
setInterval(() => shell.tick(elapsed()), 1000);

let graphReport = null;
async function loadGraphReport() {
  const r = await api('knowledge', { method: 'POST', body: { report: 'status' } }).catch(() => null);
  graphReport = r?.ok && typeof r.data.text === 'string' ? r.data.text : null;
  if (state.view === 'graph') shell.renderGraph(state, { report: graphReport });
}

// ---------- drawing ----------
let last = { view: null, tab: null, config: '', flow: null };
store.subscribe((s) => {
  const prev = last;
  last = { view: s.view, tab: s.tab, config: s.config, flow: s.flow };
  shell.render(s, { elapsed: elapsed() });
  if (s.view !== prev.view || (s.view !== 'investigation' && (s.flow !== prev.flow || !same(s.config, prev.config)))) {
    if (s.view === 'graph') { shell.renderGraph(s, { report: graphReport }); loadGraphReport(); }
    if (s.view === 'settings') shell.renderSettings(s);
    if (s.view === 'about') shell.renderAbout(s);
  }
  if (s.view === 'investigation' && (s.tab !== prev.tab || prev.view !== 'investigation')) mountTab();
});

// ---------- boot ----------
readHash();
store.set({});
loadPanels();
pollConfig();
pollTraces();
pollAutopilot();
setInterval(pollTraces, POLL_MS);
setInterval(pollAutopilot, POLL_MS);
setInterval(pollConfig, 20_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollTraces(); pollAutopilot(); } });
