// The investigation views of the widget: Traces (recorded executions, call tree with waterfall, span detail, source)
// and Status (what is actually running). Every number and row comes from the server's recorded data; nothing here is
// sample data. All DOM is built with textContent / attributes: server data can never become markup.
import { createDebugger, spansOfMethod } from './debugger.js';
import { createCaseFile, explainCasePrompt } from './case.js';
const KIND_LABEL = { 'http.server': 'server request', 'http.client': 'outgoing request', function: 'function', 'dom.event': 'browser event', exception: 'exception', logpoint: 'logpoint' };
const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : n >= 10 ? `${Math.round(n)} ms` : `${n.toFixed(n < 1 ? 2 : 1)} ms`);
const clock = (t) => new Date(t).toLocaleTimeString([], { hour12: false });

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A value shape as short text: `object{email, plan}`, `string(12)`. Values are never present in a shape. */
export function shapeText(d) {
  if (!d || typeof d !== 'object') return '?';
  if (d.t === 'object') return `object{${(d.keys || []).join(', ')}${d.n > (d.keys || []).length ? ', …' : ''}}`;
  if (d.t === 'array') return `array(${d.n}${d.of ? ` of ${d.of}` : ''})`;
  if (d.t === 'string' || d.t === 'bytes') return `${d.t}(${d.n})`;
  return d.t;
}
const valueText = (d) => (d && 'v' in d ? ` = ${JSON.stringify(d.v)}` : d?.redacted ? ' = [redacted]' : '');

/** Depth-first flat rows from the server's tree. */
export function flatten(trace) {
  const rows = [];
  const walk = (n, depth) => { rows.push({ n, depth }); for (const c of n.children || []) walk(c, depth + 1); };
  for (const r of trace.roots || []) walk(r, 0);
  return rows;
}

/**
 * @param {object} o
 * @param {ShadowRoot} o.root
 * @param {string} o.server                       the /explain base URL
 * @param {() => object} o.headers                request headers (developer token)
 * @param {() => object|null} o.config            the last /config answer
 * @param {{record: Function, cancel: Function, active: boolean}} o.tracer  the browser recorder
 * @param {Element} o.host                        the widget element (clicks inside it are not "the app")
 */
export function createWorkspace({ root, server, headers, config, reloadConfig = async () => {}, tracer, host }) {
  const $ = (id) => root.getElementById(id);
  let traces = [];
  let current = null; // the open trace {…, roots, spansFlat}
  let rows = [];
  let selected = null; // span id
  const ctrls = new Map(); // one in-flight request per purpose: a newer one replaces (cancels) an older one of the SAME kind only
  let recording = false;
  let destroyed = false;

  const note = (text, kind = 'info') => { const n = $('trace-note'); n.textContent = text || ''; n.dataset.kind = kind; n.hidden = !text; };

  async function api(path, opts = {}, key = 'default') {
    ctrls.get(key)?.abort();
    const c = new AbortController();
    ctrls.set(key, c);
    try {
      const res = await fetch(`${server}/${path}`, { ...opts, headers: { ...headers(), ...(opts.headers || {}) }, signal: c.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
      return data;
    } finally { if (ctrls.get(key) === c) ctrls.delete(key); }
  }
  const abortAll = () => { for (const c of ctrls.values()) c.abort(); ctrls.clear(); };
  const unlocked = () => !!config()?.unlocked;


  // ---------- investigate: likely cause -> proposed fix -> verify ----------
  const ROLE = { origin: 'starts the failure', propagated: 'passed the failure on', slow: 'slow' };
  async function renderInvest() {
    const box = $('invest');
    if (!box) return;
    $('invest-consent').replaceChildren();
    if (!current || !unlocked()) { box.hidden = true; box.replaceChildren(); return; }
    const id = current.traceId;
    let a;
    try { a = await api(`investigate/suspects?id=${id}`, {}, 'invest'); } catch (e) { if (e.name !== 'AbortError') { box.hidden = true; } return; }
    if (destroyed || current?.traceId !== id) return;
    box.hidden = false;
    box.replaceChildren();
    const head = h('div', 'inv-head');
    head.append(h('strong', null, 'Likely cause'), h('span', 'badge badge--inferred', 'INFERRED'));
    box.append(head, h('p', 'inv-sum', a.summary));
    if (a.suspects.length) {
      const ul = h('ol', 'inv-list');
      for (const s of a.suspects.slice(0, 4)) {
        const li = h('li');
        const b = h('button', 'linkish', `${s.name}${s.file ? `  ${s.file}${s.line ? `:${s.line}` : ''}` : ''}`);
        b.type = 'button'; b.title = s.reasons.join(' ');
        b.onclick = () => selectSpan(s.spanId, { focus: true });
        li.append(b, h('span', 'muted', ` — ${ROLE[s.role] || s.role}${s.stale ? ' · code changed since' : ''}`));
        ul.append(li);
      }
      box.append(ul);
    }
    const bar = h('div', 'inv-actions');
    if (a.suspects.some((s) => s.file) && a.basis === 'failure') {
      if (config()?.ai) {
        const fix = h('button', 'tv-primary', 'Propose a fix (AI)'); fix.type = 'button';
        fix.onclick = () => proposeFix(fix);
        bar.append(fix);
      } else bar.append(h('span', 'muted', 'No AI provider is set up, so no fix is proposed. The ranking above needs none.'));
    }
    const rep = h('button', null, 'Copy report'); rep.type = 'button';
    rep.onclick = async () => {
      try { const r = await api(`investigate/report?id=${id}`, {}, 'report'); await navigator.clipboard.writeText(r.markdown); note('Report copied (secrets removed).'); } catch (e) { note(`Could not copy the report: ${e.message}`, 'error'); }
    };
    bar.append(rep);
    box.append(bar, h('div', 'inv-fix'));
  }

  async function proposeFix(btn) {
    const slot = $('invest').querySelector('.inv-fix');
    const payload = { traceId: current.traceId };
    btn.disabled = true;
    slot.replaceChildren(h('p', 'muted', 'Asking the AI for a fix…'));
    try {
      const c = config()?.readiness?.consent;
      if (c?.enforced && !c.status?.granted) {
        slot.replaceChildren();
        const approval = await host.approveSend('fix/propose', payload, undefined, $('invest-consent'));
        if (!approval) { slot.replaceChildren(h('p', 'muted', 'Not sent. Nothing left your machine.')); return; }
        if (approval.ticket) payload.consentTicket = approval.ticket;
        slot.replaceChildren(h('p', 'muted', 'Asking the AI for a fix…'));
      }
      const r = await api('fix/propose', { method: 'POST', body: JSON.stringify(payload) }, 'propose');
      if (!r.fix) { slot.replaceChildren(h('p', 'muted', r.note || 'The AI did not propose a change.'), r.rationale ? h('p', null, r.rationale) : h('span')); return; }
      renderFix(slot, r.fix);
    } catch (e) {
      if (e.name === 'AbortError') return;
      slot.replaceChildren(h('p', 'warn', e.status === 428 ? 'Nothing was sent: consent is needed. Try again and approve what will be sent.' : `No fix: ${e.message}`));
    } finally { btn.disabled = false; }
  }

  async function renderFix(slot, fix) {
    let tests = null;
    try { tests = (await api('tests/detect', {}, 'tests')).command; } catch { /* shown as "no tests" */ }
    slot.replaceChildren();
    const card = h('section', 'inv-card');
    card.append(h('div', 'inv-head'), h('p', 'inv-sum', fix.rationale || ''));
    card.firstChild.append(h('strong', null, 'Proposed fix'), h('span', 'badge badge--unknown', fix.source === 'ai' ? 'AI-PROPOSED · UNVERIFIED' : 'UNVERIFIED'));
    const pre = h('pre', 'src inv-diff');
    for (const line of fix.diff.split('\n')) pre.append(h('div', line.startsWith('+ ') ? 'src-line inv-add' : line.startsWith('- ') ? 'src-line inv-del' : 'src-line', line || ' '));
    const out = h('div', 'inv-out');
    const bar = h('div', 'inv-actions');
    const go = h('button', 'tv-primary', tests ? 'Apply and run tests' : 'Apply (no tests to run)'); go.type = 'button';
    const no = h('button', null, 'Discard'); no.type = 'button';
    const undo = h('button', null, 'Roll back'); undo.type = 'button'; undo.hidden = true;
    bar.append(go, no, undo);
    card.append(pre, h('p', 'muted', tests ? `Your tests (${tests.command}) run first, then the fix is applied, then they run again. If the fix makes passing tests fail, it is rolled back automatically. Nothing changes until you press the button.` : 'This project has no test script, so the fix cannot be verified. Applying it changes your files; you can roll it back.'), bar, out);
    slot.append(card);
    no.onclick = () => slot.replaceChildren();
    undo.onclick = async () => {
      try { await api('fix/rollback', { method: 'POST', body: JSON.stringify({ id: fix.id }) }, 'rollback'); out.replaceChildren(h('p', null, 'Rolled back. Your files are as they were.')); undo.hidden = true; } catch (e) { out.replaceChildren(h('p', 'warn', e.message)); }
    };
    go.onclick = async () => {
      go.disabled = no.disabled = true;
      const stop = h('button', null, 'Cancel'); stop.type = 'button';
      out.replaceChildren(h('p', 'muted', tests ? 'Running your tests, applying the fix, running them again. This can take a while.' : 'Applying…'), stop);
      stop.onclick = () => abortAll();
      try {
        if (!tests) {
          await api('fix/apply', { method: 'POST', body: JSON.stringify({ id: fix.id, confirm: true }) }, 'apply');
          out.replaceChildren(h('p', null, 'Applied. NOT verified: no tests were run.'));
          undo.hidden = false;
        } else {
          const v = await api('fix/verify', { method: 'POST', body: JSON.stringify({ id: fix.id, confirm: true }) }, 'verify');
          out.replaceChildren(h('p', v.verdict === 'fixed' ? 'inv-ok' : 'warn', v.message));
          const d = h('details'); d.append(h('summary', null, 'Test output'));
          d.append(h('pre', 'src', `before: ${v.before?.ok ? 'pass' : 'FAIL'}\n${v.before?.output || ''}\n\nafter: ${v.after ? (v.after.ok ? 'pass' : 'FAIL') : 'not run'}\n${v.after?.output || ''}`));
          out.append(d);
          undo.hidden = !v.applied;
        }
      } catch (e) {
        out.replaceChildren(h('p', 'warn', e.name === 'AbortError' ? 'Cancelled. If the fix had been applied it was rolled back.' : `Could not verify: ${e.message}`));
      } finally { go.disabled = no.disabled = false; go.hidden = true; }
    };
  }

  // ---------- debugger view: methods, critical path, anomalies, comparison ----------
  const dbg = createDebugger({
    // The question goes through the Explain view's normal send path (and its consent gate); show that view so the answer is seen.
    ask: (q) => { $('tab-explain')?.click(); host.send(q); },
    onSelect: (sel) => {
      if (!sel) { highlight(new Set()); return; }
      if (sel.spanId) { selectSpan(sel.spanId, { focus: true }); return; }
      const spans = spansOfMethod(sel.method, rows.map((r) => r.n));
      highlight(new Set(spans.map((s) => s.spanId)));
      if (spans.length) selectSpan(spans.find((s) => s.file)?.spanId || spans[0].spanId);
    },
    onCompare: () => compareWithPrevious(),
    onFlowCompare: (on) => loadDataflow(on),
  });
  // ---------- case file: the verdict first, with its evidence (feature-detected: an older server just has none) ----------
  const caseFile = createCaseFile({
    onOpen: (id) => selectSpan(id, { focus: true }),
    onExplain: (c, md) => { $('tab-explain')?.click(); host.send(explainCasePrompt(c, md)); },
    onCopy: async (md) => {
      try { await navigator.clipboard.writeText(md); note('Case file copied (secrets removed).'); } catch (e) { note(`Could not copy the case file: ${e.message}`, 'error'); }
    },
  });
  async function loadCase() {
    const id = current?.traceId;
    caseFile.hide();
    if (!id || !unlocked()) return;
    const base = baseOf();
    try {
      const r = await api(`investigate/case?id=${encodeURIComponent(id)}${base ? `&base=${encodeURIComponent(base.traceId)}` : ''}`, {}, 'case');
      if (destroyed || current?.traceId !== id || !r?.case) return;
      caseFile.show(r.case, r.markdown || '');
    } catch { /* older server, no data, or a newer trace was opened: no case file, no banner */ }
  }

  let analysis = null;
  let canCompare = false;
  const baseOf = () => traces.filter((t) => t.name === current.name && t.t0 < current.t0 && t.traceId !== current.traceId).sort((a, b) => b.t0 - a.t0)[0];

  function highlight(ids) {
    for (const li of $('trace-tree').children) li.toggleAttribute('data-hl', ids.has(li.dataset.id));
  }

  /** Mark the critical path and anomalies on the tree rows. */
  function markRows() {
    const crit = new Set(analysis?.criticalPath || []);
    const anomalies = new Map();
    for (const a of analysis?.anomalies || []) if (a.spanId && !anomalies.has(a.spanId)) anomalies.set(a.spanId, a);
    for (const li of $('trace-tree').children) {
      li.toggleAttribute('data-crit', crit.has(li.dataset.id));
      li.querySelector('.dbg-badge')?.remove();
      const a = anomalies.get(li.dataset.id);
      if (!a) continue;
      const b = h('span', `dbg-badge dbg-badge--${a.kind}`, a.kind);
      b.title = a.reason;
      li.querySelector('.sp-kind')?.append(b);
    }
  }

  async function renderAnalysis() {
    const id = current.traceId;
    analysis = null;
    dbg.clear();
    if (!unlocked()) return;
    let r;
    try { r = await api(`investigate/analyze?id=${encodeURIComponent(id)}`, {}, 'analyze'); } catch { return; } // not available (older server) or no data: the panel stays hidden
    if (destroyed || current?.traceId !== id || !r?.analysis) return;
    analysis = r.analysis;
    canCompare = !!baseOf();
    dbg.setData(analysis, rows.map((x) => x.n), current, { compare: canCompare });
    markRows();
    loadDataflow(false);
  }

  /** The data journey. Feature-detected: any error (older server, no data) leaves it hidden with no banner. */
  async function loadDataflow(compare) {
    const id = current?.traceId;
    const base = compare ? baseOf() : null;
    if (compare && !base) return;
    try {
      const r = await api(`investigate/dataflow?id=${encodeURIComponent(id)}${base ? `&base=${encodeURIComponent(base.traceId)}` : ''}`, {}, 'dataflow');
      if (destroyed || current?.traceId !== id) return;
      if (r?.dataflow) dbg.setFlow(r.dataflow); else if (!compare) dbg.setFlow(null);
    } catch { if (!compare && current?.traceId === id) dbg.setFlow(null); }
  }

  async function compareWithPrevious() {
    const base = baseOf();
    if (!base) { dbg.setMessage('There is no earlier recording of this entry point to compare with.'); return; }
    const id = current.traceId;
    try {
      const r = await api(`investigate/analyze?id=${encodeURIComponent(id)}&base=${encodeURIComponent(base.traceId)}`, {}, 'compare');
      if (current?.traceId !== id) return;
      if (r.diff) dbg.setDiff(r.diff, r.via); else dbg.setMessage('The server could not compare these two recordings.');
    } catch (e) { if (e.name !== 'AbortError') dbg.setMessage(`Could not compare: ${e.message}`); }
  }

  // ---------- list ----------
  function renderList() {
    const ul = $('trace-list');
    ul.replaceChildren();
    const q = $('trace-filter').value.trim().toLowerCase();
    const shown = q ? traces.filter((t) => `${t.name} ${(t.requests || []).join(' ')} ${t.sources.join(' ')} ${t.kinds.join(' ')}`.toLowerCase().includes(q)) : traces;
    $('trace-empty').hidden = traces.length > 0;
    $('trace-nomatch').hidden = !(traces.length && !shown.length);
    for (const t of shown) {
      const li = h('li', 'tr');
      li.setAttribute('role', 'option');
      li.tabIndex = -1;
      li.dataset.id = t.traceId;
      li.setAttribute('aria-selected', String(current?.traceId === t.traceId));
      const top = h('div', 'tr-top');
      top.append(h('span', 'tr-name', t.name), h('span', 'tr-dur', ms(t.durMs)));
      const meta = h('div', 'tr-meta');
      meta.append(h('span', null, clock(t.t0)), h('span', null, `${t.spans} span${t.spans === 1 ? '' : 's'}`), h('span', null, t.sources.join(' + ')));
      if (t.errors) meta.append(h('span', 'tr-err', `${t.errors} error${t.errors === 1 ? '' : 's'}`));
      li.append(top, meta);
      li.onclick = () => openTrace(t.traceId);
      ul.append(li);
    }
    const first = ul.querySelector('[aria-selected="true"]') || ul.firstElementChild;
    if (first) first.tabIndex = 0;
  }

  async function refresh({ keep = true } = {}) {
    if (!unlocked()) { note('Locked. Enter the developer token in Settings to see recorded traces.', 'warn'); return; }
    try {
      const data = await api('trace/list?limit=100', {}, 'list');
      if (destroyed) return;
      traces = data.traces;
      renderList();
      note(traces.length ? '' : '');
      if (keep && current) { const still = traces.find((t) => t.traceId === current.traceId); if (!still) clearDetail(); }
    } catch (e) {
      if (e.name === 'AbortError') return;
      note(`Could not load traces: ${e.message}`, 'error');
    }
  }

  // ---------- tree ----------
  function clearDetail() {
    current = null; rows = []; selected = null;
    $('trace-tree').replaceChildren();
    $('trace-head').hidden = true;
    $('span-detail').replaceChildren(h('p', 'empty', 'Select a trace, then a step, to inspect it.'));
    $('span-source').replaceChildren();
    $('trace-coverage').hidden = true;
    if ($('invest')) { $('invest').hidden = true; $('invest').replaceChildren(); }
    caseFile.hide();
    analysis = null;
    dbg.clear();
  }

  async function openTrace(id, { select } = {}) {
    try {
      const { trace } = await api(`trace/get?id=${encodeURIComponent(id)}`, {}, 'trace');
      if (destroyed) return;
      current = trace;
      rows = flatten(trace);
      renderList();
      renderHead();
      renderTree();
      renderInvest();
      loadCase();
      renderAnalysis();
      selectSpan(select && rows.some((r) => r.n.spanId === select) ? select : rows[0]?.n.spanId);
      renderCoverage();
    } catch (e) {
      if (e.name === 'AbortError') return;
      note(e.status === 404 ? 'That trace is gone (the store is bounded and keeps the newest).' : `Could not open the trace: ${e.message}`, 'error');
      if (e.status === 404) refresh({ keep: false });
    }
  }

  function renderHead() {
    const t = current;
    const head = $('trace-head');
    head.hidden = false;
    head.replaceChildren(h('strong', null, t.name), h('span', null, `${ms(t.durMs)} · ${t.spans} spans · ${t.sources.join(' + ')}`));
    if (t.errors) head.append(h('span', 'tr-err', `${t.errors} with errors`));
    if (t.truncated) head.append(h('span', 'tr-err', `${t.truncated} spans dropped (trace is full)`));
    if (t.staleSpans) head.append(h('span', 'tr-stale', `${t.staleSpans} step${t.staleSpans === 1 ? '' : 's'} recorded against code that has since changed`));
  }

  function renderTree() {
    const ul = $('trace-tree');
    ul.replaceChildren();
    const total = Math.max(current.durMs, 0.001);
    for (const { n, depth } of rows) {
      const li = h('li', 'sp');
      li.setAttribute('role', 'treeitem');
      li.setAttribute('aria-level', String(depth + 1));
      li.setAttribute('aria-selected', 'false');
      li.tabIndex = -1;
      li.dataset.id = n.spanId;
      li.dataset.outcome = n.outcome;
      li.style.setProperty('--depth', String(depth));
      const name = h('span', 'sp-name', n.name);
      name.title = n.name;
      const kind = h('span', `sp-kind sp-kind--${n.kind.replace('.', '-')}`, KIND_LABEL[n.kind] || n.kind);
      const flag = (n.orphan || n.parentKnown === false) ? h('span', 'sp-flag', '◦') : null;
      if (n.stale) li.dataset.stale = 'true';
      if (flag) flag.title = n.orphan ? 'Its parent was not recorded (for example it ran in a part of the app that is not instrumented)' : 'Attached to this click by timing, not by a call stack link';
      const dur = h('span', 'sp-dur', ms(n.durMs));
      const bar = h('span', 'sp-bar');
      bar.setAttribute('aria-hidden', 'true');
      const i = h('i');
      i.style.left = `${Math.min(99, Math.max(0, ((n.t0 - current.t0) / total) * 100))}%`;
      i.style.width = `${Math.max(0.6, Math.min(100, (n.durMs / total) * 100))}%`;
      bar.append(i);
      li.append(...[name, kind, flag, dur, bar].filter(Boolean));
      li.onclick = () => selectSpan(n.spanId, { focus: true });
      ul.append(li);
    }
  }

  function selectSpan(id, { focus = false } = {}) {
    const row = rows.find((r) => r.n.spanId === id);
    if (!row) return;
    selected = id;
    for (const li of $('trace-tree').children) { const on = li.dataset.id === id; li.setAttribute('aria-selected', String(on)); li.tabIndex = on ? 0 : -1; if (on && focus) li.focus(); }
    renderDetail(row);
  }

  function onTreeKey(e) {
    const idx = rows.findIndex((r) => r.n.spanId === selected);
    let next = idx;
    if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, idx + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, idx - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = rows.length - 1;
    else if (e.key === 'ArrowLeft') { const p = rows[idx]?.n.parentId; const pi = rows.findIndex((r) => r.n.spanId === p); if (pi >= 0) next = pi; }
    else if (e.key === 'ArrowRight') { const c = rows[idx + 1]; if (c && c.depth > rows[idx].depth) next = idx + 1; }
    else return;
    e.preventDefault();
    if (next !== idx && rows[next]) selectSpan(rows[next].n.spanId, { focus: true });
  }

  // ---------- detail ----------
  function renderDetail({ n }) {
    const box = $('span-detail');
    box.replaceChildren();
    const title = h('div', 'sd-title');
    title.append(h('strong', null, n.name), h('span', `badge badge--observed`, 'OBSERVED'));
    box.append(title);
    const dl = h('dl', 'sd-grid');
    const add = (k, v, cls) => { if (v === undefined || v === null || v === '') return; dl.append(h('dt', null, k), h('dd', cls, String(v))); };
    add('Kind', KIND_LABEL[n.kind] || n.kind);
    add('Where it ran', n.source === 'browser' ? 'in the browser' : `in the server process${n.pid ? ` (pid ${n.pid})` : ''}`);
    add('Started', `${clock(n.t0)} (+${ms(Math.max(0, n.t0 - current.t0))})`);
    add('Duration', ms(n.durMs));
    add('Outcome', n.outcome === 'error' ? 'failed' : 'completed');
    if (n.attrs?.['http.status'] !== undefined) add('HTTP status', n.attrs['http.status']);
    if (n.attrs?.requestId) add('Request id', n.attrs.requestId);
    box.append(dl);
    if (n.stale) box.append(h('p', 'warn', 'The code in this file changed after this step was recorded. Its line number may no longer point at the same code. Record it again to be sure.'));
    const parent = rows.find((r) => r.n.spanId === n.parentId);
    const kids = rows.filter((r) => r.n.parentId === n.spanId);
    const rel = h('div', 'sd-rel');
    if (parent) { const b = h('button', 'linkish', `↑ ${parent.n.name}`); b.type = 'button'; b.title = 'Parent'; b.onclick = () => selectSpan(parent.n.spanId, { focus: true }); rel.append(b); }
    else if (n.parentId) rel.append(h('span', 'muted', 'Parent was not recorded'));
    if (n.parentKnown === false && !n.orphan) rel.append(h('span', 'muted', 'Linked to the click by timing, not by a call'));
    for (const k of kids.slice(0, 12)) { const b = h('button', 'linkish', `↓ ${k.n.name}`); b.type = 'button'; b.onclick = () => selectSpan(k.n.spanId, { focus: true }); rel.append(b); }
    if (kids.length > 12) rel.append(h('span', 'muted', `… and ${kids.length - 12} more`));
    if (rel.childNodes.length) box.append(h('h4', null, 'Related'), rel);
    if (n.error) {
      const er = h('div', 'sd-error');
      er.append(h('strong', null, `${n.error.name}: `), document.createTextNode(n.error.message || ''));
      if (n.error.file) { const b = h('button', 'linkish', `thrown at ${n.error.file}:${n.error.line}`); b.type = 'button'; b.onclick = () => showSource(n.error.file, n.error.line, n, true); er.append(document.createElement('br'), b); }
      box.append(h('h4', null, 'Exception'), er);
    }
    if (n.args?.length || n.ret) {
      const io = h('div', 'sd-io');
      (n.args || []).forEach((a, i) => io.append(h('div', null, `arg ${i + 1}: ${shapeText(a)}${valueText(a)}`)));
      if (n.ret) io.append(h('div', null, `returned: ${shapeText(n.ret)}${valueText(n.ret)}`));
      box.append(h('h4', null, 'Inputs and output (shape only unless capture level is "values")'), io);
    } else if (n.kind === 'function') {
      box.append(h('p', 'muted', 'Arguments and return values were not captured (capture level "basic").'));
    }
    if (n.attrs && Object.keys(n.attrs).length) {
      const at = h('div', 'sd-io');
      for (const [k, v] of Object.entries(n.attrs)) if (typeof v !== 'object') at.append(h('div', null, `${k}: ${v}`));
      if (at.childNodes.length) box.append(h('h4', null, 'Attributes'), at);
    }
    const src = $('span-source');
    src.replaceChildren();
    if (n.file && n.line) showSource(n.file, n.line, n);
    else src.append(h('p', 'muted', n.kind === 'http.server' || n.kind === 'http.client' ? 'A request has no single source line. Select the function it ran.' : 'This step has no source location.'));
  }

  async function showSource(file, line, span, fromError = false) {
    const box = $('span-source');
    box.replaceChildren(h('p', 'muted', `Loading ${file}:${line}…`));
    try {
      const data = await api(`source?file=${encodeURIComponent(file)}&line=${line}&context=8`, {}, 'source');
      if (destroyed || selected !== span.spanId) return;
      box.replaceChildren();
      const head = h('div', 'src-head');
      head.append(h('strong', null, `${data.file}:${data.line}`));
      // The STATIC side of the evidence: does the index agree that this line is that function?
      const want = span.fn || span.name;
      let badge;
      if (fromError) badge = h('span', 'badge badge--observed', 'OBSERVED throw site');
      else if (data.symbol && data.symbol.name === want) badge = h('span', 'badge badge--verified', 'STATICALLY VERIFIED location');
      else if (data.symbol) badge = h('span', 'badge badge--inferred', `INDEX SAYS ${data.symbol.name}`);
      else badge = h('span', 'badge badge--unknown', 'UNKNOWN to the index');
      badge.title = data.symbol ? `The code index has ${data.symbol.kind} ${data.symbol.name} at lines ${data.symbol.line}-${data.symbol.end}.` : 'The code index has no function covering this line.';
      head.append(badge);
      box.append(head);
      if (data.stale) box.append(h('p', 'warn', 'This file changed since it was indexed. Line numbers in the trace may no longer match. Run: mikiwame index'));
      const pre = h('pre', 'src');
      for (const l of data.lines) {
        const row = h('div', l.n === data.line ? 'src-line src-line--hit' : 'src-line');
        row.append(h('span', 'src-n', String(l.n)), h('span', 'src-t', l.text || ' '));
        pre.append(row);
      }
      box.append(pre);
    } catch (e) {
      if (e.name === 'AbortError') return;
      box.replaceChildren(h('p', 'warn', `Source unavailable: ${e.message}`));
    }
  }

  async function renderCoverage() {
    const box = $('trace-coverage');
    try {
      const { files } = await api('trace/coverage', {}, 'coverage');
      if (destroyed || !current) return;
      const touched = new Set(current.spansFlat.map((s) => s.file).filter(Boolean));
      const gaps = [];
      for (const f of files) {
        if (f.source !== 'node' && f.source !== 'browser') continue;
        if (f.whole) gaps.push(`${f.file}: ${f.whole}`);
        for (const s of f.skipped) if (touched.has(f.file) || s.reason === 'generator') gaps.push(`${f.file}${s.line ? `:${s.line}` : ''}${s.name ? ` ${s.name}` : ''}: not instrumented (${s.reason})`);
      }
      const total = files.reduce((a, f) => a + f.functions.length, 0);
      box.replaceChildren(h('summary', null, `Coverage: ${total} functions instrumented in ${files.filter((f) => f.functions.length).length} files${gaps.length ? `, ${gaps.length} known gap${gaps.length === 1 ? '' : 's'}` : ''}`));
      const ul = h('ul');
      for (const g of gaps.slice(0, 40)) ul.append(h('li', null, g));
      if (!gaps.length) ul.append(h('li', 'muted', 'No known gaps in the files this trace touched. Code that is not instrumented (libraries, other languages) can still have run without appearing here.'));
      else ul.append(h('li', 'muted', 'A step that is not instrumented cannot appear in a trace, so a missing step is not proof it did not run.'));
      box.append(ul);
      box.hidden = false;
    } catch { box.hidden = true; }
  }

  // ---------- recording a click ----------
  async function traceClick() {
    if (recording) { tracer.cancel(); return; }
    if (!unlocked()) { note('Locked. Enter the developer token in Settings first.', 'warn'); return; }
    recording = true;
    const btn = $('trace-record');
    btn.textContent = 'Cancel recording';
    btn.setAttribute('aria-pressed', 'true');
    note('Click something on the page. Esc cancels. The click, its requests and the server work they cause are recorded.', 'info');
    try {
      const r = await tracer.record({ ignore: host });
      if (destroyed) return;
      if (!r) { note('Recording cancelled.', 'info'); return; }
      if (r.error && !r.traceId) { note(r.error, 'error'); return; }
      if (!r.delivered) note(`The browser spans could not be delivered: ${r.error}`, 'error');
      else note('Recorded. Waiting for the server side of the trace…', 'info');
      // The backend flushes on a short timer: wait for its spans, but never pretend they arrived.
      let trace = null;
      for (let i = 0; i < 12 && !destroyed; i++) {
        try { ({ trace } = await api(`trace/get?id=${r.traceId}`, {}, 'record')); } catch (e) { if (e.status !== 404) throw e; }
        if (trace?.sources.includes('node')) break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      await refresh({ keep: false });
      if (trace) await openTrace(r.traceId, { select: trace.roots[0]?.spanId });
      if (!trace) note('Nothing was recorded for that click.', 'warn');
      else if (!trace.sources.includes('node')) note('Only the browser side was recorded. Is the app running with tracing (mikiwame trace -- node server.js)? Requests it made are listed, but the server work is not visible.', 'warn');
      else note('', 'info');
    } catch (e) {
      note(`Recording failed: ${e.message}`, 'error');
    } finally {
      recording = false;
      btn.textContent = 'Trace a click';
      btn.setAttribute('aria-pressed', 'false');
    }
  }

  // ---------- status ----------
  async function renderStatus() {
    const box = $('status-body');
    const cfg = config();
    box.replaceChildren();
    const row = (label, state, text) => {
      const r = h('div', 'st-row');
      r.dataset.state = state;
      r.append(h('span', 'st-dot'), h('span', 'st-label', label), h('span', 'st-text', text));
      box.append(r);
    };
    if (!cfg) { row('Server', 'bad', 'Not reachable. Check that the explain server is running.'); return; }
    const rd = cfg.readiness || {};
    row('Server', 'ok', `reachable at ${server}`);
    row('Access', cfg.unlocked ? 'ok' : 'bad', cfg.unlocked ? `unlocked (${cfg.access})` : cfg.access === 'off' ? 'off on this server' : 'locked: enter the developer token');
    if (!cfg.unlocked) return;
    const co = rd.consent;
    if (co) {
      const p = co.provider;
      if (!co.enforced) row('AI data sharing', 'warn', 'This server decides where requests go (a host-supplied gateway); the tool does not ask you first.');
      else if (p.local) row('AI data sharing', 'ok', `provider on this machine (${p.host}): nothing leaves it`);
      else if (co.status.granted) {
        row('AI data sharing', 'warn', `allowed (${co.status.scope}${co.status.grantedAt ? `, since ${clock(co.status.grantedAt)}` : ''}): your questions and the code and recordings selected for them go to ${p.name} (${p.host}).`);
        const b = h('button', 'linkish', 'Revoke');
        b.type = 'button';
        b.onclick = async () => { try { await api('consent/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: p.id }) }, 'mutate'); await reloadConfig(); await renderStatus(); } catch (e) { note(`Could not revoke: ${e.message}`, 'error'); } };
        box.lastChild.append(b);
      } else row('AI data sharing', 'ok', `not allowed: nothing is sent to ${p.name} (${p.host}) until you approve a question.`);
    }
    const ai = rd.ai || {};
    row('AI provider', ai.status === 'ready' ? 'ok' : ai.status === 'configured' ? 'warn' : 'bad', ai.status === 'ready' ? `${ai.providerName || ai.provider} (${ai.model}) ready` : ai.status === 'configured' ? `${ai.providerName || ai.provider} configured, not tested yet` : `${ai.status || 'unknown'}${ai.message ? `: ${ai.message}` : ''}`);
    row('Code index', rd.index?.ready ? 'ok' : 'bad', rd.index?.ready ? `${rd.index.files ?? '?'} files, ${rd.index.symbols ?? '?'} symbols` : 'none. Run: mikiwame index');
    row('Knowledge graph', rd.knowledge?.ready ? 'ok' : 'warn', rd.knowledge?.ready ? 'ready' : rd.knowledge?.available ? 'not built yet. Run: mikiwame index' : 'needs Node 22.5 or newer (the JSON index is used)');
    const eng = rd.engine;
    row('Fast indexer', eng?.state === 'ready' ? 'ok' : 'warn', eng ? (eng.available ? `native engine ${eng.state}${eng.version ? ` v${eng.version}` : ''} (${eng.source})` : `not used (${eng.reason}). Indexing runs in JavaScript: same results, slower on very large repositories.`) : 'unknown');
    try {
      const { stats } = await api('trace/list?limit=1', {}, 'status');
      row('Recorded traces', stats.recovered ? 'warn' : stats.traces ? 'ok' : 'warn', `${stats.traces} traces, ${stats.spans} spans, ${stats.durable ? 'saved on disk (.explain/traces.db)' : 'in memory only: lost when the server stops'}${stats.evicted ? `, ${stats.evicted} removed by retention` : ''}${stats.recovered ? `. The previous database was ${stats.recovered.reason}; it was kept aside and a new one started` : ''}`);
      const cov = (await api('trace/coverage', {}, 'status2')).files;
      const nodeFiles = cov.filter((f) => f.source === 'node');
      row('Instrumentation', nodeFiles.length ? 'ok' : 'warn', nodeFiles.length ? `${nodeFiles.reduce((a, f) => a + f.functions.length, 0)} server functions in ${nodeFiles.filter((f) => f.functions.length).length} files` : 'no instrumented app has reported in. Start it with: mikiwame trace -- node server.js');
    } catch (e) { if (e.name !== 'AbortError') row('Traces', 'bad', e.message); }
  }

  // ---------- wiring ----------
  $('trace-record').onclick = () => traceClick();
  $('trace-refresh').onclick = () => refresh();
  let armed = null;
  $('trace-clear').onclick = async () => {
    // Deleting recordings is not undoable (they are saved on disk): the first press asks, the second deletes.
    const b = $('trace-clear');
    if (!armed) { b.textContent = `Delete ${traces.length} saved trace${traces.length === 1 ? '' : 's'}? Click again`; armed = setTimeout(() => { armed = null; b.textContent = 'Clear'; }, 4000); return; }
    clearTimeout(armed); armed = null; b.textContent = 'Clear';
    try { await api('trace/clear', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, 'mutate'); clearDetail(); traces = []; renderList(); note('Cleared the recorded traces.', 'info'); } catch (e) { note(`Could not clear: ${e.message}`, 'error'); }
  };
  $('status-refresh').onclick = () => renderStatus();
  $('trace-tree').addEventListener('keydown', onTreeKey);
  $('trace-filter').addEventListener('input', renderList);
  $('trace-filter').addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('trace-filter').value) { e.stopPropagation(); $('trace-filter').value = ''; renderList(); } });
  $('trace-list').addEventListener('keydown', (e) => {
    const items = [...$('trace-list').children];
    const i = items.indexOf(root.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const j = Math.min(items.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1))); items[j]?.focus(); }
    else if (e.key === 'Enter' && items[i]) { e.preventDefault(); openTrace(items[i].dataset.id); }
  });
  $('trace-tree').before(dbg.el);
  $('trace-note').after(caseFile.el);
  clearDetail();

  return {
    refresh, renderStatus, traceClick, openTrace,
    cancel() { abortAll(); tracer.cancel(); },
    get recording() { return recording; },
    /** The trace open in the Traces view, if any: the Explain view can base an answer on it. */
    get openTraceId() { return current?.traceId || null; },
    destroy() { destroyed = true; abortAll(); tracer.cancel(); },
  };
}
