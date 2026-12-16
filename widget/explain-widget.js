// <explain-widget> — floating panel that explains and debugs the app on screen.
//
// With a server (recommended):  <explain-widget server="/explain"></explain-widget>
//   A developer tool: it needs a developer token unless the server is in local open mode, and then explains the
//   code behind what is on screen — what / how / why / design / improvements / end-to-end flow / quiz.
// Without a server: page-only explanations through proxy-url="https://.../ask" (the key stays on your server).
// Other attributes: provider="anthropic|openai"  model="..."
// UNSAFE, local experiments only: the attribute unsafe-direct-browser makes the page call the AI provider itself with a key
// typed into Settings. That key is then readable by every script on the page. It is kept in memory only (gone on reload),
// never in localStorage or sessionStorage. Do not use it on a shared, deployed or production page.
import { ask, defaultModel } from '../src/llm.js';
import { parseIntent, performIntent } from '../src/nav.js';
import { collectPageContext, buildSystemPrompt } from '../src/context.js';
import { QUIZ_RULES, isQuizRequest, parseQuizCommand, quizStart, quizTurn } from '../src/quiz.js';
import { renderMarkdown } from '../src/markdown.js';
import { collectScreen } from './runtime.js';
import { renderInvestigation } from './investigation.js';
import { createBrowserTracer } from './trace.js';
import { createWorkspace } from './workspace.js';

const SETTINGS_KEY = 'explain-it-back:settings';
const CHAT_KEY = 'explain-it-back:chat';
// API keys and developer tokens: kept for this browser tab only (sessionStorage) unless the user ticks
// "Remember on this device". localStorage is readable by any script on the page, forever.
const SECRETS_KEY = 'explain-it-back:secrets';
// The user's own prompt library (one list with a server, one for page-only use). Absent = the defaults (STARTERS).
const PROMPTS_KEY = 'explain-it-back:prompts';
// Where the docked panel sits: width in px, and whether it pushes the page aside instead of covering it.
const LAYOUT_KEY = 'explain-it-back:layout';
const DOCK_MIN = 360;
const DOCK_DEFAULT = 520;
const QUIZ_LENGTH = 3;
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
// Question lenses fill the message box with an editable question; tools act immediately.
const ASK_LENSES = [
  ['explain', 'Explain'], ['what', 'What'], ['how', 'How'], ['why', 'Why'], ['design', 'Design'],
  ['improve', 'Improve'], ['bugs', 'Bugs'], ['flow', 'Flow'],
];
// What each lens asks, for its tooltip.
const LENS_TITLE = {
  explain: 'Explain it: what, how, why, design, improvements', what: 'What it does', how: 'How it works, step by step',
  why: 'Why it is built this way', design: 'Design and engineering decisions', improve: 'How to make it better',
  bugs: 'Find bugs in it and the code it runs', flow: 'Trace the full flow, end to end',
};
// Quiz lives in the composer (its own button), so it is not repeated here.
const TOOL_LENSES = [['overview', 'Architecture overview'], ['record', 'Trace a click: its requests and code'], ['screen', 'Map this screen']];
// Line icons (24px grid, stroke = currentColor, so they follow the theme). Constant markup only: never built from data.
const svg = (body) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
const ICONS = {
  select: svg('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'),
  quiz: svg('<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1"/><path d="m9 13 2 2 4-4"/>'),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/>'),
  send: svg('<path d="M4 12 20 4l-4 16-4-7-8-1z"/><path d="m12 13 8-9"/>'),
  settings: svg('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  record: svg('<circle cx="12" cy="12" r="8"/><circle class="icon-fill" cx="12" cy="12" r="3.5"/>'),
  screen: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>'),
  overview: svg('<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2h12v2"/>'),
  check: svg('<path d="m5 12 5 5 9-10"/>'),
  dock: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'),
  newChat: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8.5v7M8.5 12h7"/>'),
  edit: svg('<path d="M12 20h8"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  prompts: svg('<path d="M7 3h10a1 1 0 0 1 1 1v17l-6-4-6 4V4a1 1 0 0 1 1-1z"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  stop: svg('<rect class="icon-fill" x="7" y="7" width="10" height="10" rx="1.5"/>'),
};
// Default prompts. The user can edit, delete and add their own (Prompts button); the empty chat shows them too.
// Clicking one fills the message box to edit; nothing is sent until the user sends it.
const STARTERS = {
  user: ['What is this page for?', 'How do I use this page?', 'What happens when I submit this form?'],
  dev: ['How does this page work, end to end?', 'Which API calls does this page make?', 'Where is the data for this page stored?'],
};
const PROMPT_MAX = 500;
const TOOL_ICON = { overview: 'overview', quiz: 'quiz', record: 'record', screen: 'screen' };
/** An icon as a DOM node (from the constant markup above). */
const iconNode = (name) => document.createRange().createContextualFragment(ICONS[name]);
const DEV_LENSES = [...ASK_LENSES, ...TOOL_LENSES];
const LENS_LABEL = Object.fromEntries(DEV_LENSES);
const LENS_QUESTION = {
  explain: (s) => `Explain ${s}.`,
  what: (s) => `What does ${s} do?`,
  how: (s) => `How does ${s} work, step by step?`,
  why: (s) => `Why is ${s} built this way?`,
  design: (s) => `What are the design and engineering decisions behind ${s}?`,
  improve: (s) => `How could ${s} be made better?`,
  flow: (s) => `Trace the full flow of ${s}, end to end.`,
  bugs: (s) => `Find bugs in ${s} and the code it runs.`,
};
const DEFAULT_PLACEHOLDER = 'Ask about this page, or "go to pricing"…';

// All styling lives in widget/explain-widget.css (design tokens, light/dark themes, responsive rules).
const STYLESHEET = new URL('./explain-widget.css', import.meta.url).href;
const STATUS_LABEL = { verified: 'verified', inferred: 'inferred', missing: 'missing', unresolved: 'unresolved', not_detected: 'not detected', not_applicable: 'n/a' };

// Launcher: the conventional chat bubble, drawn in the same line style as the other icons.
const ICON = svg('<path d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4 19.5l1.3-4.4A7.5 7.5 0 1 1 20 11.5z"/><path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01"/>');

const isTypedField = (el) => /^(input|textarea|select)$/i.test(el?.tagName || '') && !['submit', 'button', 'reset', 'image'].includes(String(el.type || '').toLowerCase());

const INLINE_EVENTS = ['onclick', 'onsubmit', 'onchange', 'oninput'];

/** What the server needs to find a clicked element in the code. */
export function describeElement(el) {
  if (!el || !el.tagName) return null;
  const target = el.closest?.('button, a, input, select, textarea, label, [id], [data-testid], [data-test], [data-cy], [role], [aria-label], h1, h2, h3, h4') || el;
  const attr = (n) => target.getAttribute?.(n) || undefined;
  const connected = target.isConnected !== false;
  // Context that tells apart identical buttons ("Save" in Edit Item vs Add User): dialog title, nearest heading, form labels.
  const near = [];
  const txt = (n) => n?.textContent?.replace(/\s+/g, ' ').trim();
  const dialog = connected ? target.closest?.('[role="dialog"], dialog, [aria-modal="true"]') : null;
  if (dialog) near.push(dialog.getAttribute('aria-label'), txt(dialog.querySelector('h1, h2, h3, h4, [role="heading"]')));
  const form = connected ? target.closest?.('form') : null;
  if (form) near.push(form.getAttribute('aria-label'), ...[...form.querySelectorAll('label, legend')].slice(0, 4).map(txt));
  if (connected && typeof document !== 'undefined') {
    const headings = [...document.querySelectorAll('h1, h2, h3, h4')].filter((h) => h.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
    near.push(txt(headings.at(-1)));
  }
  const path = [];
  if (connected) {
    let cur = target.parentElement;
    while (cur && path.length < 4 && cur !== document.body && cur !== document.documentElement) {
      const tag = cur.tagName.toLowerCase();
      const id = cur.id ? `#${cur.id}` : '';
      const role = !id && cur.getAttribute?.('role') ? `[role="${cur.getAttribute('role')}"]` : '';
      path.push(`${tag}${id}${role}`.slice(0, 60));
      cur = cur.parentElement;
    }
  }
  const classes = typeof target.className === 'string'
    ? target.className.trim().split(/\s+/).filter(Boolean).slice(0, 8).map((c) => c.slice(0, 40))
    : undefined;
  const events = INLINE_EVENTS
    .map((n) => (attr(n) ? `${n}: ${attr(n).replace(/\s+/g, ' ').trim().slice(0, 60)}` : null))
    .filter(Boolean);
  return {
    near: [...new Set(near.filter((s) => s && s.length <= 80))].slice(0, 6),
    tag: target.tagName?.toLowerCase(),
    // A field's value is what the user typed: never sent. Button-like inputs keep their value (it is their label).
    text: (isTypedField(target) ? '' : (target.innerText || target.textContent || target.value || '')).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined,
    id: target.id || undefined,
    testId: attr('data-testid') || attr('data-test') || attr('data-cy'),
    ariaLabel: attr('aria-label'),
    name: attr('name'),
    placeholder: attr('placeholder'),
    href: attr('href'),
    role: attr('role'),
    type: attr('type'),
    ...(classes?.length ? { classes } : {}),
    ...(path.length ? { path } : {}),
    ...(events.length ? { events } : {}),
    ...(form && form !== target ? { form: { id: form.id || undefined, ariaLabel: form.getAttribute('aria-label') || undefined, name: form.getAttribute('name') || undefined } } : {}),
  };
}

class ExplainWidget extends HTMLElement {
  #pickStop = null;
  #configSeq = 0;
  #configPromise = null;
  #reqSeq = 0;
  #pendingCtrl = null;
  #sessionEpoch = 0;
  #activeRec = null;

  connectedCallback() {
    if (this.shadowRoot) return;
    this.history = [];
    this.msgs = [];
    this.selected = null;
    this.selectedSnapshot = null;
    this.picking = false;
    this.server = this.getAttribute('server')?.replace(/\/+$/, '') || null;
    this.config = null;
    this.settings = this.#load(localStorage, SETTINGS_KEY, {});
    this.secrets = this.#loadSecrets();
    this.queue = Promise.resolve();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <link rel="stylesheet" href="${STYLESHEET}">
      <button id="fab" aria-label="Open mikiwame" aria-expanded="false" aria-controls="panel" title="Ask about this page" hidden>${ICON}<span class="fab-label">Explain</span></button>
      <div id="pick-outline" hidden aria-hidden="true"></div>
      <section id="panel" hidden aria-label="mikiwame panel" data-state="IDLE">
        <div id="resize" role="separator" aria-orientation="vertical" aria-label="Resize the panel (arrow keys)" aria-valuemin="${DOCK_MIN}" tabindex="0"></div>
        <header><span>Explain this page</span>
          <button id="push" type="button" aria-pressed="false" aria-label="Push the page aside" title="Push the page aside instead of covering it">${ICONS.dock}</button>
          <button id="new-chat" aria-label="New chat" title="New chat: clear this conversation">${ICONS.newChat}</button>
          <button id="gear" aria-label="Settings" aria-expanded="false" aria-controls="settings" title="Settings">${ICONS.settings}</button>
          <button id="close" aria-label="Close" title="Close">${ICONS.close}</button></header>
        <div id="settings" hidden>
          <label data-direct>Provider <select id="provider"><option value="gemini">Google Gemini</option><option value="openai">OpenAI</option><option value="anthropic">Anthropic Claude</option><option value="openai-compatible">OpenAI-compatible / custom</option></select></label>
          <label data-direct data-baseurl>Base URL <input id="baseurl" placeholder="https://... (for OpenAI-compatible / local)"></label>
          <label data-direct>API key <input id="key" type="password" autocomplete="off" placeholder="UNSAFE: kept in memory until you reload"></label>
          <p data-direct class="eib-warn">Unsafe direct mode: any script on this page can read this key. Local experiments only, never on a shared or production page. Safer: run <code>mikiwame serve</code> and set <code>server=...</code>.</p>
          <label data-direct>Model <input id="model" placeholder="default"></label>
          <label data-server>Developer token <input id="devtoken" type="password" autocomplete="off" placeholder="unlocks mikiwame"></label>
          <label><input id="speak" class="eib-check" type="checkbox"> Read answers aloud</label>
          <button id="save">Save</button>
        </div>
        <div id="autopilot" hidden role="status" aria-live="polite" style="padding:6px 16px;font-size:12px;border-bottom:1px solid currentColor"></div>
        <nav id="views" role="tablist" aria-label="Views" hidden>
          <button id="tab-explain" role="tab" aria-selected="true" aria-controls="view-explain" type="button">Explain</button>
          <button id="tab-traces" role="tab" aria-selected="false" aria-controls="view-traces" tabindex="-1" type="button">Traces</button>
          <button id="tab-status" role="tab" aria-selected="false" aria-controls="view-status" tabindex="-1" type="button">Status</button>
        </nav>
        <div id="view-explain" role="tabpanel" aria-labelledby="tab-explain">
        <div id="readiness" hidden role="status" aria-live="polite"></div>
        <div id="lenses" hidden role="toolbar" aria-label="Explain lenses"></div>
        <div id="target" hidden><span id="target-label"></span><button id="target-clear" type="button" aria-label="Clear selected element" title="Clear selection">${ICONS.close}</button></div>
        <div id="log" role="log" aria-live="polite"></div>
        <footer>
          <div id="composer-lens" class="composer-lens" hidden>
            <span class="composer-lens__label">Lens: <strong id="composer-lens-name"></strong></span>
            <span class="composer-lens__hint" id="composer-hint">Edit it, then press Enter. Esc removes the lens.</span>
            <button id="composer-lens-clear" type="button" aria-label="Remove lens" title="Remove lens">${ICONS.close}</button>
          </div>
          <div id="prompts" hidden role="region" aria-label="Saved prompts">
            <div class="prompts-head"><span>Prompts</span><button id="prompt-reset" type="button" title="Put back the default prompts">Reset to defaults</button></div>
            <ul id="prompt-list"></ul>
            <button id="prompt-add" type="button">${ICONS.plus}<span>Add prompt</span></button>
          </div>
          <div class="composer-row">
            <button id="prompt-toggle" class="icon-button" type="button" aria-label="Prompts" aria-expanded="false" aria-controls="prompts" title="Saved prompts: use, edit or add">${ICONS.prompts}</button>
            <button id="pick" class="icon-button" title="Select an element on the page to explain" aria-label="Select an element">${ICONS.select}</button>
            <button id="quiz" class="icon-button" title="Quiz me: explain it back" aria-label="Quiz me">${ICONS.quiz}</button>
            <button id="mic" class="icon-button" title="Speak" aria-label="Speak" hidden>${ICONS.mic}</button>
            <textarea id="input" rows="1" aria-label="Message" aria-describedby="composer-hint"></textarea>
            <button id="stop" class="icon-button icon-button--stop" aria-label="Stop the answer" title="Stop the answer" hidden>${ICONS.stop}</button>
            <button id="send" class="icon-button icon-button--primary" aria-label="Send" title="Send (Enter)">${ICONS.send}</button>
          </div>
        </footer>
        </div>
        <div id="view-traces" role="tabpanel" aria-labelledby="tab-traces" hidden>
          <div class="tv-bar">
            <button id="trace-record" type="button" aria-pressed="false" class="tv-primary">Trace a click</button>
            <button id="trace-refresh" type="button">Refresh</button>
            <button id="trace-clear" type="button">Clear</button>
          </div>
          <p id="trace-note" role="status" hidden></p>
          <div class="tv-body">
            <section class="tv-left" aria-label="Traces">
              <input id="trace-filter" type="search" placeholder="Filter traces (name, request, source)" aria-label="Filter traces" autocomplete="off" spellcheck="false">
              <ul id="trace-list" role="listbox" aria-label="Recorded traces"></ul>
              <p id="trace-nomatch" class="empty" hidden>No trace matches this filter.</p>
              <p id="trace-empty" class="empty">No traces yet. Run your app with <code>mikiwame trace -- node server.js</code>, choose <strong>Trace a click</strong>, then click something on the page.</p>
              <div id="trace-head" hidden></div>
              <ul id="trace-tree" role="tree" aria-label="Steps of the selected trace"></ul>
              <details id="trace-coverage" hidden></details>
            </section>
            <section class="tv-right" aria-label="Selected step">
              <div id="invest" hidden></div>
              <div id="invest-consent"></div>
              <div id="span-detail"></div>
              <div id="span-source"></div>
            </section>
          </div>
        </div>
        <div id="view-status" role="tabpanel" aria-labelledby="tab-status" hidden>
          <div class="tv-bar"><button id="status-refresh" type="button">Refresh</button></div>
          <div id="status-body"></div>
        </div>
      </section>`;
    const $ = (id) => root.getElementById(id);
    this.$ = $;
    const sheet = root.querySelector('link[rel="stylesheet"]');
    const reveal = () => { $('fab').hidden = false; };
    sheet.addEventListener('load', reveal, { once: true });
    sheet.addEventListener('error', reveal, { once: true });
    setTimeout(reveal, 1500);
    // Keyboard: Escape cancels the active transient interaction first (picker, recorder, settings), else closes the panel.
    $('panel').addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.picking) {
        e.preventDefault();
        e.stopPropagation();
        this.#stopPick();
        $('input').focus();
        return;
      }
      if (this.tracer?.active) {
        e.preventDefault();
        e.stopPropagation();
        this.tracer.cancel();
        return;
      }
      if (!$('prompts').hidden) {
        e.preventDefault();
        e.stopPropagation();
        this.#togglePrompts(false);
        $('prompt-toggle').focus();
        return;
      }
      if (!$('settings').hidden) {
        e.preventDefault();
        e.stopPropagation();
        $('settings').hidden = true;
        $('gear').setAttribute('aria-expanded', 'false');
        $('gear').focus();
        return;
      }
      this.#toggle(false);
      $('fab').focus();
    });
    $('fab').onclick = () => this.#toggle();
    $('close').onclick = () => this.#toggle(false);
    $('gear').onclick = () => { $('settings').hidden = !$('settings').hidden; $('gear').setAttribute('aria-expanded', String(!$('settings').hidden)); };
    $('save').onclick = () => this.#saveSettings();
    $('send').onclick = () => this.#submit();
    $('stop').onclick = () => this.#stopAnswer();
    $('new-chat').onclick = () => this.#newChat();
    $('prompt-toggle').onclick = () => this.#togglePrompts();
    $('prompt-add').onclick = () => this.#editPrompt(null);
    $('prompt-reset').onclick = () => { this.#storePrompts(null); this.#renderPrompts(); this.#refreshStarters(); };
    $('input').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.#submit(); return; }
      if (e.key === 'Escape' && this.composeLens) { e.preventDefault(); e.stopPropagation(); this.#setComposeLens(null, { keepText: true }); }
    };
    $('input').placeholder = DEFAULT_PLACEHOLDER;
    $('input').oninput = () => this.#autosize();
    $('composer-lens-clear').onclick = () => { this.#setComposeLens(null, { keepText: true }); $('input').focus(); };
    $('pick').onclick = () => this.#togglePick();
    $('target-clear').onclick = () => this.#clearSelection();
    $('quiz').onclick = () => (this.quiz ? this.send('stop quiz') : this.send('quiz me'));
    if (SpeechRec) {
      $('mic').hidden = false;
      $('mic').onclick = () => this.#listen();
    }
    for (const lbl of root.querySelectorAll('[data-direct]')) lbl.hidden = !this.#directMode();
    for (const lbl of root.querySelectorAll('[data-server]')) lbl.hidden = !this.server;
    for (const [group, list] of [['Ask', ASK_LENSES], ['Tools', TOOL_LENSES]]) {
      const g = document.createElement('div');
      g.className = `lens-group lens-group--${group.toLowerCase()}`;
      g.setAttribute('role', 'group');
      g.setAttribute('aria-label', group === 'Ask' ? 'Ask with a lens (editable before sending)' : 'Tools');
      const title = document.createElement('span');
      title.className = 'lens-group__title visually-hidden';
      title.textContent = group;
      g.append(title);
      for (const [lens, label] of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.dataset.lens = lens;
        if (TOOL_ICON[lens]) { b.textContent = ''; b.title = label; b.setAttribute('aria-label', label); b.append(iconNode(TOOL_ICON[lens]), Object.assign(document.createElement('span'), { className: 'visually-hidden', textContent: label })); }
        if (group === 'Ask') { b.setAttribute('aria-pressed', 'false'); b.title = `${LENS_TITLE[lens]} (writes a question you can edit before sending)`; }
        b.onclick = () => this.#runLens(lens);
        g.append(b);
      }
      $('lenses').append(g);
    }
    $('provider').value = this.settings.provider || this.getAttribute('provider') || 'anthropic';
    $('baseurl').value = this.settings.baseUrl || this.getAttribute('base-url') || '';
    $('model').value = this.settings.model || this.getAttribute('model') || '';
    const syncBaseUrlField = () => {
      const p = $('provider').value;
      const row = root.querySelector('[data-baseurl]');
      if (row) row.hidden = !!this.server || (p !== 'openai-compatible' && p !== 'openai');
    };
    $('provider').onchange = syncBaseUrlField;
    syncBaseUrlField();
    $('speak').checked = !!this.settings.speak;

    // Restore the conversation so it survives page navigations.
    const saved = this.#load(sessionStorage, CHAT_KEY, { open: false, msgs: [] });
    this.#setQuiz(saved.quiz || null);
    this.msgs = saved.msgs.slice(); // keep them, or the next save would drop the restored history
    saved.msgs.forEach((m) => this.#render(m.who, m.text, m.sources, m.evidence, m.answerId));
    this.lastAnswerId = saved.lastAnswerId || null;
    this.history = saved.msgs.filter((m) => m.who !== 'err').map((m) => ({ role: m.who === 'user' ? 'user' : 'assistant', content: m.text }));
    if (saved.open) this.#toggle(true);
    if (!saved.msgs.length) this.#welcome();
    this.#initLayout();
    this.#initViews();
    if (this.server) {
      const own = new URL(`${this.server}/`, location.href).href;
      this.tracer = createBrowserTracer({ ingestUrl: `${this.server}/trace/ingest`, headers: () => this.#headers(), exclude: (u) => { try { return new URL(u, location.href).href.startsWith(own); } catch { return false; } } });
      this.workspace = createWorkspace({ root, server: this.server, headers: () => this.#headers(), config: () => this.config, reloadConfig: () => this.#loadConfig(), tracer: this.tracer, host: this });
      this.#loadConfig();
      this.#watchAutopilot();
    } else this.#applyAccess();
  }

  // ---------- autopilot banner: one line while mikiwame is waiting for a retry, or has found where the data went wrong ----------
  #autopilotTimer = null;
  #watchAutopilot() {
    const el = this.$('autopilot');
    const tick = async () => {
      if (!el || document.hidden || !this.config?.unlocked) return;
      let a = null;
      try { const r = await fetch(`${this.server}/investigate/autopilot`, { headers: this.#headers() }); a = r.ok ? await r.json() : null; } catch { /* the server may be restarting */ }
      const f = a?.failure ? `${a.failure.method} ${a.failure.path}` : '';
      if (!a || !['armed', 'captured', 'analysed'].includes(a.state) || !f) { el.hidden = true; return; }
      el.textContent = '';
      const found = a.state === 'analysed' && a.traceId;
      el.append(found ? `Found it: ${a.verdict?.headline || 'where the data went wrong'} ` : a.state === 'captured' ? `Captured ${f}; working out where it went wrong. ` : `Watching ${f}: retry it. `);
      if (found) { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Open case file' }); b.onclick = () => { this.#showView('traces'); this.workspace?.openTrace(a.traceId); }; el.append(b); }
      el.hidden = false;
    };
    tick();
    this.#autopilotTimer = setInterval(tick, 3000);
  }

  // ---------- state ----------
  #load(store, key, fallback) {
    try { return JSON.parse(store.getItem(key)) || fallback; } catch { return fallback; }
  }
  /** Unsafe direct mode (the page calls the AI provider itself) only exists when the page author asked for it with unsafe-direct-browser. */
  #directMode() { return !this.server && this.hasAttribute('unsafe-direct-browser'); }
  /**
   * The API key is never stored: it lives in this object until the page reloads. The developer token (it only unlocks
   * your own local server, it is not an AI key) is kept in sessionStorage: this tab only, gone when the tab closes, so a
   * multi-page app does not ask again on every page. Nothing secret is written to localStorage; what older versions left
   * there is removed.
   */
  #loadSecrets() {
    try { localStorage.removeItem(SECRETS_KEY); } catch {}
    const kept = this.#load(sessionStorage, SECRETS_KEY, null);
    const secrets = { apiKey: '', devToken: kept?.devToken || this.settings.devToken || '' }; // a legacy API key is dropped, a legacy token moved
    if (this.settings.devToken || this.settings.apiKey) {
      delete this.settings.devToken;
      delete this.settings.apiKey;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
    }
    this.#storeSecrets(secrets); // drops any API key an older version left in sessionStorage
    return secrets;
  }
  #storeSecrets({ devToken }) {
    try {
      if (devToken) sessionStorage.setItem(SECRETS_KEY, JSON.stringify({ devToken }));
      else sessionStorage.removeItem(SECRETS_KEY);
    } catch {}
  }
  #persist() {
    try {
      sessionStorage.setItem(CHAT_KEY, JSON.stringify({ open: !this.$('panel').hidden, msgs: this.msgs.slice(-30), quiz: this.quiz, lastAnswerId: this.lastAnswerId }));
    } catch {}
  }
  disconnectedCallback() {
    clearInterval(this.#autopilotTimer);
    this.#sessionEpoch++;
    this.#abortInFlight();
    this.#cancelTransient();
    this.workspace?.destroy();
    this.#releasePush();
    if (this.#onWindowResize) { window.removeEventListener('resize', this.#onWindowResize); this.#onWindowResize = null; }
  }

  // ---------- docked panel: views, resizing, push ----------
  #layout = { width: DOCK_DEFAULT, push: false };
  #pushRestore = null;
  #initLayout() {
    const saved = this.#load(localStorage, LAYOUT_KEY, {});
    if (Number.isFinite(saved?.width)) this.#layout.width = saved.width;
    this.#layout.push = !!saved?.push;
    const sep = this.$('resize');
    const set = (w, persist) => {
      const max = Math.max(DOCK_MIN, Math.min(1100, Math.floor(window.innerWidth * 0.9)));
      this.#layout.width = Math.round(Math.min(max, Math.max(DOCK_MIN, w)));
      this.$('panel').style.setProperty('--eib-dock-width', `${this.#layout.width}px`);
      sep.setAttribute('aria-valuenow', String(this.#layout.width));
      sep.setAttribute('aria-valuemax', String(max));
      this.#applyPush();
      if (persist) { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(this.#layout)); } catch { /* storage may be blocked */ } }
    };
    this.setWidth = set;
    set(this.#layout.width, false);
    sep.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sep.setPointerCapture(e.pointerId);
      const move = (ev) => set(window.innerWidth - ev.clientX, false);
      const up = () => { sep.removeEventListener('pointermove', move); sep.removeEventListener('pointerup', up); sep.removeEventListener('pointercancel', up); set(this.#layout.width, true); };
      sep.addEventListener('pointermove', move);
      sep.addEventListener('pointerup', up);
      sep.addEventListener('pointercancel', up);
    });
    sep.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 96 : 24;
      if (e.key === 'ArrowLeft') set(this.#layout.width + step, true);
      else if (e.key === 'ArrowRight') set(this.#layout.width - step, true);
      else if (e.key === 'Home') set(DOCK_MIN, true);
      else if (e.key === 'End') set(1100, true);
      else return;
      e.preventDefault();
    });
    const push = this.$('push');
    push.setAttribute('aria-pressed', String(this.#layout.push));
    push.onclick = () => {
      this.#layout.push = !this.#layout.push;
      push.setAttribute('aria-pressed', String(this.#layout.push));
      this.#applyPush();
      try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(this.#layout)); } catch { /* ignore */ }
    };
    window.addEventListener('resize', this.#onWindowResize = () => set(this.#layout.width, false));
  }
  #onWindowResize = null;
  /** With push on, the page keeps a right margin as wide as the open panel; otherwise it is left exactly as it was. */
  #applyPush() {
    const el = document.documentElement;
    const wanted = this.#layout.push && !this.$('panel').hidden;
    if (wanted) {
      if (this.#pushRestore === null) this.#pushRestore = el.style.marginRight;
      el.style.marginRight = `${this.#layout.width}px`;
    } else this.#releasePush();
  }
  #releasePush() {
    if (this.#pushRestore !== null) { document.documentElement.style.marginRight = this.#pushRestore; this.#pushRestore = null; }
  }
  #view = 'explain';
  #initViews() {
    const tabs = ['explain', 'traces', 'status'];
    for (const name of tabs) {
      const tab = this.$(`tab-${name}`);
      tab.onclick = () => this.#showView(name);
      tab.onkeydown = (e) => {
        const i = tabs.indexOf(name);
        const j = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
        if (j < 0) return;
        e.preventDefault();
        this.#showView(tabs[j]);
        this.$(`tab-${tabs[j]}`).focus();
      };
    }
    this.$('views').hidden = !this.server;
  }
  #showView(name) {
    this.#view = name;
    for (const n of ['explain', 'traces', 'status']) {
      const on = n === name;
      this.$(`tab-${n}`).setAttribute('aria-selected', String(on));
      this.$(`tab-${n}`).tabIndex = on ? 0 : -1;
      this.$(`view-${n}`).hidden = !on;
    }
    if (name === 'traces') this.workspace?.refresh();
    if (name === 'status') { this.#loadConfig().then(() => this.workspace?.renderStatus()); }
    if (name === 'explain') this.$('input').focus();
  }
  #syncState() {
    const panel = this.$('panel');
    if (!panel) return;
    let state = 'IDLE';
    if (!panel.hidden) {
      if (this.picking) state = 'ELEMENT_PICKING';
      else if (this.tracer?.active || this.workspace?.recording) state = 'RECORDING';
      else if (this.#pendingCtrl) state = 'AI_REQUEST_PENDING';
      else if (this.quiz) state = 'QUIZ_ACTIVE';
      else if (this.#dev && this.#currentElement()) state = 'LENS_SELECTION';
      else if (this.#dev) state = 'DEVELOPER_READY';
      else state = 'CHAT_OPEN';
    }
    panel.dataset.state = state;
    const stop = this.$('stop');
    if (stop) stop.hidden = !this.#pendingCtrl;
  }
  #cancelTransient() {
    this.#stopPick();
    this.tracer?.cancel();
    this.#consentCancel?.(null);
    this.workspace?.cancel();
    this.#stopListening();
    this.#syncState();
  }
  /** Stops the answer being generated now; anything typed after it still runs. */
  #stopAnswer() {
    if (!this.#pendingCtrl) return;
    this.#abortInFlight();
    this.#say('bot', 'Stopped. Your question is back in the message box to edit.');
    const input = this.$('input');
    if (!input.value.trim() && this.lastAsked) { input.value = this.lastAsked; this.#autosize(); input.select(); }
    input.focus();
  }
  /** A fresh conversation: history, quiz, selection, lens and anything pending or queued are cleared. */
  #newChat() {
    this.#sessionEpoch++;
    this.#abortInFlight();
    this.#cancelTransient();
    this.msgs = [];
    this.history = [];
    this.lastAnswerId = null;
    this.#setQuiz(null);
    if (this.#currentElement?.()) this.#clearSelection();
    this.#setComposeLens(null);
    this.$('input').value = '';
    this.$('log').replaceChildren();
    this.#welcome();
    this.#persist();
    this.$('input').focus();
  }
  /** The empty-chat message, with the saved prompts as starters (they fill the message box when clicked). */
  #welcome() {
    this.#say('bot', this.server
      ? 'Ask about the code behind this screen, or select an element and choose a lens. Lens questions can be edited before sending.'
      : 'Ask about this page, or select an element to explain it. Answers need an API key (Settings). Without a server the code is not available.');
    const row = document.createElement('div');
    row.className = 'starters';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Suggested prompts');
    this.$('log').append(row);
    this.#refreshStarters();
  }
  /** Re-fills the empty-chat suggestions from the prompt library. */
  #refreshStarters() {
    const row = this.$('log').querySelector('.starters');
    if (!row) return;
    row.replaceChildren();
    for (const q of this.#prompts().slice(0, 5)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = q;
      b.onclick = () => this.#usePrompt(q);
      row.append(b);
    }
  }

  // ---------- prompt library: the user's own prompts ----------
  // Two lists, so a saved list survives: one for use with a server (the code), one for page-only use.
  #promptSet() { return this.server ? 'dev' : 'user'; }
  #prompts() {
    const all = this.#load(localStorage, PROMPTS_KEY, {});
    const list = all?.[this.#promptSet()];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : STARTERS[this.#promptSet()].slice();
  }
  /** Saves this list; null puts back the defaults. */
  #storePrompts(list) {
    const all = this.#load(localStorage, PROMPTS_KEY, {}) || {};
    if (list) all[this.#promptSet()] = list; else delete all[this.#promptSet()];
    try { localStorage.setItem(PROMPTS_KEY, JSON.stringify(all)); } catch {}
  }
  #usePrompt(q) {
    const i = this.$('input');
    i.value = q;
    this.#autosize();
    this.#togglePrompts(false);
    i.focus();
    i.select();
  }
  #togglePrompts(open = this.$('prompts').hidden) {
    this.$('prompts').hidden = !open;
    this.$('prompt-toggle').setAttribute('aria-expanded', String(!!open));
    this.$('prompt-toggle').classList.toggle('on', !!open);
    if (open) this.#renderPrompts();
  }
  #renderPrompts() {
    const ul = this.$('prompt-list');
    ul.replaceChildren();
    const list = this.#prompts();
    if (!list.length) {
      ul.append(Object.assign(document.createElement('li'), { className: 'prompt-empty', textContent: 'No prompts. Add one, or reset to the defaults.' }));
    }
    list.forEach((q, i) => {
      const li = document.createElement('li');
      li.className = 'prompt';
      const use = Object.assign(document.createElement('button'), { type: 'button', className: 'prompt-use', textContent: q, title: 'Put in the message box to edit and send' });
      use.onclick = () => this.#usePrompt(q);
      const edit = this.#iconButton('edit', 'Edit prompt', () => this.#editPrompt(i));
      const del = this.#iconButton('trash', 'Delete prompt', () => {
        const next = this.#prompts();
        next.splice(i, 1);
        this.#storePrompts(next);
        this.#renderPrompts();
        this.#refreshStarters();
        this.$('prompt-add').focus();
      });
      li.append(use, edit, del);
      ul.append(li);
    });
  }
  /** Edits prompt `index` in place, or adds one (index null; starts from what is in the message box). */
  #editPrompt(index) {
    const ul = this.$('prompt-list');
    const list = this.#prompts();
    const li = document.createElement('li');
    li.className = 'prompt prompt--editing';
    const field = document.createElement('textarea');
    field.rows = 2;
    field.maxLength = PROMPT_MAX;
    field.setAttribute('aria-label', index == null ? 'New prompt' : 'Edit prompt');
    field.value = index == null ? this.$('input').value.trim() : list[index];
    const save = () => {
      const text = field.value.trim();
      if (!text) return field.focus();
      const next = this.#prompts();
      if (index == null) next.push(text); else next[index] = text;
      this.#storePrompts(next);
      this.#renderPrompts();
      this.#refreshStarters();
    };
    const cancel = () => this.#renderPrompts();
    field.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    };
    const actions = document.createElement('div');
    actions.className = 'prompt-edit-actions';
    const ok = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-primary', textContent: 'Save prompt' });
    ok.onclick = save;
    const no = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-quiet', textContent: 'Cancel' });
    no.onclick = cancel;
    actions.append(ok, no);
    li.append(field, actions);
    if (index == null) { ul.querySelector('.prompt-empty')?.remove(); ul.append(li); } else ul.children[index].replaceWith(li);
    field.focus();
    field.select();
  }
  #iconButton(icon, label, onclick) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button icon-button--sm', title: label });
    b.setAttribute('aria-label', label);
    b.append(iconNode(icon));
    b.onclick = onclick;
    return b;
  }
  #abortInFlight() {
    if (this.#pendingCtrl) {
      this.#pendingCtrl.abort();
      this.#pendingCtrl = null;
    }
    this.#thinking(false);
    this.#syncState();
  }
  #toggle(open = this.$('panel').hidden) {
    if (!open) {
      this.#sessionEpoch++;
      this.#abortInFlight();
      this.#cancelTransient();
    }
    this.$('panel').hidden = !open;
    this.$('fab').setAttribute('aria-expanded', String(!!open));
    this.#applyPush();
    if (open) this.$('input').focus();
    this.#syncState();
    this.#persist();
  }
  #saveSettings() {
    const $ = this.$;
    this.settings = { provider: $('provider').value, baseUrl: $('baseurl').value.trim(), model: $('model').value.trim(), speak: $('speak').checked };
    this.secrets = { apiKey: this.#directMode() ? ($('key').value || this.secrets.apiKey || '') : '', devToken: $('devtoken').value || this.secrets.devToken || '' };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
    this.#storeSecrets(this.secrets);
    $('key').value = '';
    $('devtoken').value = '';
    $('settings').hidden = true;
    $('gear').setAttribute('aria-expanded', 'false');
    if (this.server) {
      this.#say('bot', this.secrets.devToken ? `Settings saved. The developer token is kept for this tab only.` : 'Settings saved.');
      this.#loadConfig();
    } else {
      const hasDirect = this.#canAsk();
      this.#say('bot', hasDirect ? `Settings saved. Answers are on (${this.secrets.apiKey ? 'key kept in memory until you reload this page' : 'local endpoint'}).` : 'Settings saved. Without an API key only navigation works.');
    }
  }
  #loadConfig() {
    const seq = ++this.#configSeq;
    const p = (async () => {
      try {
        const res = await fetch(`${this.server}/config`, { headers: this.#headers() });
        const data = await res.json();
        if (seq !== this.#configSeq) return;
        this.config = data;
      } catch {
        if (seq !== this.#configSeq) return;
        this.config = null;
      }
      this.#applyAccess();
      this.#renderReadiness();
    })();
    this.#configPromise = p;
    return p;
  }
  async #ensureConfig() {
    if (this.server && this.#configPromise) await this.#configPromise;
  }
  #renderReadiness() {
    const el = this.$('readiness');
    if (!el) return;
    if (!this.server) { el.hidden = true; return; }
    const r = this.config?.readiness?.ai;
    if (!r) {
      if (this.config === null && this.#configSeq > 0) {
        el.dataset.status = 'unavailable';
        el.textContent = 'The mikiwame server is unreachable. Check that it is running.';
        el.hidden = false;
      } else {
        el.hidden = true;
      }
      return;
    }
    if (this.config && !this.config.unlocked) {
      el.dataset.status = 'locked';
      el.textContent = this.config.access === 'off' ? 'Developer access is off on this server.' : 'Locked. Enter the developer token in Settings.';
      el.hidden = false;
      return;
    }
    el.dataset.status = r.status || 'configured';
    const pname = r.providerName || r.provider;
    const label = pname ? `${pname}${r.model ? ` (${r.model})` : ''}` : 'none';
    if (r.status === 'ready') {
      el.textContent = `${label} ready`;
    } else if (r.status === 'configured') {
      el.textContent = `${label} configured, not tested yet`;
    } else if (r.status === 'not_configured') {
      el.textContent = 'No AI configured. Traces, the likely-cause ranking, Map this screen and navigation still work; questions and fix proposals need a provider.';
    } else {
      el.textContent = `AI ${r.status}: ${r.message}${r.hint ? ` ${r.hint}` : ''}`;
    }
    el.hidden = false;
  }
  /** Code tools are available: a server is configured and this browser has developer access. */
  get #dev() {
    return !!this.server && !!this.config?.unlocked;
  }
  #applyAccess() {
    const dev = this.#dev;
    this.$('lenses').hidden = !dev;
    this.$('panel').querySelector('header span').textContent = dev ? 'Explain the code' : this.server ? 'Explain it back' : 'Explain this page';
    this.#showTarget();
    this.#syncState();
  }
  #currentElement() {
    if (!this.selected && !this.selectedSnapshot) return null;
    if (this.selected && this.selected.isConnected !== false) {
      this.selectedSnapshot = describeElement(this.selected);
      return this.selectedSnapshot;
    }
    return this.selectedSnapshot ? { ...this.selectedSnapshot, detached: true } : null;
  }
  #clearSelection() {
    this.selected = null;
    this.selectedSnapshot = null;
    this.#showTarget();
    this.#syncState();
  }
  #showTarget() {
    queueMicrotask(() => this.#refreshComposeLens());
    const t = this.$('target');
    const lbl = this.$('target-label');
    const d = this.#currentElement();
    t.classList.toggle('picking', !!this.picking);
    if (this.picking) {
      lbl.textContent = 'Click an element on the page. Esc cancels.';
      t.hidden = false;
    } else if (d && this.#dev) {
      lbl.textContent = `Selected: <${d.tag}> ${d.text ? `"${d.text.slice(0, 50)}"` : d.id ? `#${d.id}` : ''}${d.detached ? ' (re-rendered)' : ''}`;
      t.hidden = false;
    } else t.hidden = true;
  }

  // ---------- rendering ----------
  #render(who, text, sources, evidence, answerId) {
    return this.#renderInto(who, text, sources, evidence, answerId);
  }
  #renderInto(who, text, sources, evidence, answerId) {
    const d = document.createElement('div');
    d.className = `msg ${who}`;
    d.dataset.who = who;
    if (who === 'bot') d.append(renderMarkdown(text)); // safe: builds DOM nodes, never parses HTML
    else d.append(Object.assign(document.createElement('span'), { className: 'msg-text', textContent: text }));
    if (sources?.length) {
      const s = document.createElement('div');
      s.className = 'sources';
      s.append('Sources:');
      for (const src of sources.slice(0, 8)) {
        const row = document.createElement('div');
        row.textContent = `${src.file}:${src.line}${src.name ? `  ${src.name}` : ''}`;
        s.append(row);
      }
      d.append(s);
    }
    if (who === 'bot' && evidence) d.append(this.#evidence(evidence, answerId));
    const actions = this.#messageActions(who, text);
    if (actions.childElementCount) d.append(actions);
    this.$('log').append(d);
    this.$('log').scrollTop = this.$('log').scrollHeight;
    return d;
  }
  /** Edit (a question: back into the message box) and Copy (an answer). Shown on hover or focus. */
  #messageActions(who, text) {
    const bar = document.createElement('div');
    bar.className = 'msg-actions';
    if (who === 'user') {
      bar.append(this.#iconButton('edit', 'Edit and ask again', () => {
        const i = this.$('input');
        i.value = text;
        this.#autosize();
        i.focus();
        i.select();
      }));
    } else if (who === 'bot' && text.length > 80) {
      const copy = this.#iconButton('copy', 'Copy answer', async () => {
        try { await navigator.clipboard.writeText(text); copy.title = 'Copied'; copy.setAttribute('aria-label', 'Copied'); copy.classList.add('done'); } catch { copy.title = 'Copy failed'; }
        setTimeout(() => { copy.title = 'Copy answer'; copy.setAttribute('aria-label', 'Copy answer'); copy.classList.remove('done'); }, 1500);
      });
      bar.append(copy);
    }
    return bar;
  }
  #say(who, text, sources, evidence, answerId) {
    const ev = evidence ? compactEvidence(evidence) : null;
    this.msgs.push({ who, text, ...(sources?.length ? { sources: sources.slice(0, 8) } : {}), ...(ev ? { evidence: ev } : {}), ...(answerId ? { answerId } : {}) });
    const node = this.#render(who, text, sources, ev, answerId);
    this.#persist();
    if (who === 'bot' && this.settings.speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text.replace(/[*`#]/g, '')));
    }
    return node;
  }
  /** Confidence, flow coverage, gaps and the citation check, built with DOM nodes only (never HTML strings). */
  #evidence(ev, answerId) {
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const badge = (status, text) => el('span', `badge badge--${status}`, text);
    const box = el('div', 'evidence');
    box.setAttribute('aria-label', 'Evidence for this answer');
    const head = el('div', 'evidence-row');
    if (ev.reused) head.append(badge('reused', 'reused verified answer'));
    else if (ev.status) head.append(badge(ev.status, ev.status));
    if (ev.confidence?.level) head.append(badge(ev.confidence.level, `confidence: ${ev.confidence.level}`));
    if (ev.citations) head.append(badge(ev.citations.status, `citations: ${ev.citations.valid}/${ev.citations.total}`));
    if (head.childNodes.length) box.append(head);
    // The final validation gate: what was checked, and what was removed. Written by code, not by the model.
    if (ev.gate) {
      const g = ev.gate;
      const row = el('div', 'evidence-row evidence-gate');
      const label = g.status === 'passed' ? 'checked: no problems found' : g.status === 'repaired' ? 'checked: rewritten once, then passed' : g.status === 'sanitized' ? `checked: ${(g.removed || 0) + (g.replaced || 0)} unsupported item${(g.removed || 0) + (g.replaced || 0) === 1 ? '' : 's'} removed` : 'could not be checked: model text not shown';
      row.append(badge(g.status === 'passed' ? 'valid' : g.status === 'failed' ? 'invalid' : 'partial', label));
      if (g.language) row.append(el('span', 'muted', `plain-language style check: ${g.language.percent}% of ${g.language.sentences} sentences (style only, not accuracy)`));
      box.append(row);
    }
    if (ev.recording) {
      const row = el('div', 'evidence-row evidence-recording');
      if (ev.recording.used) {
        row.append(badge('observed', 'based on a recording'), el('span', 'muted', `${ev.recording.trace.name} · ${ev.recording.trace.spans} steps`));
        const open = el('button', 'linkish', 'Open the trace');
        open.type = 'button';
        open.onclick = () => { this.#showView('traces'); this.workspace?.openTrace(ev.recording.trace.traceId); };
        row.append(open);
      } else row.append(badge('unknown', 'no recording used'), el('span', 'muted', ev.recording.reason || ''));
      box.append(row);
    }
    if (ev.coverage?.stages?.length) {
      // The trace: each stage of the flow on a rail, with how it is known.
      const trace = el('ol', 'trace');
      trace.setAttribute('aria-label', 'How the flow was traced');
      for (const s of ev.coverage.stages.filter((x) => x.status !== 'not_applicable')) {
        const li = el('li', `trace-step trace-step--${s.status}`);
        li.append(el('span', 'trace-label', s.label), el('span', 'trace-status', `: ${STATUS_LABEL[s.status] || s.status}`));
        if (s.note) li.title = s.note;
        trace.append(li);
      }
      box.append(trace);
    }
    // Citations that do not point at the evidence are shown as unverified, never as sources.
    const bad = (ev.citations?.list || []).filter((c) => c.status !== 'valid');
    if (bad.length) {
      const d = el('details', 'unverified-citations');
      d.append(el('summary', null, `${bad.length} citation${bad.length === 1 ? '' : 's'} not verified`));
      const ul = el('ul');
      for (const c of bad) ul.append(el('li', null, `${c.text} — ${c.status === 'invalid' ? 'does not exist' : 'not in the evidence'}`));
      d.append(ul);
      box.append(d);
    }
    for (const r of ev.runtime || []) { const row = el('div', 'evidence-row evidence-runtime', null); row.append(iconNode('record'), el('span', null, r)); box.append(row); }
    if (ev.gaps?.length) {
      const d = el('details');
      d.append(el('summary', null, `Not found or uncertain (${ev.gaps.length})`));
      const ul = el('ul');
      for (const g of ev.gaps) ul.append(el('li', null, g));
      d.append(ul);
      box.append(d);
    }
    if (answerId && this.#dev) {
      const actions = el('div', 'evidence-actions');
      const verdict = (v) => async (e) => {
        for (const b of actions.querySelectorAll('button[data-verdict]')) b.disabled = true;
        try {
          const res = await fetch(`${this.server}/feedback`, { method: 'POST', headers: this.#headers(), body: JSON.stringify({ answerId, verdict: v }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          this.#say('bot', data.ok ? (v === 'confirm' ? 'Marked correct. This answer will be reused while its code is unchanged.' : 'Marked wrong. This answer will not be reused.') : `Not marked verified: ${data.reason}`);
        } catch (err) {
          for (const b of actions.querySelectorAll('button[data-verdict]')) b.disabled = false;
          this.#say('err', String(err.message || err));
        }
        e.target.blur();
      };
      if (!ev.reused) {
        const ok = el('button', null, null); ok.append(iconNode('check'), el('span', null, 'Correct')); ok.dataset.verdict = 'confirm'; ok.title = 'Mark as verified (only if its citations check out)'; ok.onclick = verdict('confirm');
        const no = el('button', null, null); no.append(iconNode('close'), el('span', null, 'Wrong')); no.dataset.verdict = 'reject'; no.title = 'Never reuse this answer'; no.onclick = verdict('reject');
        actions.append(ok, no);
      }
      const gaps = el('button', null, "What's missing?");
      gaps.onclick = () => this.send('What did you not find?');
      actions.append(gaps);
      box.append(actions);
    }
    return box;
  }
  #thinking(on) {
    this.$('log').setAttribute('aria-busy', String(!!on));
    queueMicrotask(() => this.#syncState());
    this.$('log').querySelector('.thinking')?.remove();
    if (on) {
      const d = document.createElement('div');
      d.className = 'thinking';
      d.textContent = this.#dev ? 'Reading the code' : 'Thinking'; // the stylesheet animates the dots
      this.$('log').append(d);
      this.$('log').scrollTop = this.$('log').scrollHeight;
    }
  }

  // ---------- asking ----------
  async #submit() {
    const text = this.$('input').value.trim();
    if (!text) return;
    const lens = this.composeLens || undefined;
    this.$('input').value = '';
    this.#setComposeLens(null);
    this.#autosize();
    await this.send(text, lens ? { lens } : {});
  }

  // ---------- composer: editable lens questions ----------
  /** The question a lens writes for the current subject (picked element or the screen). */
  #lensQuestion(lens) {
    const d = this.#currentElement();
    const subject = d ? `this <${d.tag}>${d.text ? ` "${d.text.slice(0, 40)}"` : ''}` : 'this screen';
    return LENS_QUESTION[lens](subject);
  }
  /**
   * Chooses (or clears) the lens for the next message. Choosing one writes its question into the message box,
   * selected, so the user can edit or replace it; nothing is sent until they press Enter.
   */
  #setComposeLens(lens, { keepText = false } = {}) {
    const $ = this.$;
    const input = $('input');
    const untouched = !input.value.trim() || input.value === this.composeTemplate;
    this.composeLens = lens || null;
    for (const b of this.shadowRoot.querySelectorAll('#lenses button[aria-pressed]')) b.setAttribute('aria-pressed', String(b.dataset.lens === lens));
    $('composer-lens').hidden = !lens;
    if (!lens) {
      if (!keepText && untouched) input.value = '';
      this.composeTemplate = null;
      input.placeholder = this.quiz ? input.placeholder : DEFAULT_PLACEHOLDER;
      this.#autosize();
      return;
    }
    $('composer-lens-name').textContent = LENS_LABEL[lens];
    const q = this.#lensQuestion(lens);
    // Never overwrite what the user has typed themselves.
    if (untouched) { input.value = q; this.composeTemplate = q; }
    this.#autosize();
    input.focus();
    if (untouched) input.select();
  }
  /** A new element was picked: an unedited lens question follows it. */
  #refreshComposeLens() {
    if (!this.composeLens) return;
    const input = this.$('input');
    if (input.value !== this.composeTemplate) return;
    const q = this.#lensQuestion(this.composeLens);
    input.value = q;
    this.composeTemplate = q;
    this.#autosize();
  }
  #autosize() {
    const input = this.$('input');
    input.style.setProperty('--eib-input-rows', String(Math.min(6, Math.max(1, input.value.split('\n').length + Math.floor(input.value.length / 60)))));
  }

  /** Runs conversation steps strictly in order, so overlapping sends cannot interleave history or the quiz. */
  #enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Public: send a message as if typed. Queued behind anything still running. */
  send(text, { lens } = {}) {
    const epoch = this.#sessionEpoch;
    // Suggestions are for an empty chat only; the Prompts button keeps them at hand afterwards.
    this.$('log').querySelector('.starters')?.remove();
    // Shown immediately, even while an earlier answer is still loading.
    const bubble = this.#say('user', text);
    const waiting = this.#busy > 0;
    if (waiting && bubble) { bubble.classList.add('queued'); bubble.title = 'Waiting for the previous answer'; }
    this.#busy++;
    return this.#enqueue(async () => {
      try {
        bubble?.classList.remove('queued');
        if (bubble) bubble.title = '';
        if (epoch !== this.#sessionEpoch) return; // New chat (or the panel closed) since it was sent
        await this.#sendNow(text, lens, { shown: true });
      } finally { this.#busy--; }
    });
  }
  #busy = 0;

  async #sendNow(text, lens, { shown = false } = {}) {
    const myEpoch = this.#sessionEpoch;
    await this.#ensureConfig();
    if (myEpoch !== this.#sessionEpoch) return;
    if (!shown) this.#say('user', text);
    if (this.quiz) return this.#quizAnswer(text);
    if (isQuizRequest(text)) return this.#startQuiz();
    const intent = parseIntent(text);
    if (intent) {
      const r = performIntent(document, window, intent, { exclude: this });
      if (r.handled) return this.#say('bot', r.message);
      if (!this.#canAsk()) return this.#say('bot', r.message);
    }
    if (!this.#canAsk()) {
      return this.#say('bot', this.#cannotAskMessage('explain this'));
    }
    this.history.push({ role: 'user', content: text });
    this.lastAsked = text;
    try {
      const { text: answer, sources, evidence, answerId } = await this.#ask({ messages: this.history.slice(-10), lens: lens || 'explain' });
      if (myEpoch !== this.#sessionEpoch) { this.history.pop(); return; }
      this.history.push({ role: 'assistant', content: answer });
      if (answerId) this.lastAnswerId = answerId;
      this.#say('bot', answer, sources, evidence, answerId);
    } catch (e) {
      this.history.pop();
      if (e?.consentDeclined && myEpoch === this.#sessionEpoch) { this.#say('bot', 'Not sent. Nothing left your machine.'); return; }
      if (e?.name === 'AbortError' || e?.code === 'cancelled' || myEpoch !== this.#sessionEpoch) return;
      this.#say('err', String(e.message || e));
    }
  }
  #canAsk() {
    if (this.server) return !(this.config && (this.config.ai === false || !this.config.unlocked));
    const p = this.settings.provider || this.getAttribute('provider') || 'anthropic';
    if (this.getAttribute('proxy-url')) return true; // the key stays on the page author's server
    if (!this.#directMode()) return false;
    const base = this.settings.baseUrl || this.getAttribute('base-url');
    return !!(this.secrets.apiKey || (base && (p === 'openai-compatible' || p === 'openai')));
  }
  #cannotAskMessage(action = 'answer this') {
    if (this.server && this.config && !this.config.unlocked) return this.config.access === 'off' ? 'Developer access is off on this server.' : 'Enter the developer token in Settings to use the assistant.';
    if (this.server && this.config?.readiness?.ai) {
      const r = this.config.readiness.ai;
      return `${r.message}${r.hint ? ` ${r.hint}` : ''} Navigation${this.#dev ? ', Map this screen, and Traces' : ''} still work without AI.`;
    }
    return this.server
      ? `The server has no AI provider configured to ${action}. Set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL on the server.`
      : this.#directMode()
        ? `Add an API key in Settings to ${action}. Navigation ("go to pricing") works without one.`
        : `To ${action}, run "mikiwame serve" and add server="http://127.0.0.1:4500/explain" to this widget (your key stays on your machine). Navigation ("go to pricing") works without it.`;
  }
  #headers() {
    return { 'content-type': 'application/json', ...(this.secrets.devToken ? { 'x-explain-dev-token': this.secrets.devToken } : {}) };
  }
  #page() {
    const el = this.selected && this.selected.isConnected !== false ? this.selected : null;
    const ctx = collectPageContext(document, window, { selected: el });
    const snap = !el && this.selectedSnapshot ? { tag: this.selectedSnapshot.tag, text: (this.selectedSnapshot.text || '').slice(0, 1500) } : null;
    return { url: ctx.url, title: ctx.title, headings: ctx.headings, controls: ctx.controls, text: ctx.text, selected: (ctx.selected && { tag: ctx.selected.tag, text: ctx.selected.text }) || snap || undefined };
  }

  /** One AI call. Server mode adds retrieval over the code index; direct mode uses page context only. */
  async #ask({ messages, lens = 'explain', extraSystem = '', focus, route = 'ask' }) {
    this.#abortInFlight();
    const mySeq = ++this.#reqSeq;
    const ctrl = new AbortController();
    this.#pendingCtrl = ctrl;
    this.#syncState();
    this.#thinking(true);
    try {
      if (this.server) {
        const el = this.#currentElement();
        this.#showTarget();
        const payload = { lens, messages, page: this.#page(), element: el || undefined, focus, lastAnswerId: this.lastAnswerId || undefined, ...(this.workspace?.openTraceId ? { traceId: this.workspace.openTraceId } : {}) };
        // Nothing leaves this machine until the developer has approved it. Opening the panel is not approval.
        const c = this.config?.readiness?.consent;
        if (c?.enforced && !c.status?.granted) {
          this.#thinking(false);
          const approval = await this.#requestConsent(route, payload, ctrl.signal);
          if (!approval) throw Object.assign(new Error('Not sent.'), { name: 'AbortError', consentDeclined: true });
          if (approval.ticket) payload.consentTicket = approval.ticket;
          this.#thinking(true);
        }
        const { ok, status, data } = await this.#fetchAnswer(route, payload, ctrl.signal);
        if (!ok) {
          if (status === 428) { await this.#loadConfig(); throw new Error('Nothing was sent: consent is needed. Ask again and approve what will be sent.'); }
          if (status >= 500 || status === 429) this.#loadConfig();
          throw new Error(data.error || `Request failed (${status})`);
        }
        if (this.config?.readiness?.ai && !this.config.readiness.ai.connected) this.#loadConfig();
        return { text: data.text ?? '', sources: data.sources || [], evidence: data.evidence || null, answerId: data.answerId || null };
      }
      const provider = this.settings.provider || this.getAttribute('provider') || 'anthropic';
      const el = this.selected && this.selected.isConnected !== false ? this.selected : null;
      const text = await ask({
        provider,
        apiKey: this.#directMode() ? this.secrets.apiKey : undefined,
        baseUrl: this.#directMode() ? (this.settings.baseUrl || this.getAttribute('base-url') || undefined) : undefined,
        model: this.settings.model || this.getAttribute('model') || defaultModel(provider),
        proxyUrl: this.getAttribute('proxy-url') || undefined,
        browser: true,
        signal: ctrl.signal,
        system: buildSystemPrompt(collectPageContext(document, window, { selected: el })) + extraSystem,
        messages,
      });
      return { text, sources: [] };
    } finally {
      if (mySeq === this.#reqSeq) {
        if (this.#pendingCtrl === ctrl) this.#pendingCtrl = null;
        this.#thinking(false);
        this.#liveClear();
        this.#syncState();
      }
    }
  }

  /** Says what actually went wrong. A bare "Failed to fetch" never reaches the developer. */
  #netError(e, { midAnswer = false } = {}) {
    if (e?.name === 'AbortError') return e;
    const looksNetwork = e instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed|terminated|aborted/i.test(String(e?.message || ''));
    if (!looksNetwork) return e;
    const where = this.server || 'the mikiwame server';
    return new Error(midAnswer
      ? `The connection to ${where} dropped while the answer was being written. The server probably restarted, or the AI provider cut the response. Ask again; if it keeps happening, check the terminal running mikiwame.`
      : `Cannot reach the mikiwame server (${where}). It is stopped or restarting. Check the terminal running mikiwame, then refresh this page.`);
  }

  /** POST a question and read the answer as it is written (newline-delimited JSON). Resolves {ok, status, data}; older servers answer in one JSON body, which also works. */
  async #fetchAnswer(route, payload, signal) {
    let res;
    try {
      res = await fetch(`${this.server}/${route}`, { method: 'POST', headers: this.#headers(), signal, body: JSON.stringify({ ...payload, stream: true }) });
    } catch (e) { throw this.#netError(e); }
    if (!/ndjson/i.test(res.headers.get('content-type') || '') || !res.body?.getReader) {
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
    }
    let buf = '';
    let live = '';
    let outcome = null;
    const dec = new TextDecoder();
    const reader = res.body.getReader();
    const onLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.t === 'status') this.#thinkingText(ev.m);
      else if (ev.t === 'reset') { live = ''; this.#liveSet(''); }
      else if (ev.t === 'delta') { live += ev.d; this.#liveSet(live); }
      else if (ev.t === 'done') outcome = { ok: true, status: 200, data: ev.data || {} };
      else if (ev.t === 'error') { const { t, status, ...data } = ev; outcome = { ok: false, status: status || 500, data }; }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      onLine(buf);
    } catch (e) { throw this.#netError(e, { midAnswer: true }); }
    if (!outcome) throw this.#netError(new TypeError('terminated'), { midAnswer: true });
    return outcome;
  }
  #thinkingText(m) {
    const t = this.$('log').querySelector('.thinking');
    if (t && m) t.textContent = m; // the stylesheet animates the dots
  }
  #liveNode = null;
  #liveFrame = 0;
  /** The answer so far, shown while it is still being written (replaced by the checked final answer). */
  #liveSet(text) {
    if (!text) { this.#liveNode?.replaceChildren(); return; }
    if (!this.#liveNode?.isConnected) {
      const log = this.$('log');
      log.querySelector('.thinking')?.remove();
      const d = document.createElement('div');
      d.className = 'msg bot live';
      d.dataset.who = 'bot';
      d.setAttribute('aria-hidden', 'true'); // the final answer is the one announced
      log.append(d);
      this.#liveNode = d;
    }
    this.#livePending = text;
    if (this.#liveFrame) return;
    this.#liveFrame = requestAnimationFrame(() => {
      this.#liveFrame = 0;
      const log = this.$('log');
      const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      this.#liveNode?.replaceChildren(renderMarkdown(this.#livePending));
      if (near) log.scrollTop = log.scrollHeight;
    });
  }
  #livePending = '';
  #liveClear() {
    if (this.#liveFrame) { cancelAnimationFrame(this.#liveFrame); this.#liveFrame = 0; }
    this.#liveNode?.remove();
    this.#liveNode = null;
  }

  /** Dev lens buttons: ask about the picked element (or the page) through one lens. */
  async #runLens(lens) {
    if (lens === 'quiz') return this.send('quiz me');
    if (lens === 'record') return this.#enqueue(() => this.#recordClick());
    if (lens === 'screen') return this.#enqueue(() => this.#mapScreen());
    if (lens === 'overview') {
      return this.#enqueue(async () => {
        const myEpoch = this.#sessionEpoch;
        await this.#ensureConfig();
        if (myEpoch !== this.#sessionEpoch) return;
        this.#say('user', 'Give me the architecture overview.');
        if (!this.#canAsk()) return this.#say('bot', this.#cannotAskMessage('explain the architecture'));
        try {
          const { text, sources } = await this.#ask({ messages: [{ role: 'user', content: 'Give me the architecture overview.' }], route: 'overview' });
          if (myEpoch !== this.#sessionEpoch) return;
          this.#say('bot', text, sources);
        } catch (e) {
          if (e?.consentDeclined) { this.#say('bot', 'Not sent. Nothing left your machine.'); return; }
          if (e?.name === 'AbortError' || e?.code === 'cancelled' || myEpoch !== this.#sessionEpoch) return;
          this.#say('err', String(e.message || e));
        }
      });
    }
    // Question lenses: write an editable question; clicking the active lens again removes it.
    if (LENS_QUESTION[lens]) return this.#setComposeLens(this.composeLens === lens ? null : lens);
    return undefined;
  }

  // ---------- consent: what leaves this machine ----------
  #consentCancel = null;
  /** Shows what would be sent to the AI provider and waits for an explicit choice. Resolves {ticket?} or null (cancelled). Sends nothing itself. */
  async approveSend(path, payload, signal, container) { return this.#requestConsent(path, payload, signal, { container, previewPath: path }); }
  async #requestConsent(route, payload, signal, via = {}) {
    this.#consentCancel?.(null);
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const log = via.container || this.$('log');
    const card = el('section', 'consent');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', 'Approve sending to the AI provider');
    card.append(el('p', 'muted', 'Checking what would be sent…'));
    log.append(card);
    log.scrollTop = log.scrollHeight;
    let preview;
    try {
      const res = await fetch(`${this.server}/${via.previewPath || 'consent/preview'}`, { method: 'POST', headers: this.#headers(), signal, body: JSON.stringify(via.previewPath ? { ...payload, preview: true } : { ...payload, target: route === 'overview' ? 'overview' : undefined }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      preview = data.preview;
    } catch (e) { card.remove(); throw e; }
    const provider = this.config.readiness.consent.provider;
    card.replaceChildren();
    card.append(el('h3', null, `Send to ${preview.provider.name}?`), el('p', 'consent-where', `${preview.provider.host}${preview.provider.model ? ` · ${preview.provider.model}` : ''}`), el('p', null, preview.disclosure));
    const facts = el('ul', 'consent-facts');
    const fact = (t) => facts.append(el('li', null, t));
    fact(`${preview.sourceBlocks} source code block${preview.sourceBlocks === 1 ? '' : 's'}, ${preview.docSections} document section${preview.docSections === 1 ? '' : 's'}`);
    if (preview.recordedSteps) fact(`${preview.recordedSteps} recorded execution step${preview.recordedSteps === 1 ? '' : 's'}${preview.failedSteps ? ` (${preview.failedSteps} failed)` : ''}`);
    fact(`your conversation (${preview.conversationMessages} message${preview.conversationMessages === 1 ? '' : 's'}), about ${preview.approxTokens.toLocaleString()} tokens`);
    fact(preview.secretsReplaced ? `${preview.secretsReplaced} secret-like string${preview.secretsReplaced === 1 ? '' : 's'} replaced with [REDACTED]` : 'no secret-like strings found (the check is pattern-based and can miss unusual formats)');
    card.append(facts);
    if (preview.files.length) { const d = el('details'); d.append(el('summary', null, `Files included (${preview.files.length})`)); const ul = el('ul'); for (const f of preview.files) ul.append(el('li', 'mono', f)); d.append(ul); card.append(d); }
    const inspect = el('details', 'consent-inspect');
    inspect.append(el('summary', null, 'Inspect exactly what will be sent'));
    const pre = el('pre', 'src');
    pre.textContent = `SYSTEM\n${preview.payload.system}\n\n${preview.payload.messages.map((m) => `${m.role.toUpperCase()}\n${m.content}`).join('\n\n')}`;
    inspect.append(pre);
    card.append(inspect);
    const scopes = el('fieldset', 'consent-scope');
    scopes.append(el('legend', null, 'How long does this approval last?'));
    const opts = [['once', 'This question only'], ['session', 'Until the server stops'], ['project', 'This project, until I revoke it (Status tab)']];
    opts.forEach(([v, label], i) => { const l = el('label'); const r = document.createElement('input'); r.type = 'radio'; r.name = 'consent-scope'; r.value = v; r.checked = i === 0; l.append(r, document.createTextNode(` ${label}`)); scopes.append(l); });
    card.append(scopes);
    const row = el('div', 'consent-actions');
    const send = el('button', 'tv-primary', `Send to ${preview.provider.name}`); send.type = 'button';
    const cancel = el('button', null, 'Cancel, send nothing'); cancel.type = 'button';
    row.append(send, cancel);
    card.append(row);
    log.scrollTop = log.scrollHeight;
    send.focus();
    return new Promise((resolve) => {
      const done = (v) => { this.#consentCancel = null; card.remove(); signal?.removeEventListener('abort', onAbort); resolve(v); };
      const onAbort = () => done(null);
      this.#consentCancel = done;
      signal?.addEventListener('abort', onAbort, { once: true });
      cancel.onclick = () => done(null);
      card.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } });
      send.onclick = async () => {
        send.disabled = true;
        const scope = card.querySelector('input[name="consent-scope"]:checked').value;
        try {
          const res = await fetch(`${this.server}/consent/grant`, { method: 'POST', headers: this.#headers(), body: JSON.stringify({ scope, provider: provider.id, confirm: true }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          if (scope !== 'once') this.config.readiness.consent.status = data.status;
          done({ ticket: data.ticket });
        } catch (e) { send.disabled = false; card.append(el('p', 'warn', `Could not record your approval: ${e.message}. Nothing was sent.`)); }
      };
    });
  }

  // ---------- runtime screen intelligence ----------
  #runtimeReady() {
    if (!this.server) return 'Recording needs the mikiwame server (it holds the code index).';
    if (!this.config?.unlocked) return 'Recording needs developer access (a valid developer token, or this server in local open mode).';
    if (!this.config?.knowledge) return 'This server has no knowledge graph yet. Run: mikiwame index';
    return null;
  }
  async #post(route, body) {
    let res;
    try { res = await fetch(`${this.server}/${route}`, { method: 'POST', headers: this.#headers(), body: JSON.stringify(body) }); } catch (e) { throw this.#netError(e); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }
  /**
   * One real click, recorded: the click, the requests it makes (with their redacted headers and bodies), the backend work
   * behind them where the backend is traced. Shown as an investigation card; the AI explains it only when asked.
   */
  async #recordClick() {
    const myEpoch = this.#sessionEpoch;
    await this.#ensureConfig();
    if (myEpoch !== this.#sessionEpoch) return;
    // Tracing a click needs the server and developer access. The knowledge graph is optional (it only adds link corroboration).
    if (!this.server || !this.tracer) return this.#say('bot', 'Recording needs the mikiwame server (it keeps the recording and the code index).');
    if (!this.config?.unlocked) return this.#say('bot', 'Recording needs developer access (a valid developer token, or this server in local open mode).');
    this.#stopPick();
    this.#say('bot', 'Recording. Click the element as a user would (the click really runs). The requests it makes in the next few seconds are recorded with their headers and bodies. Passwords, tokens, cookies, keys and personal data are hidden before anything is stored, and nothing leaves this computer unless you ask the AI to explain it. Esc cancels.');
    this.#syncState();
    const result = await this.tracer.record({ ignore: this });
    this.#syncState();
    if (myEpoch !== this.#sessionEpoch) return;
    if (!result) return this.#say('bot', 'Recording cancelled.');
    if (result.target) {
      this.selected = result.target;
      this.selectedSnapshot = describeElement(result.target);
      this.#showTarget();
    }
    this.#syncState();
    if (!result.traceId || (!result.delivered && result.error)) return this.#say('err', `Nothing was recorded: ${result.error || 'the click could not be traced'}.`);
    this.#thinking(true);
    try {
      const res = await fetch(`${this.server}/investigate/flow?id=${encodeURIComponent(result.traceId)}`, { headers: this.#headers() }).catch((e) => { throw this.#netError(e); });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (myEpoch !== this.#sessionEpoch) return;
      // The flow is the evidence the next questions use: keep this recording open as the investigation context.
      this.workspace?.openTrace(result.traceId).catch(() => {});
      // The same observed requests also corroborate the code index's call -> route links (knowledge graph, when there is one).
      const observed = data.flow.requests.filter((r) => r.status !== null).map((r) => ({ method: r.method, path: r.path, status: r.status, ms: Math.round(r.durMs), ...(r.thirdParty && r.url ? { host: String(r.url).split('/')[0] } : {}) }));
      try {
        if (!this.config?.knowledge) throw new Error('no knowledge graph');
        const o = await this.#post('observe', { element: this.#currentElement(), page: this.#page(), requests: observed });
        if (myEpoch === this.#sessionEpoch && o?.text) this.#say('bot', o.text);
      } catch (e) { if (!/knowledge graph/i.test(String(e.message))) this.#say('err', String(e.message || e)); }
      this.#thinking(false);
      this.#showInvestigation(data.flow);
    } catch (e) { this.#say('err', String(e.message || e)); } finally { this.#thinking(false); }
  }
  /** The investigation card, appended to the conversation. Its questions go through the same consent gate as any other. */
  #showInvestigation(flow) {
    const card = renderInvestigation(flow, {
      ask: (q) => this.send(q),
      fetchSource: async (file, line) => {
        const res = await fetch(`${this.server}/source?file=${encodeURIComponent(file)}&line=${line}&context=6`, { headers: this.#headers() }).catch((e) => { throw this.#netError(e); });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return data;
      },
    });
    const wrap = document.createElement('div');
    wrap.className = 'msg bot';
    wrap.dataset.who = 'bot';
    wrap.append(card);
    const log = this.$('log');
    log.append(wrap);
    log.scrollTop = log.scrollHeight;
  }
  /** Every interactive element on this screen, checked against the code index. No AI involved. */
  async #mapScreen() {
    const myEpoch = this.#sessionEpoch;
    await this.#ensureConfig();
    if (myEpoch !== this.#sessionEpoch) return;
    const why = this.#runtimeReady();
    if (why) return this.#say('bot', why);
    this.#say('user', 'Map this screen.');
    this.#thinking(true);
    try {
      const elements = collectScreen(document, { exclude: this, describe: describeElement });
      const data = await this.#post('screen', { elements, page: this.#page() });
      if (myEpoch !== this.#sessionEpoch) return;
      this.#say('bot', data.text);
    } catch (e) { this.#say('err', String(e.message || e)); } finally { this.#thinking(false); }
  }

  // ---------- "explain it back" quiz ----------
  #setQuiz(quiz) {
    this.quiz = quiz;
    this.$('panel').classList.toggle('quiz-on', !!quiz);
    this.$('input').placeholder = quiz ? 'Your answer, or hint, skip, quit…' : DEFAULT_PLACEHOLDER;
    this.$('quiz').title = quiz ? 'Stop the quiz' : 'Quiz me: explain it back';
    this.#syncState();
  }
  async #startQuiz() {
    if (!this.#canAsk()) return this.#say('bot', this.#cannotAskMessage('start a quiz'));
    const el = this.#currentElement();
    const about = this.#dev ? (el ? 'the code behind the selected element' : 'the code behind this screen') : 'this page';
    const focus = el ? el.text || el.id || el.ariaLabel : undefined;
    this.#setQuiz({ index: 1, total: QUIZ_LENGTH, focus, msgs: [{ role: 'user', content: quizStart(QUIZ_LENGTH) }] });
    this.#say('bot', `Quiz: ${QUIZ_LENGTH} questions about ${about}. Answer in your own words. Type "hint", "skip" or "quit" at any time.`);
    await this.#quizStep(false, null);
  }
  async #quizAnswer(text) {
    if (parseQuizCommand(text) === 'quit') {
      this.#setQuiz(null);
      return this.#say('bot', 'Quiz stopped.');
    }
    const before = { index: this.quiz.index, len: this.quiz.msgs.length };
    const turn = quizTurn({ index: this.quiz.index, total: this.quiz.total, input: text });
    this.quiz.msgs.push({ role: 'user', content: turn.message });
    if (turn.advance) this.quiz.index++;
    await this.#quizStep(turn.done, before);
  }
  /** @param before state to restore if the request fails (null = the quiz was just starting) */
  async #quizStep(last, before) {
    const myEpoch = this.#sessionEpoch;
    const quiz = this.quiz;
    try {
      const { text: reply } = await this.#ask({ messages: quiz.msgs, lens: 'quiz', extraSystem: '\n\n' + QUIZ_RULES, focus: quiz.focus });
      if (myEpoch !== this.#sessionEpoch || this.quiz !== quiz) return;
      quiz.msgs.push({ role: 'assistant', content: reply });
      if (last) this.#setQuiz(null);
      this.#say('bot', reply);
      if (last) this.#say('bot', 'Quiz finished.');
    } catch (e) {
      if (before && this.quiz === quiz) {
        quiz.index = before.index; // the learner can simply send the same answer again
        quiz.msgs.length = before.len;
      } else if (this.quiz === quiz) {
        this.#setQuiz(null);
      }
      if (e?.name === 'AbortError' || e?.code === 'cancelled' || myEpoch !== this.#sessionEpoch) return;
      this.#say('err', String(e.message || e));
    }
  }

  // ---------- voice ----------
  #stopListening() {
    if (this.#activeRec) {
      try { this.#activeRec.abort?.(); } catch { /* ignore */ }
      this.#activeRec = null;
    }
    this.$('mic')?.classList.remove('on');
  }
  #listen() {
    if (this.#activeRec) { this.#stopListening(); return; }
    const rec = new SpeechRec();
    this.#activeRec = rec;
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = false;
    const mic = this.$('mic');
    mic.classList.add('on');
    rec.onresult = (e) => {
      const said = e.results[0][0].transcript;
      this.$('input').value = said;
      this.send(said);
      this.$('input').value = '';
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted') return;
      this.#say('err', `Microphone: ${e.error}`);
    };
    rec.onend = () => {
      if (this.#activeRec === rec) this.#activeRec = null;
      mic.classList.remove('on');
    };
    rec.start();
  }

  // ---------- element picker ----------
  #togglePick() {
    if (this.picking) {
      this.#stopPick();
      return;
    }
    this.#startPick();
  }
  #stopPick() {
    if (this.#pickStop) {
      this.#pickStop();
      return;
    }
    const outline = this.$('pick-outline');
    if (outline) outline.hidden = true;
    this.picking = false;
    this.$('pick')?.classList.remove('on');
    this.$('pick')?.setAttribute('aria-pressed', 'false');
    if (this.$('target')) this.#showTarget();
    this.#syncState();
  }
  #startPick() {
    this.#stopPick();
    this.tracer?.cancel();
    const outline = this.$('pick-outline');
    this.picking = true;
    this.$('pick')?.classList.add('on');
    this.$('pick')?.setAttribute('aria-pressed', 'true');
    this.#showTarget();
    this.#syncState();
    const clear = () => { outline.hidden = true; };
    const over = (e) => {
      if (e.target === this) return clear();
      const r = e.target.getBoundingClientRect();
      // Geometry is the only thing set from script: as custom properties the stylesheet reads.
      for (const [k, v] of [['--eib-pick-x', r.left], ['--eib-pick-y', r.top], ['--eib-pick-w', r.width], ['--eib-pick-h', r.height]]) outline.style.setProperty(k, `${Math.round(v)}px`);
      outline.hidden = false;
    };
    const stop = () => {
      clear();
      this.picking = false;
      this.#pickStop = null;
      this.$('pick')?.classList.remove('on');
      this.$('pick')?.setAttribute('aria-pressed', 'false');
      document.removeEventListener('mouseover', over, true);
      document.removeEventListener('click', click, true);
      document.removeEventListener('keydown', key, true);
      this.#showTarget();
      this.#syncState();
    };
    this.#pickStop = stop;
    const click = (e) => {
      if (e.target === this) return;
      e.preventDefault();
      e.stopPropagation();
      this.selected = e.target;
      this.selectedSnapshot = describeElement(e.target);
      stop();
      this.#showTarget();
      this.#syncState();
      const d = this.#currentElement();
      if (this.#dev) {
        this.$('lenses').querySelector('button')?.focus();
        return;
      }
      this.send(`Explain this <${d.tag}> element: what is it for and how does it work?`);
    };
    const key = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      stop();
      this.$('input')?.focus();
    };
    document.addEventListener('mouseover', over, true);
    document.addEventListener('click', click, true);
    document.addEventListener('keydown', key, true);
  }
}

if (!customElements.get('explain-widget')) customElements.define('explain-widget', ExplainWidget);
export { ExplainWidget };

/** What is kept of an answer's evidence in the chat history (sessionStorage): small, display-only. */
function compactEvidence(ev) {
  return {
    gate: ev.gate ? { status: ev.gate.status, removed: ev.gate.removed || 0, replaced: ev.gate.replaced || 0, language: ev.gate.language ? { percent: ev.gate.language.percent, sentences: ev.gate.language.sentences } : null } : null,
    recording: ev.recording ? (ev.recording.used ? { used: true, trace: { traceId: ev.recording.trace.traceId, name: ev.recording.trace.name, spans: ev.recording.trace.spans } } : { used: false, reason: ev.recording.reason || '' }) : null,
    status: ev.status || null,
    reused: !!ev.reused,
    confidence: ev.confidence ? { level: ev.confidence.level } : null,
    citations: ev.citations ? { status: ev.citations.status, valid: ev.citations.valid, total: (ev.citations.valid || 0) + (ev.citations.outside || 0) + (ev.citations.invalid || 0), list: (ev.citations.list || []).filter((c) => c.status !== 'valid').slice(0, 8) } : null,
    coverage: ev.coverage ? { stages: (ev.coverage.stages || []).map((s) => ({ label: s.label, status: s.status, note: s.note || '' })) } : null,
    gaps: (ev.gaps || []).filter((g) => g?.type !== 'runtime').map((g) => (typeof g === 'string' ? g : g.text)).filter(Boolean).slice(0, 10),
    runtime: (ev.gaps || []).filter((g) => g?.type === 'runtime').map((g) => g.text).slice(0, 5),
  };
}
