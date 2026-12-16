// The page shell: top bar, sidebar, the centre column (title, tabs, panel area), the status bar, and the three
// side views (Knowledge Graph, Settings, About). It only draws what the state says; app.js owns the data.
import { QUICK_ACTIONS, button, fmtClock, h, icon, plural, redactionOf } from './state.js';

export const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'flow', label: 'Request Flow' },
  { id: 'api', label: 'API Details' },
  { id: 'source', label: 'Source Code' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'evidence', label: 'Evidence' },
];
const NAV = [
  { id: 'investigation', label: 'Investigation', icon: 'play' },
  { id: 'graph', label: 'Knowledge Graph', icon: 'graph' },
  { id: 'settings', label: 'Settings', icon: 'gear' },
  { id: 'about', label: 'About', icon: 'info' },
];
/** Which mount function fills which card, and the card's heading. */
export const CARDS = {
  flow: { title: 'Execution Flow', fn: 'mountOverview' },
  requests: { title: 'API Requests', fn: 'mountRequests' },
  source: { title: 'Source Reference', fn: 'mountSource' },
  timeline: { title: 'Performance Timeline', fn: 'mountTimeline' },
  evidence: { title: 'Evidence', fn: 'mountEvidence' },
};
/** What each tab shows: Overview is the four-card dashboard; the others show one panel full width. */
export const TAB_CARDS = { overview: ['flow', 'requests', 'source', 'timeline'], flow: ['flow'], api: ['requests'], source: ['source'], timeline: ['timeline'], evidence: ['evidence'] };

const row = (k, v, cls) => { const r = h('div', 'kv-row'); r.append(h('dt', null, k), h('dd', cls, v)); return r; };
const list = (rows) => { const d = h('dl', 'kv'); for (const [k, v, c] of rows) d.append(row(k, v, c)); return d; };

/**
 * @param {HTMLElement} root
 * @param {object} o
 * @param {object} o.aiEl      the AI panel element
 * @param {object} o.on        {nav, tab, trace, quick, newQuestion, stop, theme, panel, token}
 */
export function buildShell(root, { aiEl, on }) {
  root.replaceChildren();
  root.className = 'app';

  // ---------- top bar ----------
  const top = h('header', 'topbar');
  const brand = h('div', 'brand');
  const logo = h('span', 'brand-logo'); logo.append(icon('logo', 26));
  const bt = h('div', 'brand-text');
  bt.append(h('div', 'brand-name', 'mikiwame'), h('div', 'brand-tag', 'Understand • Debug • Learn'));
  brand.append(logo, bt);

  const pill = h('div', 'pill');
  pill.setAttribute('role', 'status');
  const dot = h('span', 'dot');
  const pillLabel = h('span', 'pill-label', 'Idle');
  const pillTime = h('span', 'pill-time mono', '');
  const stop = button('btn btn--ghost stop', 'Stop the investigation', () => on.stop(), { text: 'Stop' });
  pill.append(dot, pillLabel, pillTime);
  const mid = h('div', 'topbar-mid'); mid.append(pill, stop);

  const right = h('div', 'topbar-right');
  const pick = h('label', 'picker');
  const pickIcon = icon('app', 16);
  const select = h('select', 'picker-select');
  select.setAttribute('aria-label', 'Investigation');
  select.addEventListener('change', () => on.trace(select.value));
  pick.append(pickIcon, select);
  const aiChip = h('span', 'chip chip--muted ai-conn');
  const aiChipText = h('span', null, 'AI');
  aiChip.append(icon('spark', 14), aiChipText);
  const theme = button('icon-btn theme-btn', 'Switch between dark and light', () => on.theme(), { title: 'Dark or light' });
  const gear = button('icon-btn', 'Settings', () => on.nav('settings'), { title: 'Settings' }); gear.append(icon('gear', 20));
  const help = button('icon-btn', 'About', () => on.nav('about'), { title: 'About' }); help.append(icon('help', 20));
  const panelBtn = button('btn btn--ghost panel-toggle', 'Open the AI explanation', () => on.panel(), { text: 'Explain' });
  panelBtn.prepend(icon('spark', 16));
  right.append(pick, aiChip, panelBtn, theme, gear, help);
  top.append(brand, mid, right);

  // ---------- sidebar ----------
  const side = h('nav', 'sidebar');
  side.setAttribute('aria-label', 'Main');
  const navBtns = {};
  const items = h('ul', 'nav');
  for (const n of NAV) {
    const li = h('li');
    const b = h('button', 'nav-item');
    b.type = 'button';
    b.dataset.nav = n.id;
    b.title = n.label;
    b.append(icon(n.icon, 20), h('span', 'nav-label', n.label));
    b.addEventListener('click', () => on.nav(n.id));
    navBtns[n.id] = b;
    li.append(b);
    items.append(li);
  }
  const quick = h('div', 'quick');
  quick.append(h('h2', 'quick-title', 'Quick Actions'));
  const ql = h('ul', 'quick-list');
  for (const q of QUICK_ACTIONS) {
    const li = h('li');
    const b = h('button', 'quick-item');
    b.type = 'button';
    b.title = q.label;
    b.append(icon(q.icon, 16), h('span', 'nav-label', q.label));
    b.addEventListener('click', () => on.quick(q));
    li.append(b);
    ql.append(li);
  }
  const version = h('div', 'version mono');
  quick.append(ql, version);
  side.append(items, quick);

  // ---------- centre ----------
  const center = h('main', 'center');
  center.id = 'main';
  const views = {};
  for (const id of ['investigation', 'graph', 'settings', 'about']) { views[id] = h('div', `view view--${id}`); views[id].hidden = true; center.append(views[id]); }

  const inv = views.investigation;
  const headRow = h('div', 'inv-top');
  const titleBox = h('div', 'inv-titlebox');
  const titleLine = h('div', 'inv-titleline');
  const title = h('h1', 'inv-title', 'Investigation');
  const status = h('span', 'chip chip--ok inv-status');
  status.hidden = true;
  titleLine.append(title, status);
  const sub = h('p', 'inv-sub', '');
  titleBox.append(titleLine, sub);
  const newQ = button('btn btn--ghost', 'Ask a new question', () => on.newQuestion(), { text: 'New Question' });
  newQ.prepend(icon('chat', 16));
  headRow.append(titleBox, newQ);

  const tabs = h('div', 'tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Investigation views');
  const tabBtns = {};
  for (const t of TABS) {
    const b = h('button', 'tab', t.label);
    b.type = 'button';
    b.id = `tab-${t.id}`;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', 'tabpanel');
    b.addEventListener('click', () => on.tab(t.id));
    tabBtns[t.id] = b;
    tabs.append(b);
  }
  tabs.addEventListener('keydown', (e) => {
    const ids = TABS.map((t) => t.id);
    const cur = ids.findIndex((id) => tabBtns[id].getAttribute('aria-selected') === 'true');
    const next = e.key === 'ArrowRight' ? (cur + 1) % ids.length : e.key === 'ArrowLeft' ? (cur - 1 + ids.length) % ids.length : e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    on.tab(ids[next]);
    tabBtns[ids[next]].focus();
  });
  const tabpanel = h('div', 'tabpanel');
  tabpanel.id = 'tabpanel';
  tabpanel.setAttribute('role', 'tabpanel');
  tabpanel.tabIndex = -1;
  const empty = h('div', 'empty');
  empty.hidden = true;
  inv.append(headRow, tabs, tabpanel, empty);

  // ---------- status bar ----------
  const foot = h('footer', 'statusbar');
  const footLeft = h('div', 'foot-left');
  const footCheck = h('span', 'foot-check'); footCheck.append(icon('check', 14));
  const footText = h('span', 'foot-text', 'Waiting for data');
  footLeft.append(footCheck, footText);
  const shield = h('span', 'chip chip--ok foot-shield');
  shield.hidden = true;
  const shieldText = h('span', null, '');
  shield.append(icon('shield', 14), shieldText);
  foot.append(footLeft, shield);

  // The accessible skip link, then the grid.
  const skip = h('a', 'skip', 'Skip to the investigation');
  skip.href = '#main';
  const scrim = h('div', 'scrim');
  scrim.addEventListener('click', () => on.panel(false));
  root.append(skip, top, side, center, aiEl, foot, scrim);

  // ---------- drawing ----------
  let lastPickKey = '';
  let lastEmptyKey = '';
  const api = {
    center, views, tabpanel, tabBtns, navBtns,

    /** Top bar, sidebar, title, status bar: everything that follows the state. */
    render(s, { elapsed = 0 } = {}) {
      root.dataset.view = s.view;
      for (const [id, b] of Object.entries(navBtns)) { if (id === s.view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
      for (const v of Object.keys(views)) views[v].hidden = v !== s.view;
      for (const [id, b] of Object.entries(tabBtns)) { const on2 = id === s.tab; b.setAttribute('aria-selected', String(on2)); b.tabIndex = on2 ? 0 : -1; if (on2) tabpanel.setAttribute('aria-labelledby', b.id); }

      const armed = s.autopilot && (s.autopilot.state === 'armed' || s.autopilot.watching);
      pill.dataset.active = String(!!armed);
      pillLabel.textContent = armed ? 'Investigation Active' : 'Idle';
      pillTime.textContent = armed ? fmtClock(elapsed) : '';
      stop.disabled = true;
      stop.title = armed ? 'This server has no stop control: the watch ends on its own when its window closes.' : 'Nothing is running.';

      // the picker (rebuilt only when the list changes: an open dropdown must not be reset by a clock tick)
      const pickKey = JSON.stringify(s.traces.map((t) => [t.traceId, t.name, t.t0]));
      if (pickKey !== lastPickKey) {
        lastPickKey = pickKey;
        select.replaceChildren();
        if (!s.traces.length) select.append(Object.assign(h('option', null, 'No investigations yet'), { value: '' }));
        for (const t of s.traces) {
          const o = h('option', null, `${t.name || 'Recorded run'} · ${new Date(t.t0).toLocaleTimeString([], { hour12: false })}`);
          o.value = t.traceId;
          select.append(o);
        }
      }
      select.value = s.traceId || '';
      select.disabled = !s.traces.length;
      pickIcon.parentNode?.setAttribute('title', s.config?.name ? `App: ${s.config.name}` : 'Recent investigations');

      // the AI chip
      const ai = s.config?.readiness?.ai;
      aiChip.className = `chip ai-conn chip--${!ai || !ai.configured ? 'muted' : ai.connected === false ? 'warn' : 'ok'}`;
      aiChipText.textContent = !s.config ? 'AI: unknown' : !ai?.configured && !s.config.ai ? 'No AI' : ai?.connected === false ? 'AI unavailable' : ai?.connected ? 'AI Connected' : 'AI Configured';
      aiChip.title = ai?.message || '';

      version.textContent = s.config?.version ? `v${s.config.version}` : '';

      // title + subtitle (from the real flow)
      const f = s.flow;
      const label = f?.trigger?.label;
      title.textContent = f ? (label ? `${label} Investigation` : `${f.title || 'Recorded run'} Investigation`) : 'Investigation';
      const failed = f?.requests?.some((r) => r.failed);
      status.hidden = !f && !armed;
      status.className = `chip inv-status chip--${armed ? 'warn' : failed ? 'bad' : 'ok'}`;
      status.replaceChildren(icon(armed ? 'play' : failed ? 'bug' : 'check', 14), h('span', null, armed ? 'Watching' : failed ? 'Failure found' : 'Completed'));
      sub.textContent = f
        ? (label ? `You clicked ${/^[a-z]/i.test(label) ? 'the ' : ''}${label}${f.trigger?.tag === 'button' ? ' button' : ''}. Here’s what happened and why.` : `${plural(f.requests.length, 'request')} recorded in ${Math.round(f.durMs)} ms. Here’s what happened and why.`)
        : s.traces.length ? 'Loading the recording…' : 'Nothing has been recorded yet.';

      // empty state
      const none = !s.traces.length && s.loaded;
      empty.hidden = !none;
      tabs.hidden = tpHidden(none);
      tabpanel.hidden = none;
      const emptyKey = none ? s.access : '';
      if (none && emptyKey !== lastEmptyKey) {
        empty.replaceChildren(h('h2', null, s.access === 'denied' ? 'Developer access is needed' : s.access === 'offline' ? 'The mikiwame server is not reachable' : 'No investigations yet'));
        if (s.access === 'denied') {
          empty.append(h('p', null, 'This page needs developer access. Open it from this computer on a server started with developer access, or paste the developer token (it stays in this tab).'));
          const f2 = h('form', 'token-form');
          const inp = h('input'); inp.type = 'password'; inp.setAttribute('aria-label', 'Developer token'); inp.autocomplete = 'off';
          const go = h('button', 'btn', 'Use token'); go.type = 'submit';
          f2.append(inp, go);
          f2.addEventListener('submit', (e) => { e.preventDefault(); on.token(inp.value.trim()); });
          empty.append(f2);
        } else if (s.access === 'offline') empty.append(h('p', null, 'Check the terminal running mikiwame, then reload this page.'));
        else {
          empty.append(h('p', null, 'Start the app through mikiwame, then use it normally. Click Trace in the widget, or let the autopilot watch for a failure:'));
          empty.append(h('pre', 'mono', 'mikiwame start -- npm run dev'));
        }
      }
      lastEmptyKey = emptyKey;

      // status bar: real numbers only
      const reqs = f?.requests?.length ?? 0;
      const flows = f && f.stages?.length ? 1 : 0;
      footCheck.hidden = !f;
      footText.textContent = f ? `Investigation complete • ${plural(reqs, 'request')} captured • ${plural(flows, 'flow')} reconstructed` : armed ? 'Investigation running… waiting for the failure to repeat' : s.loaded ? 'No investigation open' : 'Loading…';
      const r = redactionOf(f);
      shield.hidden = !f;
      if (f) {
        const clean = r.ran && r.leftover === 0;
        shield.className = `chip foot-shield chip--${clean ? 'ok' : r.leftover ? 'warn' : 'muted'}`;
        shieldText.textContent = clean ? 'No sensitive data exposed' : `Sensitive values are redacted${r.masked ? ` (${r.masked})` : ''}`;
        shield.title = clean ? `The server hid ${plural(r.masked, 'value')} before storing this recording, and a second scan found nothing left.` : r.leftover ? 'Some values still look sensitive to the scanner. Check before sharing.' : 'No request data was captured, so there was nothing to scan.';
      }
    },

    renderGraph(s, extra) {
      const v = views.graph;
      v.replaceChildren(h('h1', 'view-title', 'Knowledge Graph'));
      const r = s.config?.readiness;
      if (!s.config) { v.append(h('p', 'muted', 'Waiting for the server.')); return; }
      const ix = r?.index;
      const counts = h('div', 'stats');
      const stat = (n, label, note) => { const c = h('div', 'stat'); c.append(h('div', 'stat-n', n === null || n === undefined ? '–' : String(n)), h('div', 'stat-l', label)); if (note) c.title = note; return c; };
      counts.append(stat(ix?.files, 'files'), stat(ix?.symbols, 'symbols'), stat(null, 'routes', 'This server does not report a route count.'), stat(null, 'edges', 'This server does not report an edge count.'));
      v.append(counts);
      v.append(h('p', 'muted', ix?.ready ? (ix.files === undefined ? 'The code index is ready. Counts need developer access.' : 'Counts are from the code index. Routes and edges are not reported by this server, so no number is shown.') : 'There is no code index yet. Run: mikiwame index'));
      v.append(list([['Code index', ix?.ready ? 'ready' : 'not built'], ['Knowledge graph', r?.knowledge?.ready ? 'ready' : r?.knowledge?.available ? 'not built (run: mikiwame index)' : 'not available on this server']]));
      const routes = [];
      for (const q of s.flow?.requests || []) if (q.backend?.route) routes.push([`${q.method} ${q.backend.route}`, q.backend.handler ? `${q.backend.handler.name}${q.backend.file ? ` · ${q.backend.file}${q.backend.line ? `:${q.backend.line}` : ''}` : ''}` : 'handler not resolved']);
      v.append(h('h2', 'view-sub', 'Routes in this investigation'));
      if (routes.length) v.append(list(routes)); else v.append(h('p', 'muted', 'No route was matched to code in the open investigation. A list of all routes is not available on this server.'));
      if (extra?.report) { v.append(h('h2', 'view-sub', 'Knowledge status')); v.append(h('pre', 'mono report', extra.report)); }
    },

    renderSettings(s) {
      const v = views.settings;
      v.replaceChildren(h('h1', 'view-title', 'Settings'));
      const c = s.config;
      if (!c) { v.append(h('p', 'muted', 'Waiting for the server.')); return; }
      const ai = c.readiness?.ai;
      const co = c.readiness?.consent;
      v.append(h('h2', 'view-sub', 'AI provider'));
      v.append(list([
        ['Status', ai ? `${ai.status}${ai.connected === true ? ' (connected)' : ai.connected === false ? ' (not reachable)' : ''}` : c.ai ? 'configured' : 'not configured'],
        ['Provider', ai?.providerName || 'none'],
        ['Model', ai?.model || 'not set'],
        ...(ai?.baseUrl ? [['Address', ai.baseUrl, 'mono']] : []),
        ...(ai?.message ? [['Details', ai.message]] : []),
      ]));
      v.append(h('p', 'muted', 'To change the provider or model, set the environment variables (or the .env file) of the process running mikiwame, then restart it. This page does not change them.'));
      v.append(h('h2', 'view-sub', 'Consent'));
      v.append(co
        ? list([
          ['Ask before sending code', co.enforced ? 'yes' : 'no (the host application decides)'],
          ['Provider', `${co.provider?.name || 'unknown'}${co.provider?.local ? ' (on this computer)' : co.provider?.host ? ` (${co.provider.host})` : ''}`],
          ['Approved', co.status?.granted ? `yes${co.status.scope ? ` (${co.status.scope})` : ''}` : 'not yet'],
        ])
        : h('p', 'muted', 'Consent state needs developer access.'));
      v.append(h('p', 'muted', 'Approve or revoke in the in-page widget (Settings). Nothing is sent to the AI provider before you approve it.'));
      v.append(h('h2', 'view-sub', 'Access'));
      v.append(list([['Developer access', c.unlocked ? 'unlocked' : 'locked'], ['Mode', String(c.access ?? 'unknown')], ['App', c.name || 'not named']]));
      if (!c.unlocked) {
        const f2 = h('form', 'token-form');
        const inp = h('input'); inp.type = 'password'; inp.setAttribute('aria-label', 'Developer token'); inp.autocomplete = 'off';
        const go = h('button', 'btn', 'Use token'); go.type = 'submit';
        f2.append(inp, go);
        f2.addEventListener('submit', (e) => { e.preventDefault(); on.token(inp.value.trim()); });
        v.append(f2);
      }
    },

    renderAbout(s) {
      const v = views.about;
      v.replaceChildren(h('h1', 'view-title', 'About'));
      v.append(h('p', null, 'mikiwame is a debugger that works by itself. It understands your code, places tracepoints that never pause your app, watches the data flow while you use it, finds where a value first went wrong, and reports a verdict with the evidence.'));
      v.append(list([['Version', s.config?.version ? `v${s.config.version}` : 'not reported by this server'], ['Server', s.server, 'mono'], ['Rust engine', s.config?.readiness?.engine?.version ? `${s.config.readiness.engine.version} (${s.config.readiness.engine.state})` : s.config?.readiness?.engine ? s.config.readiness.engine.state : 'not reported']]));
      v.append(h('p', 'muted', 'Everything on this page is computed on your machine from your own recordings. For setup and the full guide, read README.md in the mikiwame package.'));
    },

    /** Builds the cards of a tab into the tab panel and returns {cardId: bodyElement}. */
    layout(tab) {
      tabpanel.replaceChildren();
      tabpanel.dataset.tab = tab;
      const bodies = {};
      for (const id of TAB_CARDS[tab]) {
        const card = h('section', `card card--${id}`);
        card.setAttribute('aria-labelledby', `card-${id}-t`);
        const t = h('h2', 'card-title', CARDS[id].title);
        t.id = `card-${id}-t`;
        const body = h('div', 'card-body');
        body.dataset.panel = id;
        card.append(t, body);
        tabpanel.append(card);
        bodies[id] = body;
      }
      return bodies;
    },
    /** The clock only: cheap enough to run every second. */
    tick(elapsed) { if (pill.dataset.active === 'true') pillTime.textContent = fmtClock(elapsed); },
    setThemeIcon(mode) { theme.replaceChildren(icon(mode === 'light' ? 'moon' : 'sun', 20)); },
    focusTab: (id) => tabBtns[id]?.focus(),
  };
  function tpHidden(none) { return none; }
  return api;
}
