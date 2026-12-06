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

const SETTINGS_KEY = 'explain-it-back:settings';
const CHAT_KEY = 'explain-it-back:chat';
const QUIZ_LENGTH = 3;
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const DEV_LENSES = [
  ['explain', 'Explain'], ['what', 'What'], ['how', 'How'], ['why', 'Why'], ['design', 'Design'],
  ['improve', 'Improve'], ['bugs', 'Find bugs'], ['flow', 'Trace flow'], ['quiz', 'Quiz me'], ['overview', 'Architecture'],
];

const css = `
:host { all: initial; font-family: system-ui, sans-serif; }
* { box-sizing: border-box; }
#fab { position: fixed; right: 20px; bottom: 20px; width: 56px; height: 56px; border-radius: 50%;
  border: 0; background: #4f46e5; color: #fff; cursor: pointer; box-shadow: 0 4px 14px #0004; z-index: 2147483647; }
#fab svg { width: 28px; height: 28px; fill: currentColor; }
#panel { position: fixed; right: 20px; bottom: 88px; width: min(420px, calc(100vw - 40px)); height: min(620px, 78vh);
  display: flex; flex-direction: column; background: #fff; color: #111; border-radius: 12px;
  box-shadow: 0 8px 30px #0005; overflow: hidden; z-index: 2147483647; }
#panel[hidden] { display: none; }
header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #4f46e5; color: #fff; font-weight: 600; }
header span { flex: 1; }
header button { background: none; border: 0; color: #fff; cursor: pointer; font-size: 18px; }
#modes { display: flex; border: 1px solid #fff8; border-radius: 6px; overflow: hidden; }
#modes[hidden] { display: none; }
#modes button { font-size: 12px; padding: 3px 8px; font-weight: 600; }
#modes button[aria-pressed="true"] { background: #fff; color: #4f46e5; }
#lenses { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 8px; border-bottom: 1px solid #eee; background: #fafafa; }
#lenses[hidden] { display: none; }
#lenses button { font-size: 12px; border: 1px solid #c7d2fe; background: #eef2ff; color: #3730a3; border-radius: 999px; padding: 3px 9px; cursor: pointer; }
#target { font-size: 12px; color: #555; padding: 4px 10px; border-bottom: 1px solid #eee; }
#target[hidden] { display: none; }
#log { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.msg { max-width: 92%; padding: 8px 10px; border-radius: 10px; word-break: break-word; font-size: 14px; line-height: 1.45; }
.msg p { margin: 0 0 6px; } .msg p:last-child { margin-bottom: 0; }
.msg ul, .msg ol { margin: 4px 0 6px; padding-left: 20px; }
.msg pre { background: #111827; color: #e5e7eb; padding: 8px; border-radius: 6px; overflow-x: auto; font-size: 12px; margin: 6px 0; }
.msg code { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; background: #0000000d; padding: 0 3px; border-radius: 3px; }
.msg pre code { background: none; padding: 0; }
.user { align-self: flex-end; background: #e0e7ff; white-space: pre-wrap; }
.bot { align-self: flex-start; background: #f3f4f6; }
.err { align-self: flex-start; background: #fee2e2; white-space: pre-wrap; }
.sources { margin-top: 6px; padding-top: 6px; border-top: 1px dashed #ccc; font-size: 12px; color: #444; }
.sources div { font-family: ui-monospace, Consolas, monospace; }
.thinking { align-self: flex-start; font-size: 13px; color: #666; }
#settings { padding: 12px; border-bottom: 1px solid #ddd; display: grid; gap: 8px; font-size: 13px; }
#settings[hidden], #settings [hidden] { display: none; }
#settings input, #settings select { width: 100%; padding: 6px; }
footer { display: flex; gap: 6px; padding: 8px; border-top: 1px solid #ddd; }
footer input { flex: 1; padding: 8px; font-size: 14px; min-width: 0; }
footer button { border: 1px solid #ccc; background: #fff; border-radius: 8px; cursor: pointer; padding: 0 10px; font-size: 16px; }
footer button.on { background: #fecaca; }
footer button[hidden] { display: none; }
.quiz-on #quiz { background: #ddd6fe; }
`;

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>';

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
    text: (target.innerText || target.textContent || target.value || '').replace(/\s+/g, ' ').trim().slice(0, 200) || undefined,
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
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${css}</style>
      <button id="fab" aria-label="Open assistant" title="Ask about this page">${ICON}</button>
      <section id="panel" hidden aria-label="Page assistant">
        <header><span>Explain this</span>
          <div id="modes" role="group" aria-label="Mode" hidden>
            <button id="mode-user" aria-pressed="true" title="Help using the app">User</button>
            <button id="mode-dev" aria-pressed="false" title="How the code behind this screen works">Dev</button>
          </div>
          <button id="gear" aria-label="Settings" title="Settings">⚙</button>
          <button id="close" aria-label="Close">✕</button></header>
        <div id="settings" hidden>
          <label data-direct>Provider <select id="provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></label>
          <label data-direct>API key <input id="key" type="password" autocomplete="off" placeholder="stored only in this browser"></label>
          <label data-direct>Model <input id="model" placeholder="default"></label>
          <label data-server>Developer token <input id="devtoken" type="password" autocomplete="off" placeholder="unlocks Dev mode"></label>
          <label><input id="speak" type="checkbox" style="width:auto"> Read answers aloud</label>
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
    $('fab').onclick = () => this.#toggle();
    $('close').onclick = () => this.#toggle(false);
    $('gear').onclick = () => ($('settings').hidden = !$('settings').hidden);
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

    // Restore the conversation so it survives page navigations.
    const saved = this.#load(sessionStorage, CHAT_KEY, { open: false, msgs: [] });
    this.mode = saved.mode || this.getAttribute('mode') || 'user';
    this.#setQuiz(saved.quiz || null);
    this.msgs = saved.msgs.slice(); // keep them, or the next save would drop the restored history
    saved.msgs.forEach((m) => this.#render(m.who, m.text, m.sources));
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
  #persist() {
    try {
      sessionStorage.setItem(CHAT_KEY, JSON.stringify({ open: !this.$('panel').hidden, msgs: this.msgs.slice(-30), quiz: this.quiz, mode: this.mode }));
    } catch {}
  }
  #toggle(open = this.$('panel').hidden) {
    this.$('panel').hidden = !open;
    if (open) this.$('input').focus();
    this.#persist();
  }
  #saveSettings() {
    const $ = this.$;
    this.settings = {
      provider: $('provider').value,
      apiKey: $('key').value || this.settings.apiKey || '',
      model: $('model').value.trim(),
      devToken: $('devtoken').value || this.settings.devToken || '',
      speak: $('speak').checked,
    };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
    $('key').value = '';
    $('devtoken').value = '';
    $('settings').hidden = true;
    if (this.server) {
      this.#say('bot', this.settings.devToken ? 'Saved. Developer token stored in this browser.' : 'Saved.');
      this.#loadConfig();
    } else {
      this.#say('bot', this.settings.apiKey ? 'Saved. AI explanations are on.' : 'Saved. No API key yet, so only navigation commands work.');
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
    if (mode === 'dev' && this.config?.modes?.dev === 'token' && !this.settings.devToken) {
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
  #render(who, text, sources) {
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
    this.$('log').append(d);
    this.$('log').scrollTop = this.$('log').scrollHeight;
  }
  #say(who, text, sources) {
    this.msgs.push({ who, text, ...(sources?.length ? { sources: sources.slice(0, 8) } : {}) });
    this.#render(who, text, sources);
    this.#persist();
    if (who === 'bot' && this.settings.speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text.replace(/[*`#]/g, '')));
    }
  }
  #thinking(on) {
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

  async send(text) {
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
      const { text: answer, sources } = await this.#ask({ messages: this.history.slice(-10), lens: this.lens || 'explain' });
      this.history.push({ role: 'assistant', content: answer });
      this.#say('bot', answer, sources);
    } catch (e) {
      this.history.pop();
      this.#say('err', String(e.message || e));
    } finally {
      this.lens = null;
    }
  }
  #canAsk() {
    return !!(this.server || this.settings.apiKey || this.getAttribute('proxy-url'));
  }
  #headers() {
    return { 'content-type': 'application/json', ...(this.settings.devToken ? { 'x-explain-dev-token': this.settings.devToken } : {}) };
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
          body: JSON.stringify({ mode: this.mode, lens, messages, page: this.#page(), element: this.selected ? describeElement(this.selected) : undefined, focus }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return { text: data.text ?? '', sources: data.sources || [] };
      }
      const provider = this.settings.provider || this.getAttribute('provider') || 'anthropic';
      const text = await ask({
        provider,
        apiKey: this.settings.apiKey,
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
    if (lens === 'overview') {
      this.#say('user', 'Give me the architecture overview.');
      try {
        const { text, sources } = await this.#ask({ messages: [{ role: 'user', content: 'Give me the architecture overview.' }], route: 'overview' });
        this.#say('bot', text, sources);
      } catch (e) { this.#say('err', String(e.message || e)); }
      return;
    }
    const subject = this.selected ? `this <${describeElement(this.selected).tag}>${describeElement(this.selected).text ? ` "${describeElement(this.selected).text.slice(0, 40)}"` : ''}` : 'this screen';
    const q = { explain: `Explain ${subject}.`, what: `What does ${subject} do?`, how: `How does ${subject} work, step by step?`, why: `Why is ${subject} built this way?`, design: `What are the design and engineering decisions behind ${subject}?`, improve: `How could ${subject} be made better?`, flow: `Trace the full flow of ${subject}, end to end.`, bugs: `Find bugs in ${subject} and the code it runs.` }[lens];
    this.lens = lens;
    return this.send(q);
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
    let prev = null;
    let prevOutline = '';
    const clear = () => { if (prev) prev.style.outline = prevOutline; prev = null; };
    const over = (e) => {
      if (e.target === this) return;
      clear();
      prev = e.target;
      prevOutline = prev.style.outline;
      prev.style.outline = '2px solid #4f46e5';
    };
    const stop = () => {
      clear();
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
