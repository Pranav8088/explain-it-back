// <explain-widget> — floating assistant that explains the app on screen.
//
// With a server (recommended):  <explain-widget server="/explain"></explain-widget>
//   Two modes. User: product help from your docs, never shows code.
//   Developer (needs a dev token unless the server is in open mode): explains the code behind
//   what is on screen — what / how / why / design / improvements / end-to-end flow / quiz.
// Without a server: page-only explanations with the user's own key (⚙), or proxy-url="https://.../ask".
// Other attributes: provider="anthropic|openai"  model="..."  mode="user|dev" (initial mode)
import { ask, defaultModel } from '../src/llm.js';
import { parseIntent, performIntent } from '../src/nav.js';
import { collectPageContext, buildSystemPrompt } from '../src/context.js';
import { QUIZ_RULES, isQuizRequest, parseQuizCommand, quizStart, quizTurn } from '../src/quiz.js';
import { renderMarkdown } from '../src/markdown.js';
import { collectScreen, createRecorder } from './runtime.js';

const SETTINGS_KEY = 'explain-it-back:settings';
const CHAT_KEY = 'explain-it-back:chat';
// API keys and developer tokens: kept for this browser tab only (sessionStorage) unless the user ticks
// "Remember on this device". localStorage is readable by any script on the page, forever.
const SECRETS_KEY = 'explain-it-back:secrets';
const QUIZ_LENGTH = 3;
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const DEV_LENSES = [
  ['explain', 'Explain'], ['what', 'What'], ['how', 'How'], ['why', 'Why'], ['design', 'Design'],
  ['improve', 'Improve'], ['bugs', 'Find bugs'], ['flow', 'Trace flow'], ['quiz', 'Quiz me'], ['overview', 'Architecture'],
  ['record', '⏺ Record a click'], ['screen', '🗺 Map this screen'],
];

// All styling lives in widget/explain-widget.css (design tokens, light/dark themes, responsive rules).
const STYLESHEET = new URL('./explain-widget.css', import.meta.url).href;
const STATUS_LABEL = { verified: 'verified', inferred: 'inferred', missing: 'missing', unresolved: 'unresolved', not_detected: 'not detected', not_applicable: 'n/a' };

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>';

const isTypedField = (el) => /^(input|textarea|select)$/i.test(el?.tagName || '') && !['submit', 'button', 'reset', 'image'].includes(String(el.type || '').toLowerCase());

/** What the server needs to find a clicked element in the code. */
export function describeElement(el) {
  const target = el.closest?.('button, a, input, select, textarea, label, [id], [data-testid], [data-test], [data-cy], [role], [aria-label], h1, h2, h3, h4') || el;
  const attr = (n) => target.getAttribute?.(n) || undefined;
  // Context that tells apart identical buttons ("Save" in Edit Item vs Add User): dialog title, nearest heading, form labels.
  const near = [];
  const txt = (n) => n?.textContent?.replace(/\s+/g, ' ').trim();
  const dialog = target.closest?.('[role="dialog"], dialog, [aria-modal="true"]');
  if (dialog) near.push(dialog.getAttribute('aria-label'), txt(dialog.querySelector('h1, h2, h3, h4, [role="heading"]')));
  const form = target.closest?.('form');
  if (form) near.push(form.getAttribute('aria-label'), ...[...form.querySelectorAll('label, legend')].slice(0, 4).map(txt));
  const headings = [...document.querySelectorAll('h1, h2, h3, h4')].filter((h) => h.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
  near.push(txt(headings.at(-1)));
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
  };
}

class ExplainWidget extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    this.history = [];
    this.msgs = [];
    this.selected = null;
    this.server = this.getAttribute('server')?.replace(/\/+$/, '') || null;
    this.config = null;
    this.settings = this.#load(localStorage, SETTINGS_KEY, {});
    this.secrets = this.#loadSecrets();
    this.queue = Promise.resolve();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <link rel="stylesheet" href="${STYLESHEET}">
      <button id="fab" aria-label="Open assistant" aria-expanded="false" aria-controls="panel" title="Ask about this page" hidden>${ICON}</button>
      <div id="pick-outline" hidden aria-hidden="true"></div>
      <section id="panel" hidden aria-label="Page assistant">
        <header><span>Explain this</span>
          <div id="modes" role="group" aria-label="Mode" hidden>
            <button id="mode-user" aria-pressed="true" title="Help using the app">User</button>
            <button id="mode-dev" aria-pressed="false" title="How the code behind this screen works">Dev</button>
          </div>
          <button id="gear" aria-label="Settings" aria-expanded="false" aria-controls="settings" title="Settings">⚙</button>
          <button id="close" aria-label="Close">✕</button></header>
        <div id="settings" hidden>
          <label data-direct>Provider <select id="provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></label>
          <label data-direct>API key <input id="key" type="password" autocomplete="off" placeholder="stored only in this browser"></label>
          <label data-direct>Model <input id="model" placeholder="default"></label>
          <label data-server>Developer token <input id="devtoken" type="password" autocomplete="off" placeholder="unlocks Dev mode"></label>
          <label><input id="remember" class="eib-check" type="checkbox"> Remember keys on this device</label>
          <label><input id="speak" class="eib-check" type="checkbox"> Read answers aloud</label>
          <button id="save">Save</button>
        </div>
        <div id="lenses" hidden role="toolbar" aria-label="Explain lenses"></div>
        <div id="target" hidden></div>
        <div id="log" role="log" aria-live="polite"></div>
        <footer>
          <button id="pick" title="Pick an element to explain" aria-label="Pick an element">🎯</button>
          <button id="quiz" title="Quiz me: explain it back" aria-label="Quiz me">🧠</button>
          <button id="mic" title="Speak" aria-label="Speak" hidden>🎤</button>
          <input id="input" placeholder='Ask, or say "go to pricing"' aria-label="Message">
          <button id="send" aria-label="Send">➤</button>
        </footer>
      </section>`;
    const $ = (id) => root.getElementById(id);
    this.$ = $;
    const sheet = root.querySelector('link[rel="stylesheet"]');
    const reveal = () => { $('fab').hidden = false; };
    sheet.addEventListener('load', reveal, { once: true });
    sheet.addEventListener('error', reveal, { once: true });
    setTimeout(reveal, 1500);
    // Keyboard: Escape closes the panel and returns focus to the launcher.
    $('panel').addEventListener('keydown', (e) => { if (e.key === 'Escape' && !this.picking) { this.#toggle(false); $('fab').focus(); } });
    $('fab').onclick = () => this.#toggle();
    $('close').onclick = () => this.#toggle(false);
    $('gear').onclick = () => { $('settings').hidden = !$('settings').hidden; $('gear').setAttribute('aria-expanded', String(!$('settings').hidden)); };
    $('save').onclick = () => this.#saveSettings();
    $('send').onclick = () => this.#submit();
    $('input').onkeydown = (e) => e.key === 'Enter' && this.#submit();
    $('pick').onclick = () => this.#startPick();
    $('quiz').onclick = () => (this.quiz ? this.send('stop quiz') : this.send('quiz me'));
    $('mode-user').onclick = () => this.#setMode('user');
    $('mode-dev').onclick = () => this.#setMode('dev');
    if (SpeechRec) {
      $('mic').hidden = false;
      $('mic').onclick = () => this.#listen();
    }
    for (const lbl of root.querySelectorAll('[data-direct]')) lbl.hidden = !!this.server;
    for (const lbl of root.querySelectorAll('[data-server]')) lbl.hidden = !this.server;
    for (const [lens, label] of DEV_LENSES) {
      const b = document.createElement('button');
      b.textContent = label;
      b.dataset.lens = lens;
      b.onclick = () => this.#runLens(lens);
      $('lenses').append(b);
    }
    $('provider').value = this.settings.provider || this.getAttribute('provider') || 'anthropic';
    $('model').value = this.settings.model || this.getAttribute('model') || '';
    $('speak').checked = !!this.settings.speak;
    $('remember').checked = !!this.secrets.remember;

    // Restore the conversation so it survives page navigations.
    const saved = this.#load(sessionStorage, CHAT_KEY, { open: false, msgs: [] });
    this.mode = saved.mode || this.getAttribute('mode') || 'user';
    this.#setQuiz(saved.quiz || null);
    this.msgs = saved.msgs.slice(); // keep them, or the next save would drop the restored history
    saved.msgs.forEach((m) => this.#render(m.who, m.text, m.sources, m.evidence, m.answerId));
    this.lastAnswerId = saved.lastAnswerId || null;
    this.history = saved.msgs.filter((m) => m.who !== 'err').map((m) => ({ role: m.who === 'user' ? 'user' : 'assistant', content: m.text }));
    if (saved.open) this.#toggle(true);
    if (!saved.msgs.length) this.#say('bot', this.server
      ? 'Hi! Ask me how to use this page, pick something with 🎯, or say "go to <link>". Developers: switch to **Dev** to see how the code behind this screen works.'
      : 'Hi! Ask me about this page, pick an element with 🎯, or say "go to <link>". Add an API key in ⚙ to get explanations.');
    if (this.server) this.#loadConfig();
    else this.#applyMode();
  }

  // ---------- state ----------
  #load(store, key, fallback) {
    try { return JSON.parse(store.getItem(key)) || fallback; } catch { return fallback; }
  }
  /** Secrets live apart from other settings. Older versions kept them in localStorage settings: moved out. */
  #loadSecrets() {
    const remembered = this.#load(localStorage, SECRETS_KEY, null);
    const session = this.#load(sessionStorage, SECRETS_KEY, null);
    const secrets = remembered ? { ...remembered, remember: true } : session || { remember: false };
    if (this.settings.devToken || this.settings.apiKey) {
      secrets.devToken ||= this.settings.devToken;
      secrets.apiKey ||= this.settings.apiKey;
      delete this.settings.devToken;
      delete this.settings.apiKey;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
      this.#storeSecrets(secrets);
    }
    return secrets;
  }
  #storeSecrets(secrets) {
    const { remember, ...values } = secrets;
    try {
      if (remember) { localStorage.setItem(SECRETS_KEY, JSON.stringify(values)); sessionStorage.removeItem(SECRETS_KEY); } else { sessionStorage.setItem(SECRETS_KEY, JSON.stringify(values)); localStorage.removeItem(SECRETS_KEY); }
    } catch {}
  }
  #persist() {
    try {
      sessionStorage.setItem(CHAT_KEY, JSON.stringify({ open: !this.$('panel').hidden, msgs: this.msgs.slice(-30), quiz: this.quiz, mode: this.mode, lastAnswerId: this.lastAnswerId }));
    } catch {}
  }
  disconnectedCallback() { this.recorder?.cancel(); }
  #toggle(open = this.$('panel').hidden) {
    if (!open) this.recorder?.cancel();
    this.$('panel').hidden = !open;
    this.$('fab').setAttribute('aria-expanded', String(!!open));
    if (open) this.$('input').focus();
    this.#persist();
  }
  #saveSettings() {
    const $ = this.$;
    this.settings = { provider: $('provider').value, model: $('model').value.trim(), speak: $('speak').checked };
    this.secrets = { apiKey: $('key').value || this.secrets.apiKey || '', devToken: $('devtoken').value || this.secrets.devToken || '', remember: $('remember').checked };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
    this.#storeSecrets(this.secrets);
    $('key').value = '';
    $('devtoken').value = '';
    $('settings').hidden = true;
    if (this.server) {
      this.#say('bot', this.secrets.devToken ? `Saved. Developer token kept ${this.secrets.remember ? 'on this device' : 'for this tab only'}.` : 'Saved.');
      this.#loadConfig();
    } else {
      this.#say('bot', this.secrets.apiKey ? `Saved. AI explanations are on (key kept ${this.secrets.remember ? 'on this device' : 'for this tab only'}).` : 'Saved. No API key yet, so only navigation commands work.');
    }
  }
  async #loadConfig() {
    try {
      const res = await fetch(`${this.server}/config`, { headers: this.#headers() });
      this.config = await res.json();
    } catch {
      this.config = null;
    }
    this.#applyMode();
  }
  #devAvailable() {
    return !!this.server && !!this.config && this.config.modes?.dev !== 'off';
  }
  #setMode(mode) {
    if (mode === 'dev' && this.config?.modes?.dev === 'token' && !this.secrets.devToken) {
      this.$('settings').hidden = false;
      return this.#say('bot', 'Developer mode needs the developer token from your team. Enter it in ⚙ settings.');
    }
    this.mode = mode;
    this.#applyMode();
    this.#persist();
    if (mode === 'dev') this.#say('bot', 'Developer mode: pick something with 🎯, then choose a lens (What, How, Why, Design, Improve, Trace flow) — or just ask, e.g. "how does checkout work?".');
  }
  #applyMode() {
    const dev = this.mode === 'dev' && this.#devAvailable();
    if (this.mode === 'dev' && !dev) this.mode = 'user';
    this.$('modes').hidden = !this.#devAvailable();
    this.$('mode-user').setAttribute('aria-pressed', String(!dev));
    this.$('mode-dev').setAttribute('aria-pressed', String(dev));
    this.$('lenses').hidden = !dev;
    this.$('panel').querySelector('header span').textContent = dev ? 'How this works (dev)' : 'Explain this';
    this.#showTarget();
  }
  #showTarget() {
    const t = this.$('target');
    if (this.selected && this.mode === 'dev') {
      const d = describeElement(this.selected);
      t.textContent = `Selected: <${d.tag}> ${d.text ? `"${d.text.slice(0, 50)}"` : d.id ? `#${d.id}` : ''}`;
      t.hidden = false;
    } else t.hidden = true;
  }

  // ---------- rendering ----------
  #render(who, text, sources, evidence, answerId) {
    const d = document.createElement('div');
    d.className = `msg ${who}`;
    d.dataset.who = who;
    if (who === 'bot') d.append(renderMarkdown(text)); // safe: builds DOM nodes, never parses HTML
    else d.textContent = text;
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
    this.$('log').append(d);
    this.$('log').scrollTop = this.$('log').scrollHeight;
  }
  #say(who, text, sources, evidence, answerId) {
    const ev = evidence ? compactEvidence(evidence) : null;
    this.msgs.push({ who, text, ...(sources?.length ? { sources: sources.slice(0, 8) } : {}), ...(ev ? { evidence: ev } : {}), ...(answerId ? { answerId } : {}) });
    this.#render(who, text, sources, ev, answerId);
    this.#persist();
    if (who === 'bot' && this.settings.speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text.replace(/[*`#]/g, '')));
    }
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
    if (ev.coverage?.stages?.length) {
      const row = el('div', 'evidence-row');
      row.append(el('span', null, 'Flow:'));
      for (const s of ev.coverage.stages.filter((x) => x.status !== 'not_applicable')) {
        const b = badge(s.status, `${s.label}: ${STATUS_LABEL[s.status] || s.status}`);
        if (s.note) b.title = s.note;
        row.append(b);
      }
      box.append(row);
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
    for (const r of ev.runtime || []) box.append(el('div', 'evidence-row evidence-runtime', `⏺ ${r}`));
    if (ev.gaps?.length) {
      const d = el('details');
      d.append(el('summary', null, `Not found or uncertain (${ev.gaps.length})`));
      const ul = el('ul');
      for (const g of ev.gaps) ul.append(el('li', null, g));
      d.append(ul);
      box.append(d);
    }
    if (answerId && this.server && this.mode === 'dev') {
      const actions = el('div', 'evidence-actions');
      const verdict = (v) => async (e) => {
        for (const b of actions.querySelectorAll('button[data-verdict]')) b.disabled = true;
        try {
          const res = await fetch(`${this.server}/feedback`, { method: 'POST', headers: this.#headers(), body: JSON.stringify({ answerId, verdict: v }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
          this.#say('bot', data.ok ? (v === 'confirm' ? 'Thanks: this answer is now verified knowledge and will be reused while its code is unchanged.' : 'Thanks: this answer will not be reused.') : `Not marked verified: ${data.reason}`);
        } catch (err) {
          for (const b of actions.querySelectorAll('button[data-verdict]')) b.disabled = false;
          this.#say('err', String(err.message || err));
        }
        e.target.blur();
      };
      if (!ev.reused) {
        const ok = el('button', null, '👍 Correct'); ok.dataset.verdict = 'confirm'; ok.title = 'Mark as verified (only if its citations check out)'; ok.onclick = verdict('confirm');
        const no = el('button', null, '👎 Wrong'); no.dataset.verdict = 'reject'; no.title = 'Never reuse this answer'; no.onclick = verdict('reject');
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
    this.$('log').querySelector('.thinking')?.remove();
    if (on) {
      const d = document.createElement('div');
      d.className = 'thinking';
      d.textContent = this.mode === 'dev' ? 'Reading the code…' : 'Thinking…';
      this.$('log').append(d);
      this.$('log').scrollTop = this.$('log').scrollHeight;
    }
  }

  // ---------- asking ----------
  async #submit() {
    const text = this.$('input').value.trim();
    if (!text) return;
    this.$('input').value = '';
    await this.send(text);
  }

  /** Runs conversation steps strictly in order, so overlapping sends cannot interleave history or the quiz. */
  #enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Public: send a message as if typed. Queued behind anything still running. */
  send(text, { lens } = {}) { return this.#enqueue(() => this.#sendNow(text, lens)); }

  async #sendNow(text, lens) {
    this.#say('user', text);
    if (this.quiz) return this.#quizAnswer(text);
    if (isQuizRequest(text)) return this.#startQuiz();
    const intent = parseIntent(text);
    if (intent) {
      const r = performIntent(document, window, intent, { exclude: this });
      if (r.handled) return this.#say('bot', r.message);
      if (!this.#canAsk()) return this.#say('bot', r.message);
    }
    if (!this.#canAsk()) {
      return this.#say('bot', 'Add an API key in ⚙ settings so I can explain this. Navigation commands like "go to pricing" work without one.');
    }
    this.history.push({ role: 'user', content: text });
    try {
      const { text: answer, sources, evidence, answerId } = await this.#ask({ messages: this.history.slice(-10), lens: lens || 'explain' });
      this.history.push({ role: 'assistant', content: answer });
      if (answerId) this.lastAnswerId = answerId;
      this.#say('bot', answer, sources, evidence, answerId);
    } catch (e) {
      this.history.pop();
      this.#say('err', String(e.message || e));
    }
  }
  #canAsk() {
    return !!(this.server || this.secrets.apiKey || this.getAttribute('proxy-url'));
  }
  #headers() {
    return { 'content-type': 'application/json', ...(this.secrets.devToken ? { 'x-explain-dev-token': this.secrets.devToken } : {}) };
  }
  #page() {
    const ctx = collectPageContext(document, window, { selected: this.selected });
    return { url: ctx.url, title: ctx.title, headings: ctx.headings, controls: ctx.controls, text: ctx.text, selected: ctx.selected && { tag: ctx.selected.tag, text: ctx.selected.text } };
  }

  /** One AI call. Server mode adds retrieval over the code index; direct mode uses page context only. */
  async #ask({ messages, lens = 'explain', extraSystem = '', focus, route = 'ask' }) {
    this.#thinking(true);
    try {
      if (this.server) {
        const res = await fetch(`${this.server}/${route}`, {
          method: 'POST',
          headers: this.#headers(),
          body: JSON.stringify({ mode: this.mode, lens, messages, page: this.#page(), element: this.selected ? describeElement(this.selected) : undefined, focus, lastAnswerId: this.lastAnswerId || undefined }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return { text: data.text ?? '', sources: data.sources || [], evidence: data.evidence || null, answerId: data.answerId || null };
      }
      const provider = this.settings.provider || this.getAttribute('provider') || 'anthropic';
      const text = await ask({
        provider,
        apiKey: this.secrets.apiKey,
        model: this.settings.model || this.getAttribute('model') || defaultModel(provider),
        proxyUrl: this.getAttribute('proxy-url') || undefined,
        browser: true,
        system: buildSystemPrompt(collectPageContext(document, window, { selected: this.selected })) + extraSystem,
        messages,
      });
      return { text, sources: [] };
    } finally {
      this.#thinking(false);
    }
  }

  /** Dev lens buttons: ask about the picked element (or the page) through one lens. */
  async #runLens(lens) {
    if (lens === 'quiz') return this.send('quiz me');
    if (lens === 'record') return this.#recordClick();
    if (lens === 'screen') return this.#enqueue(() => this.#mapScreen());
    if (lens === 'overview') {
      return this.#enqueue(async () => {
        this.#say('user', 'Give me the architecture overview.');
        try {
          const { text, sources } = await this.#ask({ messages: [{ role: 'user', content: 'Give me the architecture overview.' }], route: 'overview' });
          this.#say('bot', text, sources);
        } catch (e) { this.#say('err', String(e.message || e)); }
      });
    }
    const subject = this.selected ? `this <${describeElement(this.selected).tag}>${describeElement(this.selected).text ? ` "${describeElement(this.selected).text.slice(0, 40)}"` : ''}` : 'this screen';
    const q = { explain: `Explain ${subject}.`, what: `What does ${subject} do?`, how: `How does ${subject} work, step by step?`, why: `Why is ${subject} built this way?`, design: `What are the design and engineering decisions behind ${subject}?`, improve: `How could ${subject} be made better?`, flow: `Trace the full flow of ${subject}, end to end.`, bugs: `Find bugs in ${subject} and the code it runs.` }[lens];
    return this.send(q, { lens });
  }

  // ---------- runtime screen intelligence (developer mode) ----------
  #runtimeReady() {
    if (!this.server || this.mode !== 'dev') return 'Switch to Dev mode first.';
    if (!this.config?.devUnlocked) return 'Recording needs developer access (a valid developer token, or this server in local open mode).';
    if (!this.config?.knowledge) return 'This server has no knowledge graph yet. Run: explain index';
    return null;
  }
  async #post(route, body) {
    const res = await fetch(`${this.server}/${route}`, { method: 'POST', headers: this.#headers(), body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }
  /** One real click, observed: the requests the app makes in the next 3 seconds, matched to routes. */
  async #recordClick() {
    const why = this.#runtimeReady();
    if (why) return this.#say('bot', why);
    const server = new URL(this.server, location.href).href;
    this.recorder ||= createRecorder({ win: window, exclude: (url) => { try { return new URL(url, location.href).href.startsWith(server); } catch { return false; } } });
    this.#say('bot', 'Recording: click the element in the app as a user would. It will really run. I watch only the requests it makes in the next 3 seconds (method, path, status; never data). Esc cancels.');
    const result = await this.recorder.record({ ignore: this, windowMs: 3000 });
    if (!result) return this.#say('bot', 'Recording cancelled.');
    this.selected = result.target;
    this.#showTarget();
    try {
      const data = await this.#post('observe', { element: describeElement(result.target), page: this.#page(), requests: result.requests });
      this.#say('bot', data.text);
    } catch (e) { this.#say('err', String(e.message || e)); }
  }
  /** Every interactive element on this screen, checked against the code index. No AI involved. */
  async #mapScreen() {
    const why = this.#runtimeReady();
    if (why) return this.#say('bot', why);
    this.#say('user', 'Map this screen.');
    this.#thinking(true);
    try {
      const elements = collectScreen(document, { exclude: this, describe: describeElement });
      const data = await this.#post('screen', { elements, page: this.#page() });
      this.#say('bot', data.text);
    } catch (e) { this.#say('err', String(e.message || e)); } finally { this.#thinking(false); }
  }

  // ---------- "explain it back" quiz ----------
  #setQuiz(quiz) {
    this.quiz = quiz;
    this.$('panel').classList.toggle('quiz-on', !!quiz);
    this.$('input').placeholder = quiz ? 'Your answer (or hint / skip / quit)' : 'Ask, or say "go to pricing"';
    this.$('quiz').title = quiz ? 'Stop the quiz' : 'Quiz me: explain it back';
  }
  async #startQuiz() {
    if (!this.#canAsk()) return this.#say('bot', 'Add an API key in ⚙ settings to start a quiz.');
    const about = this.mode === 'dev' ? (this.selected ? 'the code behind the selected element' : 'the code behind this screen') : 'this page';
    const focus = this.selected ? describeElement(this.selected).text || describeElement(this.selected).id : undefined;
    this.#setQuiz({ index: 1, total: QUIZ_LENGTH, focus, msgs: [{ role: 'user', content: quizStart(QUIZ_LENGTH) }] });
    this.#say('bot', `Quiz time: ${QUIZ_LENGTH} questions about ${about}. Answer in your own words. Say "hint", "skip" or "quit" any time.`);
    await this.#quizStep(false, null);
  }
  async #quizAnswer(text) {
    if (parseQuizCommand(text) === 'quit') {
      this.#setQuiz(null);
      return this.#say('bot', 'Quiz stopped. Say "quiz me" to start again.');
    }
    const before = { index: this.quiz.index, len: this.quiz.msgs.length };
    const turn = quizTurn({ index: this.quiz.index, total: this.quiz.total, input: text });
    this.quiz.msgs.push({ role: 'user', content: turn.message });
    if (turn.advance) this.quiz.index++;
    await this.#quizStep(turn.done, before);
  }
  /** @param before state to restore if the request fails (null = the quiz was just starting) */
  async #quizStep(last, before) {
    const quiz = this.quiz;
    try {
      const { text: reply } = await this.#ask({ messages: quiz.msgs, lens: 'quiz', extraSystem: '\n\n' + QUIZ_RULES, focus: quiz.focus });
      quiz.msgs.push({ role: 'assistant', content: reply });
      if (last) this.#setQuiz(null);
      this.#say('bot', reply);
      if (last) this.#say('bot', 'Quiz finished. Say "quiz me" for another round.');
    } catch (e) {
      if (before) {
        quiz.index = before.index; // the learner can simply send the same answer again
        quiz.msgs.length = before.len;
      } else {
        this.#setQuiz(null);
      }
      this.#say('err', String(e.message || e));
    }
  }

  // ---------- voice ----------
  #listen() {
    const rec = new SpeechRec();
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
    rec.onerror = (e) => this.#say('err', `Microphone: ${e.error}`);
    rec.onend = () => mic.classList.remove('on');
    rec.start();
  }

  // ---------- element picker ----------
  #startPick() {
    this.#say('bot', this.mode === 'dev'
      ? 'Click any element on the page. Then choose a lens above, or I will explain the code behind it. Press Esc to cancel.'
      : 'Click any element on the page and I will explain it. Press Esc to cancel.');
    const outline = this.$('pick-outline');
    this.picking = true;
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
      document.removeEventListener('mouseover', over, true);
      document.removeEventListener('click', click, true);
      document.removeEventListener('keydown', key, true);
    };
    const click = (e) => {
      if (e.target === this) return;
      e.preventDefault();
      e.stopPropagation();
      this.selected = e.target;
      stop();
      this.#showTarget();
      const d = describeElement(this.selected);
      this.send(this.mode === 'dev'
        ? `Explain the code behind this <${d.tag}>${d.text ? ` "${d.text.slice(0, 60)}"` : ''}: what it does, how it works end to end, why it is built this way, and how to improve it.`
        : `Explain this <${this.selected.tagName.toLowerCase()}> element: what is it for and how does it work?`);
    };
    const key = (e) => e.key === 'Escape' && stop();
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
    status: ev.status || null,
    reused: !!ev.reused,
    confidence: ev.confidence ? { level: ev.confidence.level } : null,
    citations: ev.citations ? { status: ev.citations.status, valid: ev.citations.valid, total: (ev.citations.valid || 0) + (ev.citations.outside || 0) + (ev.citations.invalid || 0), list: (ev.citations.list || []).filter((c) => c.status !== 'valid').slice(0, 8) } : null,
    coverage: ev.coverage ? { stages: (ev.coverage.stages || []).map((s) => ({ label: s.label, status: s.status, note: s.note || '' })) } : null,
    gaps: (ev.gaps || []).filter((g) => g?.type !== 'runtime').map((g) => (typeof g === 'string' ? g : g.text)).filter(Boolean).slice(0, 10),
    runtime: (ev.gaps || []).filter((g) => g?.type === 'runtime').map((g) => g.text).slice(0, 5),
  };
}
