// The investigation card: "what really happened when you clicked this", built only from the server's flow
// (src/investigate/flow.js). Every item says how it is known: Observed (recorded while it ran), Code says (read from the
// source, NOT proof it ran) or Not observed. DOM nodes only, never HTML strings; nothing here calls an AI by itself.
// Simple by default (the story and the request timeline); the technical detail is one click away in each request.

const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const STATE = {
  observed: ['Observed', 'It was recorded while it ran.'],
  static: ['Code says', 'Read from the source code (static analysis). It describes what the code can do, not proof that it ran.'],
  not_observed: ['Not observed', 'Nothing in the recording shows this, so it is not claimed.'],
  unknown: ['Unknown', 'There is no evidence either way.'],
};
const ROLE = { middleware: 'Middleware', controller: 'Controller', service: 'Service', database: 'Database access', other: 'Function' };
export const EXPLAIN_QUESTION = 'Explain this interaction end to end: what happened, why it happened, which functions handled it, why the API was called, what data was sent and returned, how the backend processed it, any database step that is established, and what happens next. Separate what was recorded from what the code says.';

const statusClass = (s) => (s === null || s === undefined ? 'none' : s >= 500 ? 'err' : s >= 400 ? 'warn' : s >= 200 && s < 400 ? 'ok' : 'none');
const loc = (file, line) => (file ? `${file}${line ? `:${line}` : ''}` : '');

function badge(state) {
  const [text, title] = STATE[state] || STATE.unknown;
  const b = h('span', `inv-badge inv-badge--${state}`, text);
  b.title = title;
  return b;
}

/** A file:line chip. Pressing it shows the code around that line, right under it (from the code index, no AI). */
function locChip(file, line, fetchSource, box) {
  const b = h('button', 'inv-loc', loc(file, line));
  b.type = 'button';
  b.title = 'Show this code';
  b.setAttribute('aria-expanded', 'false');
  b.onclick = async () => {
    if (b.getAttribute('aria-expanded') === 'true') { box.replaceChildren(); box.hidden = true; b.setAttribute('aria-expanded', 'false'); return; }
    b.setAttribute('aria-expanded', 'true');
    box.hidden = false;
    box.replaceChildren(h('p', 'muted', 'Loading…'));
    try {
      const data = await fetchSource(file, line || 1);
      const pre = h('pre', 'inv-src');
      for (const l of data.lines) {
        const row = h('div', l.n === data.line ? 'src-line src-line--hit' : 'src-line');
        row.append(h('span', 'src-n', String(l.n)), h('span', 'src-t', l.text || ' '));
        pre.append(row);
      }
      box.replaceChildren(pre);
    } catch (e) { box.replaceChildren(h('p', 'muted', `Source unavailable: ${e.message}`)); }
  };
  return b;
}

function kv(obj) {
  const t = h('dl', 'inv-kv');
  const keys = Object.keys(obj || {});
  if (!keys.length) { t.append(h('dd', 'muted', 'none')); return t; }
  for (const k of keys) { t.append(h('dt', null, k), h('dd', obj[k] === '[REDACTED]' ? 'redacted' : null, String(obj[k]))); }
  return t;
}

function section(title, hint) {
  const s = h('div', 'inv-sec');
  s.append(h('h4', null, title));
  if (hint) s.append(h('p', 'muted', hint));
  return s;
}

function requestRow(r, i, total, { fetchSource, ask }) {
  const d = h('details', `inv-req inv-req--${statusClass(r.status)}`);
  const sum = h('summary');
  const left = Math.min(98, (r.startMs / total) * 100);
  const width = Math.max(2, Math.min(100 - left, (r.durMs / total) * 100));
  sum.append(h('span', 'inv-method', r.method), h('span', 'inv-url', r.url), h('span', `inv-status inv-status--${statusClass(r.status)}`, r.status === null ? 'no response' : `${r.status}${r.net?.statusText ? ` ${r.net.statusText}` : ''}`), h('span', 'inv-ms', `${r.durMs} ms`));
  const track = h('span', 'inv-track');
  const bar = h('span', `inv-bar inv-bar--${statusClass(r.status)}`);
  bar.style.left = `${left}%`;
  bar.style.width = `${width}%`;
  track.append(bar);
  sum.append(track);
  d.append(sum);

  const body = h('div', 'inv-req-body');
  // Where this is in the code.
  const where = section('Where this is in the code');
  const srcBox = h('div', 'inv-srcbox'); srcBox.hidden = true;
  const row = (label, state, file, line, text, how) => {
    const p = h('div', 'inv-where');
    p.append(h('strong', null, label), badge(state));
    if (text) p.append(h('span', null, text));
    if (file) p.append(locChip(file, line, fetchSource, srcBox));
    if (how) p.append(h('span', 'muted', how));
    where.append(p);
  };
  row('Frontend', r.frontend.state, r.frontend.file, r.frontend.line, r.frontend.fn, r.frontend.how);
  row('Backend', r.backend.state, r.backend.file, r.backend.line, [r.backend.route, r.backend.handler ? `handled by ${r.backend.handler.name}` : ''].filter(Boolean).join(' · ') || null, r.backend.how);
  where.append(srcBox);
  body.append(where);

  if (r.steps.length) {
    const s = section('What ran on the server', r.steps.some((x) => x.static) ? 'The backend was not recorded: these are the functions the code says this route calls.' : 'In the order they ran. The role (middleware, service...) is read from the file and function name, so it is a label, not proof.');
    const ol = h('ol', 'inv-steps');
    const box = h('div', 'inv-srcbox'); box.hidden = true;
    for (const st of r.steps) {
      const li = h('li', st.outcome === 'error' ? 'failed' : '');
      li.style.marginLeft = `${Math.min(st.depth, 4) * 12}px`;
      li.append(h('span', `inv-role inv-role--${st.role}`, ROLE[st.role] || 'Function'), h('strong', null, st.name), badge(st.static ? 'static' : 'observed'));
      if (!st.static) li.append(h('span', 'inv-ms', `${Math.round(st.durMs * 10) / 10} ms`));
      if (st.file) li.append(locChip(st.file, st.line, fetchSource, box));
      if (st.error) li.append(h('span', 'inv-fail', `${st.error.name}: ${st.error.message}`));
      ol.append(li);
    }
    s.append(ol, box);
    body.append(s);
  }

  if (r.net) {
    const sent = section('What was sent', 'Only headers the page set itself are visible here.');
    sent.append(h('div', 'inv-line', `${r.net.method || r.method} ${r.net.url || r.url}`));
    sent.append(h('h5', null, 'Headers'), kv(r.net.reqHeaders));
    sent.append(h('h5', null, 'Body'), r.net.reqBody ? h('pre', 'inv-pre', r.net.reqBody) : h('p', 'muted', 'No body.'));
    const back = section('What came back');
    back.append(h('div', 'inv-line', r.status === null ? 'No response (the request failed before one arrived).' : `Status ${r.status}${r.net.statusText ? ` ${r.net.statusText}` : ''} after ${r.durMs} ms`));
    if (r.net.error) back.append(h('p', 'inv-fail', r.net.error));
    back.append(h('h5', null, 'Headers'), kv(r.net.resHeaders));
    back.append(h('h5', null, 'Body'), r.net.resBody ? h('pre', 'inv-pre', r.net.resBody) : h('p', 'muted', 'No body.'));
    body.append(sent, back, h('p', 'muted', 'Values shown as redacted were hidden on purpose before anything was stored: passwords, tokens, cookies, keys and personal data.'));
  } else {
    body.append(h('p', 'inv-nocap', 'The headers and bodies of this request were not captured, so none are shown.'));
  }
  const q = h('button', 'inv-ask', 'Ask the AI about this request');
  q.type = 'button';
  q.onclick = () => ask(`Explain this request: ${r.method} ${r.path}${r.status !== null ? ` (status ${r.status})` : ''}. Why was it sent, what data went out and came back, how did the backend handle it, and what happens next? Separate what was recorded from what the code says.`);
  body.append(q);
  d.append(body);
  return d;
}

/**
 * @param {object} flow  from GET investigate/flow
 * @param {{fetchSource: (file: string, line: number) => Promise<{line: number, lines: {n: number, text: string}[]}>, ask: (question: string) => void}} o
 */
export function renderInvestigation(flow, { fetchSource, ask }) {
  const root = h('section', 'inv-card');
  root.setAttribute('aria-label', 'Investigation');
  const head = h('div', 'inv-head');
  const title = h('div');
  title.append(h('strong', 'inv-title', 'Investigation'), h('span', 'muted', ` ${flow.trigger?.label ? `click on “${flow.trigger.label}”` : 'your click'} · ${flow.requests.length} request${flow.requests.length === 1 ? '' : 's'} · ${flow.durMs} ms`));
  const go = h('button', 'inv-explain', 'Explain with AI');
  go.type = 'button';
  go.title = 'Asks your AI model to explain this recording. You approve what is sent first.';
  go.onclick = () => ask(EXPLAIN_QUESTION);
  head.append(title, go);
  root.append(head);
  root.append(h('p', 'inv-intro', 'This is what really happened when you clicked. Each step says how it is known: Observed means it was recorded while it ran; Code says means it was read from the source and is not proof it ran.'));

  const srcBox = h('div', 'inv-srcbox'); srcBox.hidden = true;
  if (flow.stages.length) {
    const ol = h('ol', 'inv-flow');
    for (const s of flow.stages) {
      const li = h('li', `inv-step inv-step--${s.state}${s.failed ? ' failed' : ''}`);
      const top = h('div', 'inv-step-top');
      top.append(h('span', 'inv-dot'), h('strong', null, s.label), badge(s.state));
      const ex = h('button', 'inv-why', '?');
      ex.type = 'button';
      ex.title = 'Ask the AI about this step';
      ex.setAttribute('aria-label', `Ask the AI about this step: ${s.label}`);
      ex.onclick = () => ask(`Explain this step of the interaction: "${s.label}"${s.file ? ` (${loc(s.file, s.line)})` : ''}. What does it do, why is it there, and what happens if it fails? Separate what was recorded from what the code says.`);
      top.append(ex);
      li.append(top);
      if (s.detail) li.append(h('div', 'inv-detail', s.detail));
      if (s.file) { const l = h('div', 'inv-where'); l.append(locChip(s.file, s.line, fetchSource, srcBox)); if (s.locationState === 'static') l.append(h('span', 'muted', 'location from the code index')); li.append(l); }
      ol.append(li);
    }
    root.append(ol, srcBox);
  }

  if (flow.requests.length) {
    root.append(h('h4', 'inv-h', 'Requests'));
    const total = Math.max(1, ...flow.requests.map((r) => r.startMs + r.durMs));
    const list = h('div', 'inv-reqs');
    flow.requests.forEach((r, i) => list.append(requestRow(r, i, total, { fetchSource, ask })));
    root.append(list);
  } else {
    root.append(h('p', 'inv-nocap', 'No request was captured for this click. Nothing is shown rather than guessed.'));
  }
  if (flow.notes.length) { const ul = h('ul', 'inv-notes'); for (const n of flow.notes) ul.append(h('li', null, n)); root.append(ul); }
  return root;
}
