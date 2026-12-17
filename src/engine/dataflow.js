// Data-flow analysis of recorded spans: "where did this value first go wrong?". Follows the shapes of arguments, return
// values and logpoint captures through the call chain and reports the first place a path disappeared, changed type,
// turned null, emptied, shrank or lost keys; with a passing run (`base`) also where a method's shapes differ from it.
// The engine implements `runtime.dataflow`; the JavaScript below is the reference and the fallback, and MUST give the
// same answer (test/unit/dataflow-parity.test.mjs). The exact matching rules are documented in
// engine/crates/runtime/src/dataflow.rs. Only what the shapes say is reported; redacted values are never exposed.
import { EngineError, runWithFallback } from './index.js';

const MAX_SPANS = 200_000;
const MAX_PATHS = 5_000; const MAX_DEPTH = 4; const MAX_ARGS = 16; const MAX_CAPTURES = 32; const MAX_KEYS = 64; const MAX_ENTRIES = 256;
const MAX_UP = 64; const MAX_SIBLINGS = 64; const MAX_HOPS = 200; const MAX_DIVERGENCES = 1000;
const SCORES = { type: 70, 'became-null': 65, disappeared: 60, 'became-empty': 55, keys: 40, length: 20 };

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (m) => [...m.keys()].sort(cmp);
const text = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isShape = (v) => isObj(v) && typeof v.t === 'string';

function strip(v) {
  const { props, ...rest } = v; // eslint-disable-line no-unused-vars
  if (rest.redacted === true) delete rest.v;
  return rest;
}

function walk(path, parent, depth, node, out) {
  if (out.size >= MAX_ENTRIES) return;
  if (node !== undefined && !isShape(node)) node = undefined;
  const shape = node ? strip(node) : { t: 'present' };
  const n = typeof shape.n === 'number' ? shape.n : null;
  let keys = []; let complete = false; const children = [];
  if (node && shape.t === 'object') {
    const arr = Array.isArray(node.keys) ? node.keys : null;
    keys = [...new Set((arr || []).filter((k) => typeof k === 'string'))].sort(cmp);
    complete = n !== null ? (arr ? arr.length : 0) >= n : arr !== null;
    const props = isObj(node.props) ? node.props : null;
    const all = [...new Set([...keys, ...(props ? Object.keys(props) : [])])].sort(cmp);
    for (const k of all.slice(0, MAX_KEYS)) children.push([k, props && Object.hasOwn(props, k) ? props[k] : undefined]);
  }
  out.set(path, { shape, t: shape.t, n, parent, depth, keys, complete });
  if (depth < MAX_DEPTH) for (const [k, child] of children) walk(`${path}.${k}`, path, depth + 1, child, out);
}

function flatten(root, shape) {
  if (!isShape(shape)) return null;
  const out = new Map();
  walk(root, null, 0, shape, out);
  return out;
}

function parse(v) {
  if (!isObj(v)) return null;
  const id = text(v.spanId);
  const method = text(v.fn) || text(v.name);
  if (!id || !method) return null;
  if (v.durMs !== undefined && v.durMs !== null && !(typeof v.durMs === 'number' && Number.isFinite(v.durMs) && v.durMs >= 0)) return null;
  let t0 = 0;
  if (v.t0 !== undefined && v.t0 !== null) { if (typeof v.t0 !== 'number' || !Number.isFinite(v.t0)) return null; t0 = v.t0; }
  const file = text(v.file);
  const args = [];
  if (Array.isArray(v.args)) v.args.slice(0, MAX_ARGS).forEach((s, i) => { const f = flatten(`arg${i}`, s); if (f) args.push([i, f]); });
  const ret = v.ret === undefined ? null : flatten('ret', v.ret);
  const caps = [];
  const c = isObj(v.attrs) ? v.attrs.captures : undefined;
  if (isObj(c)) for (const name of Object.keys(c).sort(cmp).slice(0, MAX_CAPTURES)) { const f = flatten(`capture.${name}`, c[name]); if (f) caps.push([name, f]); }
  return { trace: text(v.traceId) || '', id, key: file ? `${file}#${method}` : method, t0, error: v.outcome === 'error', parent: null, args, ret, caps, parentId: text(v.parentId) };
}

function build(values) {
  const spans = []; const seen = new Set(); let skipped = 0;
  for (const v of values) {
    if (spans.length >= MAX_SPANS) { skipped++; continue; }
    const s = parse(v);
    if (s && !seen.has(`${s.trace}\u0000${s.id}`)) { seen.add(`${s.trace}\u0000${s.id}`); spans.push(s); } else skipped++;
  }
  const n = spans.length;
  const index = new Map(spans.map((s, i) => [`${s.trace}\u0000${s.id}`, i]));
  const parent = spans.map((s, i) => { const p = s.parentId ? index.get(`${s.trace}\u0000${s.parentId}`) : undefined; return p === undefined || p === i ? null : p; });
  const state = new Array(n).fill(0);
  for (let start = 0; start < n; start++) {
    const path = []; let cur = start;
    for (;;) {
      if (state[cur] === 2) break;
      if (state[cur] === 1) { const at = Math.max(0, path.indexOf(cur)); for (const m of path.slice(at)) parent[m] = null; break; }
      state[cur] = 1; path.push(cur);
      if (parent[cur] === null) break;
      cur = parent[cur];
    }
    for (const p of path) state[p] = 2;
  }
  const children = Array.from({ length: n }, () => []); const roots = [];
  parent.forEach((p, i) => { spans[i].parent = p; if (p === null) roots.push(i); else children[p].push(i); });
  for (const c of children) c.sort((a, b) => spans[a].t0 - spans[b].t0 || cmp(spans[a].id, spans[b].id));
  roots.sort((a, b) => spans[a].t0 - spans[b].t0 || cmp(spans[a].trace, spans[b].trace) || cmp(spans[a].id, spans[b].id));
  const events = []; const order = []; const orderPos = new Array(n).fill(0);
  for (const r of roots) {
    const stack = [[r, 0]];
    orderPos[r] = order.length; order.push(r); events.push([r, true]);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [s, next] = top;
      if (next < children[s].length) {
        top[1]++;
        const c = children[s][next];
        orderPos[c] = order.length; order.push(c); events.push([c, true]);
        stack.push([c, 0]);
      } else { events.push([s, false]); stack.pop(); }
    }
  }
  return { spans, children, events, orderPos, order, skipped };
}

const scalarDiffers = (p, c) => p.shape.v !== undefined && c.shape.v !== undefined && JSON.stringify(p.shape.v) !== JSON.stringify(c.shape.v);

function compare(p, c) {
  if (p.t === 'present' || c.t === 'present') return null;
  if (p.t !== c.t) return c.t === 'null' ? 'became-null' : 'type';
  switch (c.t) {
    case 'string': case 'array': case 'bytes':
      if (p.n !== null && c.n !== null) {
        if (c.n === 0 && p.n > 0) return 'became-empty';
        if (p.n !== c.n) return 'length';
      }
      return c.t === 'string' && scalarDiffers(p, c) ? 'value' : null;
    case 'object':
      if (p.n !== null && c.n !== null && c.n === 0 && p.n > 0) return 'became-empty';
      return p.complete && c.complete && JSON.stringify(p.keys) !== JSON.stringify(c.keys) ? 'keys' : null;
    case 'number': case 'boolean': case 'bigint':
      return scalarDiffers(p, c) ? 'value' : null;
    default: return null;
  }
}

const lostKeys = (p, c) => p.keys.filter((k) => !c.keys.includes(k));
function qualifies(change, wh, p, c, base) {
  switch (change) {
    case 'disappeared': case 'type': case 'became-null': case 'became-empty': return true;
    case 'length': return !base && p.t === 'array' && !!c && c.n !== null && p.n !== null && c.n < p.n && c.n > 0;
    case 'keys': return !!c && lostKeys(p, c).length > 0 && c.depth === MAX_DEPTH && (base || wh === 'arg' || wh === 'capture');
    default: return false;
  }
}

const label = (e) => (!e ? 'missing' : typeof e.shape.class === 'string' ? e.shape.class : e.n !== null ? `${e.t}(${e.n})` : e.t);
function phrase(change, p, c) {
  switch (change) {
    case 'disappeared': return 'disappeared';
    case 'type': return 'changed type';
    case 'became-null': return 'became null';
    case 'became-empty': return 'became empty';
    case 'length': return 'got shorter';
    default: return `lost ${c ? lostKeys(p, c).length : 0} key(s)`;
  }
}
const containerOk = (flat, pe) => pe.parent !== null && flat.has(pe.parent) && flat.get(pe.parent).t === 'object' && flat.get(pe.parent).complete;

/** Reference implementation of `runtime.dataflow`. Synchronous and pure. */
export function analyzeDataflowJs(input, base) {
  const m = build(Array.isArray(input) ? input.slice(0, MAX_SPANS) : []);
  const bm = Array.isArray(base) ? build(base.slice(0, MAX_SPANS)) : null;
  const baseMap = new Map();
  if (bm) {
    const put = (s, root, f) => { const k = `${s.key}\u0000${root}`; if (!baseMap.has(k)) baseMap.set(k, f); };
    for (const si of bm.order) {
      const s = bm.spans[si];
      for (const [i, f] of s.args) put(s, `arg${i}`, f);
      if (s.ret) put(s, 'ret', s.ret);
      for (const [name, f] of s.caps) put(s, `capture.${name}`, f);
    }
  }
  const journeys = new Map(); const divs = []; const baseSeen = new Set();
  const admit = (path) => { if (journeys.has(path)) return true; if (journeys.size >= MAX_PATHS) return false; journeys.set(path, []); return true; };
  const score = (si, change, isBase) => {
    let s = SCORES[change] || 0;
    if (isBase) s = Math.floor(s / 2);
    if (m.spans[si].error) s += 40;
    const next = m.order[m.orderPos[si] + 1];
    if (next !== undefined && m.spans[next].error) s += 25;
    return s;
  };
  const pushDiv = (si, path, kind, change, p, c, reason, isBase) => divs.push({ t0: m.spans[si].t0, span: si, path, kind, before: p.shape, after: c ? c.shape : null, reason, score: score(si, change, isBase) });

  function record(si, wh, idx, path, cur, prev, appeared) {
    let change = null;
    if (prev && cur) change = compare(prev.e, cur);
    else if (prev) change = 'disappeared';
    else if (cur && appeared) change = 'appeared';
    if (!admit(path)) return;
    const s = m.spans[si];
    const hop = { spanId: s.id, key: s.key, where: wh };
    if (idx !== null) hop.index = idx;
    hop.shape = cur ? cur.shape : null;
    hop.change = change;
    const hops = journeys.get(path);
    if (hops.length < MAX_HOPS) hops.push(hop);
    if (change && prev && qualifies(change, wh, prev.e, cur, false)) {
      const reason = `${path} ${phrase(change, prev.e, cur)} between ${m.spans[prev.span].key} and ${s.key}: ${label(prev.e)} -> ${label(cur)}`;
      pushDiv(si, path, change, change, prev.e, cur, reason, false);
    }
  }
  function root(si, wh, idx, flat, prev) {
    const paths = new Set(flat.keys());
    if (prev) for (const [p, pe] of prev.flat) if (!flat.has(p) && containerOk(flat, pe)) paths.add(p);
    for (const p of [...paths].sort(cmp)) {
      const pe = prev ? prev.flat.get(p) : undefined;
      record(si, wh, idx, p, flat.get(p), pe ? { e: pe, span: prev.span } : null, !!prev);
    }
  }
  function ret(si, flat) {
    const kids = m.children[si];
    for (const p of sortedKeys(flat)) {
      let prev = null;
      for (let j = kids.length - 1; j >= Math.max(0, kids.length - MAX_SIBLINGS); j--) {
        const e = m.spans[kids[j]].ret?.get(p);
        if (e) { prev = { e, span: kids[j] }; break; }
      }
      record(si, 'ret', null, p, flat.get(p), prev, false);
    }
  }
  function versusBase(si, rootName, flat) {
    const key = m.spans[si].key;
    const bf = baseMap.get(`${key}\u0000${rootName}`);
    if (!bf) return;
    const paths = new Set(flat.keys());
    for (const [p, pe] of bf) if (!flat.has(p) && containerOk(flat, pe)) paths.add(p);
    for (const p of [...paths].sort(cmp)) {
      const be = bf.get(p);
      if (!be) continue;
      const cur = flat.get(p);
      const change = cur ? compare(be, cur) : 'disappeared';
      if (!change || !qualifies(change, 'base', be, cur, true)) continue;
      if (baseSeen.has(`${key}\u0000${p}`)) continue;
      baseSeen.add(`${key}\u0000${p}`);
      if (!admit(p)) continue;
      pushDiv(si, p, 'vs-base', change, be, cur, `${p} differs from the base run in ${key} (${phrase(change, be, cur)}): ${label(be)} -> ${label(cur)}`, true);
    }
  }

  const lastCap = new Map();
  for (const [si, enter] of m.events) {
    const s = m.spans[si];
    if (enter) {
      if (s.parent === null) lastCap.clear();
      for (const [idx, flat] of s.args) {
        let prev = null; let cur = s.parent;
        for (let i = 0; i < MAX_UP && cur !== null; i++) {
          const found = m.spans[cur].key === s.key ? m.spans[cur].args.find(([j]) => j === idx) : undefined;
          if (found) { prev = { span: cur, flat: found[1] }; break; }
          cur = m.spans[cur].parent;
        }
        root(si, 'arg', idx, flat, prev);
        versusBase(si, `arg${idx}`, flat);
      }
      for (const [name, flat] of s.caps) {
        const ps = lastCap.get(name);
        const pf = ps === undefined ? null : m.spans[ps].caps.find(([n]) => n === name)?.[1];
        root(si, 'capture', null, flat, pf ? { span: ps, flat: pf } : null);
        versusBase(si, `capture.${name}`, flat);
        lastCap.set(name, si);
      }
    } else if (s.ret) {
      ret(si, s.ret);
      versusBase(si, 'ret', s.ret);
    }
  }

  divs.sort((a, b) => a.t0 - b.t0 || b.score - a.score || cmp(a.path, b.path) || cmp(m.spans[a.span].id, m.spans[b.span].id) || cmp(a.kind, b.kind));
  divs.length = Math.min(divs.length, MAX_DIVERGENCES);
  const divergences = divs.map((d) => ({ path: d.path, spanId: m.spans[d.span].id, key: m.spans[d.span].key, kind: d.kind, before: d.before, after: d.after, reason: d.reason, score: d.score }));
  return {
    journeys: [...journeys].sort((a, b) => cmp(a[0], b[0])).filter(([, h]) => h.length >= 2).map(([path, hops]) => ({ path, hops })),
    divergences,
    first: divergences[0] || null,
    stats: { spans: m.spans.length, paths: journeys.size, skipped: m.skipped + (bm ? bm.skipped : 0) },
  };
}

/**
 * Where a value first went wrong, from recorded spans (and optionally a passing run's spans as `base`).
 * @returns {Promise<{dataflow: object, via: 'js'|'rust', fallbackReason?: string}>}
 */
export async function analyzeDataflow(spans, { base, ...opts } = {}) {
  const list = (Array.isArray(spans) ? spans : []).slice(0, MAX_SPANS);
  const baseList = Array.isArray(base) ? base.slice(0, MAX_SPANS) : undefined;
  const args = { method: 'runtime.dataflow', params: { spans: list, ...(baseList ? { base: baseList } : {}) }, fallback: () => analyzeDataflowJs(list, baseList), ...opts };
  let r;
  try {
    r = await runWithFallback(args);
    if (r.via === 'rust' && !(Array.isArray(r.value?.journeys) && Array.isArray(r.value.divergences) && r.value.stats)) r = { value: await args.fallback(), via: 'js', fallbackReason: 'the engine returned an unexpected result' };
  } catch (e) {
    // An older engine answers "unknown method" as an engine-reported error: that is "not supported yet", so the JavaScript result is used.
    if (!(e instanceof EngineError && e.kind === 'remote' && /unknown method|unsupported|not implemented/i.test(`${e.code} ${e.message}`))) throw e;
    r = { value: await args.fallback(), via: 'js', fallbackReason: e.message };
  }
  return { dataflow: r.value, via: r.via, ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}) };
}
