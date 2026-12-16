// The right-hand panel: the AI explanation. A conversation; each answer streams in live and is split into four numbered
// cards by the layered headings the server asks for (Simple explanation, How it works, Technical details, Why it is
// built this way). An answer without those headings becomes one card. The evidence chip shows what the server's own
// checks said about the answer (citations and the final gate); nothing here judges the answer itself.
import { renderMarkdown } from '../../src/markdown.js';
import { CHIPS, button, h, icon } from './state.js';

const LAYERS = [
  { key: 'simple', title: 'Simple Explanation', re: 'simple explanation|in simple words|in plain words|in plain english' },
  { key: 'how', title: 'How It Works', re: 'how it works|how this works' },
  { key: 'tech', title: 'Technical Details', re: 'technical details?|technical' },
  { key: 'why', title: 'Why This Design?', re: "why it is built this way|why it's built this way|why is it built this way|why this is built this way|why this design\\??|why this design" },
];
const HEAD = new RegExp(`^\\s*(#{1,6}\\s*)?(\\d+[.)]\\s*)?(\\*\\*|__)?\\s*(${LAYERS.map((l) => `(${l.re})`).join('|')})\\s*(\\*\\*|__)?\\s*([:\\-\\u2013\\u2014])?\\s*(\\*\\*|__)?\\s*(.*)$`, 'i');

/** A heading line of one of the four layers: `{key, rest}` (rest = text after it on the same line), or null. */
export function layerOf(line) {
  const m = HEAD.exec(line);
  if (!m) return null;
  const [, hash, , open, , ...tail] = m;
  const groups = tail.slice(0, LAYERS.length); // one capture per layer alternative
  const key = LAYERS[groups.findIndex((g) => g !== undefined)]?.key;
  const [close, sep, close2, rest] = tail.slice(LAYERS.length);
  const marked = !!hash || (!!open && (!!close || !!close2)) || sep === ':' || !rest.trim();
  return key && marked ? { key, rest: rest.trim() } : null;
}

/**
 * Splits an answer by its layered headings. Text before the first heading is the preface.
 * @returns {{preface: string, sections: {key: string, title: string, body: string}[]}}
 */
export function splitLayers(text) {
  const out = { preface: '', sections: [] };
  let cur = null;
  let fence = false;
  const pre = [];
  for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    const hit = fence ? null : layerOf(line);
    if (hit && !out.sections.some((s) => s.key === hit.key)) {
      cur = { key: hit.key, title: LAYERS.find((l) => l.key === hit.key).title, lines: hit.rest ? [hit.rest] : [] };
      out.sections.push(cur);
    } else (cur ? cur.lines : pre).push(line);
  }
  out.preface = pre.join('\n').trim();
  out.sections = out.sections.map(({ key, title, lines }) => ({ key, title, body: lines.join('\n').trim() }));
  return out;
}

/** What the server's checks said about an answer, as a chip: label, tone and a plain-words title. */
export function evidenceChip(ev, citations = []) {
  const c = ev?.citations;
  const valid = c ? c.valid || 0 : citations.filter((x) => x.status === 'valid').length;
  const outside = c ? c.outside || 0 : citations.filter((x) => x.status === 'outside_evidence').length;
  const invalid = c ? c.invalid || 0 : citations.filter((x) => x.status === 'invalid').length;
  const total = valid + outside + invalid;
  const gate = ev?.gate?.status || null;
  const bits = [`${total} citation${total === 1 ? '' : 's'}`];
  if (total) bits.push(`${valid} valid${outside ? `, ${outside} outside the evidence shown` : ''}${invalid ? `, ${invalid} invalid` : ''}`);
  if (gate) bits.push(`final check: ${gate}`);
  if (ev?.recording?.used) bits.push('a recording was used');
  const title = bits.join('. ') + '.';
  if (invalid || gate === 'failed' || gate === 'sanitized') return { label: 'Check citations', tone: 'warn', count: total, title };
  if (!total) return { label: ev ? 'No citations' : 'Not checked', tone: 'muted', count: 0, title: ev ? 'This answer cites no code, so nothing could be checked against the evidence.' : 'No validation data came with this answer.' };
  if (outside) return { label: 'Partly verified', tone: 'warn', count: total, title };
  return { label: 'Evidence-Backed', tone: 'ok', count: total, title };
}

const NUM = { simple: 1, how: 2, tech: 3, why: 4 };

/**
 * @param {object} o
 * @param {(path: string, o?: object) => Promise<{ok: boolean, status: number, data: object}>} o.api  (unused for streaming; kept for symmetry)
 * @param {string} o.server
 * @param {() => object} o.headers
 * @param {() => string|null} o.traceId  the investigation the question is about
 * @param {() => void} o.onOpen          called when a question is sent (opens the slide-over on small screens)
 */
export function createAiPanel({ server, headers, traceId, onOpen = () => {} }) {
  const el = h('aside', 'ai');
  el.id = 'ai-panel';
  el.setAttribute('aria-label', 'AI explanation');

  // ---- header ----
  const head = h('header', 'ai-head');
  const title = h('h2', 'ai-title');
  title.append(icon('spark', 22), h('span', null, 'AI explanation'));
  const chip = h('span', 'chip chip--muted ai-evidence');
  chip.hidden = true;
  const chipLabel = h('span', null, '');
  const chipCount = h('span', 'chip-count', '');
  chip.append(icon('shield', 14), chipLabel, chipCount);
  const copy = button('icon-btn', 'Copy the last answer', () => copyLast(), { title: 'Copy the last answer' });
  copy.append(icon('copy', 18));
  copy.disabled = true;
  const wide = button('icon-btn ai-wide', 'Make this panel wider', () => {
    const on = el.dataset.wide !== 'true';
    el.dataset.wide = String(on);
    wide.setAttribute('aria-pressed', String(on));
    wide.setAttribute('aria-label', on ? 'Make this panel narrower' : 'Make this panel wider');
  }, { title: 'Wider or narrower' });
  wide.setAttribute('aria-pressed', 'false');
  wide.append(icon('expand', 18));
  const close = button('icon-btn ai-close', 'Close the AI explanation', () => el.dispatchEvent(new CustomEvent('ai-close', { bubbles: true })), { title: 'Close' });
  close.append(icon('chevron', 18));
  head.append(title, chip, h('span', 'spacer'), copy, wide, close);

  // ---- conversation ----
  const log = h('div', 'ai-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation');
  const live = h('div', 'sr-only');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  const intro = h('p', 'ai-empty', 'Ask a question about this investigation, or use a quick action. Answers are checked against the recorded evidence and the code.');
  log.append(intro);

  // ---- composer ----
  const composer = h('form', 'ai-composer');
  composer.setAttribute('aria-label', 'Ask a question');
  const input = h('input', 'ai-input');
  input.type = 'text';
  input.id = 'ai-input';
  input.placeholder = 'Ask anything about this flow...';
  input.setAttribute('aria-label', 'Ask anything about this flow');
  input.autocomplete = 'off';
  input.maxLength = 2000;
  const send = h('button', 'ai-send');
  send.type = 'submit';
  send.setAttribute('aria-label', 'Send');
  send.append(icon('send', 18));
  const field = h('div', 'ai-field');
  field.append(icon('spark', 18), input, send);
  const chips = h('div', 'ai-chips');
  for (const c of CHIPS) {
    const b = h('button', 'q-chip', c.label);
    b.type = 'button';
    b.addEventListener('click', () => ask(c.question));
    chips.append(b);
  }
  composer.append(field, chips);
  el.append(head, log, live, composer);

  // ---- state ----
  const history = []; // {role, content}
  let busy = null; // AbortController while an answer is streaming
  let lastText = '';

  const scroll = () => { log.scrollTop = log.scrollHeight; };
  function setBusy(on) {
    el.dataset.busy = String(on);
    log.setAttribute('aria-busy', String(on));
    send.replaceChildren(icon(on ? 'stop' : 'send', 18));
    send.setAttribute('aria-label', on ? 'Stop the answer' : 'Send');
    send.title = on ? 'Stop the answer' : 'Send';
  }
  setBusy(false);

  async function copyLast() {
    if (!lastText) return;
    try { await navigator.clipboard.writeText(lastText); live.textContent = 'Answer copied.'; copy.title = 'Copied'; setTimeout(() => { copy.title = 'Copy the last answer'; }, 1500); } catch { live.textContent = 'Copying is not allowed here.'; }
  }

  function userBubble(text) {
    const row = h('div', 'msg msg--user');
    row.append(h('div', 'bubble', text), (() => { const a = h('span', 'avatar avatar--user'); a.append(icon('user', 18)); return a; })());
    return row;
  }

  /** The live view of one answer: preface text, then cards that appear as their headings arrive. */
  function answerView() {
    const row = h('div', 'msg msg--ai');
    const av = h('span', 'avatar avatar--ai');
    av.append(icon('logo', 20));
    const col = h('div', 'ai-col');
    const status = h('p', 'ai-status', 'Thinking');
    const preface = h('div', 'ai-preface');
    const cards = h('div', 'ai-cards');
    col.append(status, preface, cards);
    row.append(av, col);
    const made = new Map(); // key -> {card, body, btn}
    let n = 0;

    function card(sec) {
      const card = h('section', `acard acard--${NUM[sec.key] || ++n}`);
      const id = `acard-${Math.random().toString(36).slice(2, 8)}`;
      const btn = h('button', 'acard-head');
      btn.type = 'button';
      btn.id = `${id}-h`;
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', `${id}-b`);
      const num = h('span', 'acard-num', String(NUM[sec.key] || n));
      btn.append(num, h('span', 'acard-title', sec.title), icon('chevron', 18));
      const body = h('div', 'acard-body md');
      body.id = `${id}-b`;
      body.setAttribute('role', 'region');
      body.setAttribute('aria-labelledby', btn.id);
      btn.addEventListener('click', () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', String(open));
        body.hidden = !open;
      });
      card.append(btn, body);
      cards.append(card);
      return { card, body };
    }

    return {
      row,
      setStatus(t) { status.textContent = t; status.hidden = !t; },
      /** @param {boolean} final  the last render: an answer without layer headings becomes one card */
      render(text, final) {
        const { preface: pre, sections } = splitLayers(text);
        if (!sections.length && final && text.trim()) {
          if (!made.has('answer')) made.set('answer', card({ key: 'answer', title: 'Answer' }));
          made.get('answer').body.replaceChildren(renderMarkdown(text));
          preface.replaceChildren();
          return;
        }
        preface.replaceChildren(pre ? renderMarkdown(pre) : '');
        preface.hidden = !pre;
        for (const s of sections) {
          if (!made.has(s.key)) made.set(s.key, card(s));
          made.get(s.key).body.replaceChildren(s.body ? renderMarkdown(s.body) : '');
        }
      },
      /** The answer was stopped: keep what was shown and say so. */
      stopped() {
        status.hidden = true;
        col.append(h('p', 'ai-status', 'Stopped.'));
      },
      fail(message) {
        status.hidden = true;
        const p = h('p', 'ai-error', message);
        p.setAttribute('role', 'alert');
        col.append(p);
      },
    };
  }

  /** POST a question; resolves {ok, status, data}. The answer arrives as lines of JSON: status, delta, reset, ping, done, error. */
  async function fetchAnswer(payload, signal, view) {
    let res;
    try {
      res = await fetch(`${server}/ask`, { method: 'POST', headers: headers(), signal, body: JSON.stringify({ ...payload, stream: true }) });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      return { ok: false, status: 0, data: { error: `Cannot reach the mikiwame server (${server}). It may be stopped or restarting.` } };
    }
    if (!/ndjson/i.test(res.headers.get('content-type') || '') || !res.body?.getReader) {
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
    }
    let acc = '';
    let outcome = null;
    let frame = 0;
    const paint = () => { frame = 0; view.render(acc, false); scroll(); };
    const onLine = (line) => {
      if (!line.trim()) return;
      let ev; try { ev = JSON.parse(line); } catch { return; }
      if (ev.t === 'status') view.setStatus(String(ev.m || ''));
      else if (ev.t === 'reset') { acc = ''; view.render('', false); }
      else if (ev.t === 'delta') { acc += String(ev.d ?? ''); view.setStatus(''); if (!frame) frame = requestAnimationFrame(paint); }
      else if (ev.t === 'done') outcome = { ok: true, status: 200, data: ev.data || {} };
      else if (ev.t === 'error') { const { t, status, ...data } = ev; outcome = { ok: false, status: status || 500, data }; }
    };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      onLine(buf);
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      return { ok: false, status: 0, data: { error: 'The connection dropped while the answer was being written. Ask again; if it keeps happening, check the terminal running mikiwame.' } };
    } finally { if (frame) cancelAnimationFrame(frame); }
    return outcome || { ok: false, status: 0, data: { error: 'The answer ended early. Ask again.' } };
  }

  const WHY = {
    403: 'Developer access is needed for this. Set the developer token (Settings) or open this page from localhost on a server started with developer access.',
    428: 'Nothing was sent: this server needs your approval before it sends code to the AI provider. Approve it once in the in-page widget (Settings), then ask again.',
    429: 'Too many questions in a minute. Wait a moment and ask again.',
    503: null,
  };

  /** Ask the AI. Resolves when the answer has finished (or failed, or was stopped). */
  async function ask(question) {
    const q = String(question ?? '').trim();
    if (!q) return;
    busy?.abort();
    onOpen();
    intro.remove();
    log.append(userBubble(q));
    const view = answerView();
    log.append(view.row);
    scroll();
    const ctrl = new AbortController();
    busy = ctrl;
    setBusy(true);
    const tid = traceId();
    const messages = [...history.slice(-6), { role: 'user', content: q }];
    let outcome;
    try {
      outcome = await fetchAnswer({ lens: 'explain', messages, ...(tid ? { traceId: tid } : {}) }, ctrl.signal, view);
    } catch (e) {
      if (e?.name === 'AbortError') { view.stopped(); outcome = null; } else throw e;
    }
    if (busy === ctrl) { busy = null; setBusy(false); }
    if (!outcome) return;
    view.setStatus('');
    if (!outcome.ok) {
      const d = outcome.data || {};
      view.fail(WHY[outcome.status] || [d.error || `Request failed (${outcome.status || 'no connection'}).`, d.hint].filter(Boolean).join(' '));
      return;
    }
    const d = outcome.data;
    const text = String(d.text ?? '');
    view.render(text, true);
    history.push({ role: 'user', content: q }, { role: 'assistant', content: text.slice(0, 4000) }); // "assistant" is the API's role name
    lastText = text;
    copy.disabled = !text;
    const c = evidenceChip(d.evidence, d.citations || []);
    chip.hidden = false;
    chip.className = `chip chip--${c.tone} ai-evidence`;
    chip.title = c.title;
    chipLabel.textContent = c.label;
    chipCount.textContent = c.count ? ` · ${c.count}` : '';
    live.textContent = 'Answer ready.';
    el.dispatchEvent(new CustomEvent('ai-answer', { bubbles: true, detail: { text, evidence: d.evidence || null, citations: d.citations || [], sources: d.sources || [] } }));
    scroll();
  }

  composer.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) { busy.abort(); return; }
    const q = input.value.trim();
    if (!q) return;
    input.value = '';
    ask(q);
  });

  return { el, ask, focusInput: () => { onOpen(); input.focus(); }, get busy() { return !!busy; } };
}
