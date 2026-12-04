// <explain-widget> — floating chatbot that explains the current page.
// Usage: <script type="module" src=".../explain-widget.js"></script><explain-widget></explain-widget>
// Attributes: provider="anthropic|openai"  model="..."  proxy-url="https://your-server/ask"
import { ask, defaultModel } from '../src/llm.js';
import { parseIntent, performIntent } from '../src/nav.js';
import { collectPageContext, buildSystemPrompt } from '../src/context.js';

const SETTINGS_KEY = 'explain-it-back:settings';
const CHAT_KEY = 'explain-it-back:chat';
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

const css = `
:host { all: initial; font-family: system-ui, sans-serif; }
* { box-sizing: border-box; }
#fab { position: fixed; right: 20px; bottom: 20px; width: 56px; height: 56px; border-radius: 50%;
  border: 0; background: #4f46e5; color: #fff; cursor: pointer; box-shadow: 0 4px 14px #0004; z-index: 2147483647; }
#fab svg { width: 28px; height: 28px; fill: currentColor; }
#panel { position: fixed; right: 20px; bottom: 88px; width: min(380px, calc(100vw - 40px)); height: min(560px, 70vh);
  display: flex; flex-direction: column; background: #fff; color: #111; border-radius: 12px;
  box-shadow: 0 8px 30px #0005; overflow: hidden; z-index: 2147483647; }
#panel[hidden] { display: none; }
header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #4f46e5; color: #fff; font-weight: 600; }
header span { flex: 1; }
header button { background: none; border: 0; color: #fff; cursor: pointer; font-size: 18px; }
#log { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.msg { max-width: 88%; padding: 8px 10px; border-radius: 10px; white-space: pre-wrap; word-break: break-word; font-size: 14px; line-height: 1.4; }
.user { align-self: flex-end; background: #e0e7ff; }
.bot { align-self: flex-start; background: #f3f4f6; }
.err { align-self: flex-start; background: #fee2e2; }
#settings { padding: 12px; border-bottom: 1px solid #ddd; display: grid; gap: 8px; font-size: 13px; }
#settings[hidden] { display: none; }
#settings input, #settings select { width: 100%; padding: 6px; }
footer { display: flex; gap: 6px; padding: 8px; border-top: 1px solid #ddd; }
footer input { flex: 1; padding: 8px; font-size: 14px; min-width: 0; }
footer button { border: 1px solid #ccc; background: #fff; border-radius: 8px; cursor: pointer; padding: 0 10px; font-size: 16px; }
footer button.on { background: #fecaca; }
footer button[hidden] { display: none; }
`;

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>';

class ExplainWidget extends HTMLElement {
  connectedCallback() {
    this.history = [];
    this.selected = null;
    this.settings = this.#load(localStorage, SETTINGS_KEY, {});
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${css}</style>
      <button id="fab" aria-label="Open assistant" title="Ask about this page">${ICON}</button>
      <section id="panel" hidden aria-label="Page assistant">
        <header><span>Explain this</span>
          <button id="gear" aria-label="Settings" title="Settings">⚙</button>
          <button id="close" aria-label="Close">✕</button></header>
        <div id="settings" hidden>
          <label>Provider <select id="provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></label>
          <label>API key <input id="key" type="password" autocomplete="off" placeholder="stored only in this browser"></label>
          <label>Model <input id="model" placeholder="default"></label>
          <label><input id="speak" type="checkbox" style="width:auto"> Read answers aloud</label>
          <button id="save">Save</button>
        </div>
        <div id="log" role="log" aria-live="polite"></div>
        <footer>
          <button id="pick" title="Pick an element to explain" aria-label="Pick an element">🎯</button>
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
    if (SpeechRec) {
      $('mic').hidden = false;
      $('mic').onclick = () => this.#listen();
    }
    $('provider').value = this.settings.provider || this.getAttribute('provider') || 'anthropic';
    $('model').value = this.settings.model || this.getAttribute('model') || '';
    $('speak').checked = !!this.settings.speak;
    // Restore the conversation so it survives page navigations.
    const saved = this.#load(sessionStorage, CHAT_KEY, { open: false, msgs: [] });
    saved.msgs.forEach((m) => this.#render(m.who, m.text));
    this.history = saved.msgs.filter((m) => m.who !== 'err').map((m) => ({ role: m.who === 'user' ? 'user' : 'assistant', content: m.text }));
    if (saved.open) this.#toggle(true);
    else if (!saved.msgs.length) this.#say('bot', 'Hi! Ask me about this page, pick an element with 🎯, or say "go to <link>". Add an API key in ⚙ to get explanations.');
  }

  #load(store, key, fallback) {
    try { return JSON.parse(store.getItem(key)) || fallback; } catch { return fallback; }
  }
  #persist() {
    try {
      const msgs = [...this.$('log').children].slice(-30).map((n) => ({ who: n.dataset.who, text: n.textContent }));
      sessionStorage.setItem(CHAT_KEY, JSON.stringify({ open: !this.$('panel').hidden, msgs }));
    } catch {}
  }
  #toggle(open = this.$('panel').hidden) {
    this.$('panel').hidden = !open;
    if (open) this.$('input').focus();
    this.#persist();
  }
  #saveSettings() {
    const $ = this.$;
    this.settings = { provider: $('provider').value, apiKey: $('key').value || this.settings.apiKey || '', model: $('model').value.trim(), speak: $('speak').checked };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {}
    $('key').value = '';
    $('settings').hidden = true;
    this.#say('bot', this.settings.apiKey ? 'Saved. AI explanations are on.' : 'Saved. No API key yet, so only navigation commands work.');
  }
  #render(who, text) {
    const d = document.createElement('div');
    d.className = `msg ${who}`;
    d.dataset.who = who;
    d.textContent = text; // textContent on purpose: never render model output as HTML
    this.$('log').append(d);
    this.$('log').scrollTop = this.$('log').scrollHeight;
  }
  #say(who, text) {
    this.#render(who, text);
    this.#persist();
    if (who === 'bot' && this.settings.speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    }
  }

  async #submit() {
    const text = this.$('input').value.trim();
    if (!text) return;
    this.$('input').value = '';
    await this.send(text);
  }

  async send(text) {
    this.#say('user', text);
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
      const provider = this.settings.provider || this.getAttribute('provider') || 'anthropic';
      const answer = await ask({
        provider,
        apiKey: this.settings.apiKey,
        model: this.settings.model || this.getAttribute('model') || defaultModel(provider),
        proxyUrl: this.getAttribute('proxy-url') || undefined,
        browser: true,
        system: buildSystemPrompt(collectPageContext(document, window, { selected: this.selected })),
        messages: this.history.slice(-10),
      });
      this.history.push({ role: 'assistant', content: answer });
      this.#say('bot', answer);
    } catch (e) {
      this.history.pop();
      this.#say('err', String(e.message || e));
    }
  }
  #canAsk() {
    return !!(this.settings.apiKey || this.getAttribute('proxy-url'));
  }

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

  #startPick() {
    this.#say('bot', 'Click any element on the page and I will explain it. Press Esc to cancel.');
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
      this.send(`Explain this <${this.selected.tagName.toLowerCase()}> element: what is it for and how does it work?`);
    };
    const key = (e) => e.key === 'Escape' && stop();
    document.addEventListener('mouseover', over, true);
    document.addEventListener('click', click, true);
    document.addEventListener('keydown', key, true);
  }
}

if (!customElements.get('explain-widget')) customElements.define('explain-widget', ExplainWidget);
export { ExplainWidget };
