// API REQUESTS: every request the recording captured, with Headers / Payload / Response tabs. The data is exactly what
// the server stored, already redacted; [REDACTED] is shown as a pill and nothing is reconstructed.
import { h, icon, fmtMs, askButton, copyText, withRedactions, keepFocus, selectionOf } from './dom.js';

const TABS = [['headers', 'Headers'], ['payload', 'Payload'], ['response', 'Response']];
const MAX_SHOWN = 6000;
const statusClass = (r) => (r.status == null ? 'none' : r.status >= 500 ? 'err' : r.status >= 400 ? 'warn' : r.status >= 300 ? 'info' : 'ok');

function prettyBody(text) {
  if (typeof text !== 'string' || !text) return '';
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
const headerText = (o) => Object.entries(o || {}).map(([k, v]) => `${k}: ${v}`).join('\n');

export function createRequestsPanel(ctx) {
  const root = h('section', 'pn pn-card pn-reqs');
  root.setAttribute('aria-label', 'API requests');
  const sel = selectionOf(ctx);
  let state = ctx.state || {};
  const tabOf = new Map(); // request spanId -> tab key
  let copied = '';

  const idxOf = () => {
    const reqs = state.flow?.requests || [];
    const i = sel.get().reqIdx;
    if (Number.isInteger(i) && reqs[i]) return i;
    const p = reqs.findIndex((r) => !r.thirdParty);
    return p >= 0 ? p : 0;
  };

  function block(title, text, key) {
    const box = h('div', 'pn-code');
    const head = h('div', 'pn-code-head');
    head.append(h('span', 'pn-code-title', title));
    const cp = h('button', 'pn-mini'); cp.type = 'button'; cp.dataset.fk = `copy:${key}`;
    cp.append(icon('copy', 13), h('span', null, copied === key ? 'Copied' : 'Copy'));
    cp.setAttribute('aria-label', `Copy ${title} (redacted)`);
    cp.onclick = () => copyText(text, (ok) => { copied = ok ? key : ''; keepFocus(root, render); setTimeout(() => { if (copied === key) { copied = ''; keepFocus(root, render); } }, 1500); });
    head.append(cp);
    const pre = h('pre', 'pn-pre');
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', title);
    const shown = text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}\n… (${text.length - MAX_SHOWN} more characters not shown)` : text;
    pre.append(withRedactions(shown));
    box.append(head, pre);
    return box;
  }
  const none = (msg) => h('p', 'pn-empty pn-empty--inline', msg);

  function body(r, tab) {
    const wrap = h('div', 'pn-tabpanel');
    wrap.setAttribute('role', 'tabpanel');
    wrap.id = `pn-tp-${r.spanId}`;
    wrap.setAttribute('aria-labelledby', `pn-tab-${r.spanId}-${tab}`);
    if (!r.net) { wrap.append(none('Not captured: the recorder did not keep the headers or bodies of this request.')); return wrap; }
    const n = r.net;
    if (tab === 'headers') {
      const rq = headerText(n.reqHeaders); const rs = headerText(n.resHeaders);
      if (!rq && !rs) wrap.append(none('Not captured: no headers were recorded for this request.'));
      if (rq) wrap.append(block('Request headers', rq, `${r.spanId}:rq`));
      if (rs) wrap.append(block('Response headers', rs, `${r.spanId}:rs`));
      if (rq && !n.reqHeaders?.accept && !n.reqHeaders?.['user-agent']) wrap.append(h('p', 'pn-note', 'Only the headers the app set itself are recorded; the browser adds others.'));
    } else if (tab === 'payload') {
      const t = prettyBody(n.reqBody);
      if (t) wrap.append(block('Request body', t, `${r.spanId}:pl`)); else wrap.append(none(r.method === 'GET' || r.method === 'HEAD' ? 'This request has no body.' : 'Not captured: no request body was recorded.'));
    } else {
      const t = prettyBody(n.resBody);
      if (t) wrap.append(block('Response body', t, `${r.spanId}:rb`)); else wrap.append(none(r.status == null ? 'No response was received.' : 'Not captured: no response body was recorded.'));
    }
    return wrap;
  }

  function tabs(r, active) {
    const list = h('div', 'pn-tabs');
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', 'Request details');
    const btns = TABS.map(([k, label]) => {
      const b = h('button', 'pn-tab', label);
      b.type = 'button'; b.id = `pn-tab-${r.spanId}-${k}`; b.dataset.fk = `tab:${r.spanId}:${k}`;
      b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(k === active)); b.setAttribute('aria-controls', `pn-tp-${r.spanId}`);
      b.tabIndex = k === active ? 0 : -1;
      b.onclick = () => { tabOf.set(r.spanId, k); keepFocus(root, render); };
      return b;
    });
    list.onkeydown = (e) => {
      const i = btns.indexOf(document.activeElement);
      if (i < 0) return;
      const to = { ArrowRight: (i + 1) % btns.length, ArrowLeft: (i + btns.length - 1) % btns.length, Home: 0, End: btns.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      tabOf.set(r.spanId, TABS[to][0]);
      keepFocus(root, () => { render(); });
      root.querySelector(`[data-fk="tab:${r.spanId}:${TABS[to][0]}"]`)?.focus();
    };
    list.append(...btns);
    return list;
  }

  function render() {
    root.replaceChildren();
    const reqs = state.flow?.requests || [];
    const head = h('div', 'pn-head');
    head.append(h('h3', 'pn-title', 'API Requests'), h('span', 'pn-count', `${reqs.length} request${reqs.length === 1 ? '' : 's'}`));
    root.append(head);
    if (!reqs.length) { root.append(h('p', 'pn-empty', state.flow ? 'No network request was made in the recorded window.' : 'No interaction recorded yet.')); return; }
    const cur = idxOf();
    const list = h('ul', 'pn-reqlist');
    reqs.forEach((r, i) => {
      const open = i === cur;
      const li = h('li', `pn-req${open ? ' is-open' : ''}`);
      const top = h('button', 'pn-req-top');
      top.type = 'button'; top.dataset.fk = `req:${i}`; top.dataset.idx = String(i);
      top.setAttribute('aria-expanded', String(open));
      const st = r.status == null ? 'no response' : `${r.status}${r.net?.statusText ? ` ${r.net.statusText}` : ''}`;
      top.setAttribute('aria-label', `${r.method} ${r.path}, ${st}${Number.isFinite(r.durMs) ? `, ${fmtMs(r.durMs)}` : ''}${r.thirdParty ? ', another site' : ''}. ${open ? 'Selected' : 'Select to show details'}.`);
      const chip = h('span', `pn-status pn-status--${r.failed && statusClass(r) === 'ok' ? 'err' : statusClass(r)}`, st);
      const ms = h('span', 'pn-ms', Number.isFinite(r.durMs) ? fmtMs(r.durMs) : '');
      const line = h('span', 'pn-req-line');
      line.append(h('span', `pn-method pn-method--${r.method}`, r.method), h('span', 'pn-path', r.path));
      if (r.thirdParty) line.append(h('span', 'pn-chip pn-chip--muted', 'other site'));
      top.append(chip, ms, line);
      top.onclick = () => sel.set({ reqIdx: i, stage: undefined, loc: undefined });
      li.append(top);
      if (open) {
        const active = tabOf.get(r.spanId) || 'headers';
        li.append(tabs(r, active), body(r, active));
        const foot = h('div', 'pn-req-foot');
        foot.append(askButton(ctx, `${r.method} ${r.path}`, `Explain the request ${r.method} ${r.path} (${st}${Number.isFinite(r.durMs) ? `, ${fmtMs(r.durMs)}` : ''}) using only what was recorded. Redacted values stay hidden.`));
        li.append(foot);
      }
      list.append(li);
    });
    root.append(list);
    root.append(h('p', 'sr-live pn-sr', copied ? 'Copied to the clipboard' : ''));
    root.lastChild.setAttribute('aria-live', 'polite');
  }

  const off = sel.on(() => keepFocus(root, render));
  render();
  return { el: root, update(next) { state = next || ctx.state || {}; keepFocus(root, render); }, destroy() { off(); root.remove(); } };
}
