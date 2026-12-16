// The Rust engine and the JavaScript fallback must give the same answer: what a developer sees may not depend on
// whether the engine binary is installed. Skipped when the binary is missing or older than runtime.analyze.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSpans, analyzeSpansJs, diffSpans, diffSpansJs } from '../../src/engine/runtime.js';
import { getEngineClient } from '../../src/engine/index.js';

const T = 1_700_000_000_000;
let n = 0;
const span = (o) => ({ type: 'span', traceId: 'a'.repeat(32), spanId: String(++n).padStart(16, '0'), parentId: null, kind: 'function', source: 'node', name: 'f', t0: T, durMs: 1, outcome: 'ok', ...o });

function trace(id, scale = 1) {
  const t = id.repeat(32).slice(0, 32);
  const root = span({ traceId: t, kind: 'http.server', name: 'GET /api/x', durMs: 400 * scale, attrs: { 'http.status': 200 } });
  const spans = [root];
  const a = span({ traceId: t, parentId: root.spanId, fn: 'handler', file: 'api/x.js', line: 3, durMs: 350 * scale });
  spans.push(a, span({ traceId: t, parentId: a.spanId, fn: 'query', file: 'db.js', line: 9, durMs: 260 * scale, outcome: scale > 1 ? 'error' : 'ok', ...(scale > 1 ? { error: { name: 'TimeoutError', message: 'slow' } } : {}) }));
  for (let i = 0; i < 5; i++) spans.push(span({ traceId: t, parentId: root.spanId, fn: 'helper', file: 'u.js', line: 1, durMs: i === 4 ? 40 : 2 })); // one outlier of five
  spans.push(span({ traceId: t, parentId: 'f'.repeat(16), fn: 'orphaned', durMs: 3 }), span({ traceId: t, parentId: root.spanId, kind: 'logpoint', name: 'logpoint x.js:2', durMs: 0 }));
  return spans;
}

const engine = async () => {
  const client = getEngineClient();
  if (!client) return null;
  try { await analyzeSpans([span({})], { client }).then((r) => { if (r.via !== 'rust') throw new Error(r.fallbackReason || 'js'); }); return client; } catch { return null; }
};
const norm = (x) => JSON.parse(JSON.stringify(x));

test('analysis: Rust and JavaScript agree on methods, hot, critical path, anomalies and stats', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with runtime.analyze');
  const spans = [...trace('b'), ...trace('c', 3)];
  const r = await analyzeSpans(spans, { client });
  assert.equal(r.via, 'rust');
  const js = analyzeSpansJs(spans);
  assert.deepEqual(norm(r.analysis.methods), norm(js.methods));
  assert.deepEqual(norm(r.analysis.hot), norm(js.hot));
  assert.deepEqual(norm(r.analysis.criticalPath), norm(js.criticalPath));
  assert.deepEqual(norm(r.analysis.anomalies), norm(js.anomalies));
  assert.deepEqual(norm(r.analysis.stats), norm(js.stats));
  assert.ok(js.anomalies.some((a) => a.kind === 'outlier') && js.anomalies.some((a) => a.kind === 'error') && js.anomalies.some((a) => a.kind === 'orphan') && js.anomalies.some((a) => a.kind === 'slow'), 'the fixture exercises every anomaly kind');
});

test('diff: Rust and JavaScript agree', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with runtime.diff');
  const base = trace('d');
  const other = [...trace('e', 3), span({ traceId: 'e'.repeat(32), fn: 'brandNew', file: 'n.js', line: 1, durMs: 9 })];
  const r = await diffSpans(base, other, { client });
  assert.equal(r.via, 'rust');
  assert.deepEqual(norm(r.diff), norm(diffSpansJs(base, other)));
  assert.ok(r.diff.slower.length && r.diff.added.length && r.diff.newErrors.length);
});
