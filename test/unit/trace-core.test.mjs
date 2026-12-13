// Recorder core: ids, bounded buffer, redaction, schema validation, span nesting across awaits, sampling, failure handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceparent, isSpanId, isTraceId, newSpanId, newTraceId, parseTraceparent } from '../../src/trace/ids.js';
import { Ring } from '../../src/trace/ring.js';
import { describeError, describeValue } from '../../src/trace/redact.js';
import { validateManifest, validateSpan } from '../../src/trace/schema.js';
import { createRecorder } from '../../src/trace/recorder.js';
import { nodeContext } from '../../src/trace/node.js';

const mk = (o = {}) => createRecorder({ context: nodeContext(), ...o });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('ids and traceparent: well-formed, round-trip, and malformed headers are refused', () => {
  const t = newTraceId(); const s = newSpanId();
  assert.ok(isTraceId(t) && isSpanId(s));
  assert.notEqual(newTraceId(), t);
  const h = formatTraceparent({ traceId: t, spanId: s });
  assert.deepEqual(parseTraceparent(h), { traceId: t, spanId: s, sampled: true });
  assert.equal(parseTraceparent(formatTraceparent({ traceId: t, spanId: s, sampled: false })).sampled, false);
  for (const bad of [undefined, '', 'x', `00-${'0'.repeat(32)}-${s}-01`, `00-${t}-${'0'.repeat(16)}-01`, `01-${t}-${s}-01`, `00-${t.toUpperCase()}-${s}-01`, `${h}-extra`, `00-${t}-${s}-0`]) assert.equal(parseTraceparent(bad), null, String(bad));
});

test('Ring: bounded, oldest dropped and counted, order kept, failed batches go back to the front', () => {
  const r = new Ring(3);
  for (const x of [1, 2, 3, 4, 5]) r.push(x);
  assert.deepEqual([r.size, r.dropped], [3, 2]);
  assert.deepEqual(r.take(2), [3, 4]);
  r.unshiftAll([3, 4]);
  assert.deepEqual(r.take(), [3, 4, 5], 'put back in front, order preserved');
  const small = new Ring(2); small.push('a');
  small.unshiftAll(['x', 'y', 'z']); // only 1 free slot: the oldest of the returned items are dropped
  assert.equal(small.dropped, 2);
  assert.deepEqual(small.take(), ['z', 'a']);
  assert.throws(() => new Ring(0), RangeError);
});

test('describeValue: shapes by default, never values; values only at "values" and never for sensitive keys', () => {
  const body = { email: 'jane@example.com', password: 'hunter2', plan: 'pro', n: 3, nested: { token: 'abc123' } };
  const shape = describeValue(body, { level: 'detailed' });
  assert.deepEqual([shape.t, shape.keys.sort()], ['object', ['email', 'n', 'nested', 'password', 'plan']]);
  assert.doesNotMatch(JSON.stringify(shape), /hunter2|jane@|abc123|pro/, 'no value at "detailed"');
  const vals = describeValue(body, { level: 'values' });
  assert.equal(vals.props.plan.v, 'pro', 'a harmless value is shown at "values"');
  for (const k of ['email', 'password']) { assert.equal(vals.props[k].redacted, true, k); assert.equal('v' in vals.props[k], false, k); }
  assert.equal(vals.props.nested.props.token.redacted, true);
  assert.doesNotMatch(JSON.stringify(vals), /hunter2|jane@|abc123/);
  assert.equal(describeValue('sk-ant-api03-' + 'x'.repeat(40), { level: 'values' }).v.includes('x'.repeat(30)), false, 'secret-looking strings are scrubbed even under a harmless key');
});

test('personal data is scrubbed by pattern wherever a string is recorded', async () => {
  const { scrub } = await import('../../src/trace/redact.js');
  assert.equal(scrub('mail jane.doe+x@example.co.uk now'), 'mail [email] now');
  assert.equal(scrub('card 4111 1111 1111 1111 ok'), 'card [number] ok');
  assert.equal(scrub('call +1 (555) 123-4567'), 'call [number]');
  assert.equal(scrub('order 12345 of 3 items'), 'order 12345 of 3 items', 'short numbers are left alone');
  const v = validateSpan({ type: 'span', traceId: newTraceId(), spanId: newSpanId(), kind: 'function', source: 'node', name: 'f', t0: Date.now(), attrs: { who: 'ana@example.com' }, error: { name: 'E', message: 'failed for ana@example.com' } });
  assert.equal(v.span.attrs.who, '[email]');
  assert.equal(v.span.error.message, 'failed for [email]', 'the server re-scrubs, whatever the sender did');
});

test('describeValue never runs user code and survives hostile values', () => {
  let called = 0;
  const evil = { get boom() { called++; throw new Error('getter ran'); }, ok: 1 };
  const circular = {}; circular.self = circular;
  const proxy = new Proxy({}, { ownKeys() { throw new Error('trap'); } });
  assert.deepEqual(describeValue(evil, { level: 'values' }).props.boom, { t: 'accessor' });
  assert.equal(called, 0, 'getters are not invoked');
  assert.equal(describeValue(circular, { level: 'values' }).t, 'object');
  assert.deepEqual(describeValue(proxy, { level: 'values' }), { t: 'unknown' });
  assert.equal(describeValue(Array.from({ length: 1e6 }), { level: 'values' }).n, 1e6);
});

test('describeError redacts the message and reports the first project frame', () => {
  const e = new Error('login failed for key sk-ant-api03-' + 'a'.repeat(40));
  const d = describeError(e);
  assert.equal(d.name, 'Error');
  assert.doesNotMatch(d.message, /a{20}/);
  assert.match(d.file, /trace-core\.test\.mjs$/);
  assert.ok(d.line > 0);
});

test('validateSpan: strict, bounded, provenance is always "observed"', () => {
  const good = { type: 'span', traceId: newTraceId(), spanId: newSpanId(), parentId: null, kind: 'function', source: 'node', name: 'f', t0: Date.now(), durMs: 2, outcome: 'ok', provenance: 'inferred' };
  const r = validateSpan(good);
  assert.equal(r.ok, true);
  assert.equal(r.span.provenance, 'observed', 'the sender cannot claim another provenance');
  const rejected = (patch) => validateSpan({ ...good, ...patch });
  for (const patch of [{ traceId: 'x' }, { spanId: 'x' }, { parentId: 'nope' }, { kind: 'rm -rf' }, { source: 'x' }, { name: '' }, { t0: 5 }, { type: 'event' }]) assert.equal(rejected(patch).ok, false, JSON.stringify(patch));
  const big = rejected({ name: 'n'.repeat(5000), file: 'f'.repeat(5000), attrs: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'v'.repeat(1000)])), error: { message: 'm'.repeat(5000) }, durMs: 1e12, extra: 'dropped' });
  assert.equal(big.span.name.length, 200);
  assert.ok(big.span.file.length <= 300);
  assert.ok(Object.keys(big.span.attrs).length <= 24 && Object.values(big.span.attrs).every((v) => String(v).length <= 200));
  assert.ok(big.span.error.message.length <= 300);
  assert.equal('extra' in big.span, false);
  assert.equal(validateSpan({ ...good, attrs: { token: 'sk-ant-api03-' + 'z'.repeat(40) } }).span.attrs.token.includes('zzzzzzzzzz'), false, 'secrets in attributes are scrubbed on ingest');
  assert.equal(validateManifest({ type: 'manifest', file: 'a.js', functions: [{ name: 'f', line: 1, endLine: 2 }, { line: 3 }], skipped: [{ reason: 'generator', line: 4 }] }).manifest.functions.length, 1);
});

test('recorder: parent/child across awaits, timers and Promise.all; durations are real', async () => {
  const rec = mk();
  const out = await rec.traced('root', {}, async () => {
    await sleep(15);
    const a = rec.traced('a', {}, async () => { await sleep(5); return rec.traced('a1', {}, () => 1); });
    const b = rec.traced('b', {}, () => new Promise((r) => setTimeout(() => r(rec.traced('b1', {}, () => 2)), 5)));
    return Promise.all([a, b]);
  });
  assert.deepEqual(out, [1, 2]);
  const spans = rec.drain();
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 1, 'one trace');
  assert.equal(byName.root.parentId, null);
  assert.equal(byName.a.parentId, byName.root.spanId);
  assert.equal(byName.b.parentId, byName.root.spanId);
  assert.equal(byName.a1.parentId, byName.a.spanId, 'parent survives an await');
  assert.equal(byName.b1.parentId, byName.b.spanId, 'parent survives a timer');
  assert.ok(byName.root.durMs >= 15 && byName.root.durMs < 500);
  assert.ok(byName.root.t0 <= byName.a.t0, 'children start after their parent');
});

test('recorder: sibling calls are not parented to each other (no context leak)', async () => {
  const rec = mk();
  await rec.traced('root', {}, async () => { await rec.traced('x', {}, async () => { await sleep(2); }); await rec.traced('y', {}, async () => { await sleep(2); }); });
  const s = Object.fromEntries(rec.drain().map((x) => [x.name, x]));
  assert.equal(s.x.parentId, s.root.spanId);
  assert.equal(s.y.parentId, s.root.spanId, 'y is a child of root, not of x');
});

test('recorder: errors are recorded and re-thrown unchanged, sync and async', async () => {
  const rec = mk();
  const boom = new TypeError('bad thing');
  assert.throws(() => rec.traced('sync', {}, () => { throw boom; }), (e) => e === boom);
  await assert.rejects(rec.traced('async', {}, async () => { throw boom; }), (e) => e === boom);
  const [a, b] = rec.drain();
  for (const s of [a, b]) { assert.equal(s.outcome, 'error'); assert.deepEqual([s.error.name, s.error.message], ['TypeError', 'bad thing']); }
});

test('recorder: levels. basic has no args, detailed has shapes only, off records nothing', () => {
  const run = (level) => { const r = mk({ level }); r.run(['f', 'a.js', 3], () => ({ ok: true }), [{ password: 'p', name: 'n' }, 'text']); return r.drain(); };
  assert.equal(run('off').length, 0);
  const basic = run('basic')[0];
  assert.equal('args' in basic || 'ret' in basic, false);
  assert.deepEqual([basic.file, basic.line, basic.fn, basic.locationSource], ['a.js', 3, 'f', 'declared']);
  const detailed = run('detailed')[0];
  assert.equal(detailed.args[0].t, 'object');
  assert.doesNotMatch(JSON.stringify(detailed), /:"p"|:"n"|"text"|"v":/, 'shapes, never values');
  assert.deepEqual(detailed.ret.keys, ['ok']);
});

test('recorder: sampling is decided once per trace, at its root', () => {
  const rec = mk({ sampleRate: 0.5, random: (() => { let i = 0; return () => (i++ % 2 ? 0.9 : 0.1); })() });
  for (let i = 0; i < 4; i++) rec.traced('root', {}, () => rec.traced('child', {}, () => 1));
  const spans = rec.drain();
  assert.equal(spans.length, 4, '2 sampled traces x (root + child); the unsampled ones record nothing, children included');
  assert.equal(rec.stats().sampledOut, 4);
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 2);
});

test('recorder: memory is bounded; the oldest records are dropped and counted', () => {
  const rec = mk({ bufferSize: 100, batchSize: 1000 });
  for (let i = 0; i < 1000; i++) rec.traced(`s${i}`, {}, () => i);
  const s = rec.stats();
  assert.deepEqual([s.buffered, s.dropped, s.recorded], [100, 900, 1000]);
  const kept = rec.drain();
  assert.equal(kept[0].name, 's900', 'the newest evidence survives');
});

test('recorder: a failing sink never throws into the app, keeps the evidence, and backs off', async () => {
  let fail = true;
  const got = [];
  const rec = mk({ flushIntervalMs: 5, sink: async (b) => { if (fail) throw new Error('server down'); got.push(...b); } });
  rec.traced('one', {}, () => 1);
  await rec.flush();
  assert.equal(rec.stats().failedFlushes, 1);
  assert.equal(rec.stats().buffered, 1, 'kept for the next attempt');
  assert.ok(rec.stats().failedBackoffMs > 0);
  fail = false;
  await rec.flush();
  assert.deepEqual(got.map((x) => x.name), ['one']);
  await rec.close();
});

test('recorder: flushing is asynchronous and batched, not per event', async () => {
  const batches = [];
  const rec = mk({ batchSize: 50, flushIntervalMs: 10, sink: async (b) => { batches.push(b.length); } });
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 200; i++) rec.traced('s', {}, () => i);
  const hotMs = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(batches.length, 0, 'nothing was sent while the app was running');
  await rec.flush();
  assert.deepEqual(batches, [50, 50, 50, 50]);
  assert.ok(hotMs < 200, `200 spans took ${hotMs.toFixed(1)} ms on the hot path`);
  await rec.close();
});
