// The Rust engine and the JavaScript reference must give the same data-flow answer: what a developer sees may not depend
// on whether the engine binary is installed. Skipped when the binary is missing or older than runtime.dataflow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDataflow, analyzeDataflowJs } from '../../src/engine/dataflow.js';
import { getEngineClient, stopEngine } from '../../src/engine/index.js';

const T = 1_700_000_000_000;
let n = 0;
const span = (o) => ({ type: 'span', traceId: 'a'.repeat(32), spanId: String(++n).padStart(16, '0'), parentId: null, kind: 'function', source: 'node', name: 'f', t0: T + n, durMs: 1, outcome: 'ok', ...o });
const obj = (keys, props) => ({ t: 'object', n: keys.length, keys, ...(props ? { props } : {}) });
const str = (len, v) => ({ t: 'string', n: len, ...(v === undefined ? {} : { v }) });
const call = (parent, fn, args, ret, extra = {}) => span({ parentId: parent?.spanId ?? null, fn, name: fn, file: `${fn}.js`, args, ...(ret === undefined ? {} : { ret }), ...extra });

function fixtures() {
  const out = {};
  { // a field dropped between two methods, then a string -> number change further down
    const root = call(null, 'handler', [obj(['email', 'name', 'age'], { age: str(2, '42') })]);
    const mid = call(root, 'handler', [obj(['name', 'age'], { age: str(2, '42') })], obj(['ok']));
    const leaf = call(mid, 'handler', [obj(['name', 'age'], { age: { t: 'number', v: 42 } })], obj(['id', 'name']));
    out.dropped = [root, mid, leaf];
  }
  { // a value became null, an array became empty, and the error that follows
    const root = call(null, 'checkout', [obj(['user', 'items'], { user: obj(['role'], { role: str(5, 'admin') }), items: { t: 'array', n: 3, of: 'object' } })]);
    const kid = call(root, 'checkout', [obj(['user', 'items'], { user: obj(['role'], { role: { t: 'null' } }), items: { t: 'array', n: 0 } })], { t: 'number' });
    const boom = call(root, 'charge', [{ t: 'number' }], undefined, { outcome: 'error', error: { name: 'TypeError', message: 'bad' } });
    out.nullAndEmpty = [root, kid, boom];
  }
  { // return values and captures
    const root = call(null, 'run', [], { t: 'array', n: 1 });
    const kid = call(root, 'load', [], { t: 'array', n: 5 });
    const l1 = span({ parentId: root.spanId, kind: 'logpoint', name: 'logpoint run.js:2', file: 'run.js', durMs: 0, attrs: { captures: { items: { t: 'array', n: 4 } } } });
    const l2 = span({ parentId: root.spanId, kind: 'logpoint', name: 'logpoint run.js:9', file: 'run.js', durMs: 0, attrs: { captures: { items: { t: 'array', n: 0 }, id: { t: 'number', v: 1 } } } });
    out.returnsAndCaptures = [root, kid, l1, l2];
  }
  { // vs-base: the passing run and a failing run of the same methods
    const mk = (user, ret) => { const r = call(null, 'login', [user], ret); return [r, call(r, 'lookup', [str(9)], user)]; };
    out.baseRun = mk(obj(['email', 'password']), obj(['token', 'user']));
    out.otherRun = mk(obj(['email']), { t: 'null' });
  }
  // an unrelated clean run, and redaction
  const a = call(null, 'ping', [str(3, 'abc')], { t: 'string', n: 2, v: 'ok' });
  out.clean = [a, call(a, 'pong', [str(3, 'abc')], { t: 'string', n: 2, v: 'ok' })];
  const s = call(null, 'auth', [{ t: 'string', n: 8, redacted: true, v: 'hunter22' }]);
  out.redacted = [s, call(s, 'check', [{ t: 'string', n: 8, redacted: true }])];
  // malformed spans mixed with good ones
  const good = call(null, 'ok', [obj(['a'])]);
  out.malformed = [good, call(good, 'ok2', [obj([])]), null, 7, 'x', [], { spanId: 'only' }, { spanId: 'b', name: 'n', durMs: -1 }, { spanId: 'c', name: 'n', t0: 'soon' }, { ...good }, call(good, 'weird', ['nope', { t: 3 }, null, obj(['k'], { k: 'not a shape' })], 'junk'), span({ parentId: 'gone', fn: 'lost', args: [obj(['a'])] }), span({ spanId: 'cyc1', parentId: 'cyc2', fn: 'x', args: [obj(['a'])] }), span({ spanId: 'cyc2', parentId: 'cyc1', fn: 'y', args: [obj([])] })];
  return out;
}

test('different methods are never compared by argument position (controller(req, res) -> service(email, password))', () => {
  const ctl = call(null, 'loginController', [obj(['body', 'headers'], { body: obj(['email']) }), obj(['status'])], obj(['ok']));
  const svc = call(ctl, 'authenticate', [str(12, 'a@b.c'), str(8)], obj(['id']));
  const r = analyzeDataflowJs([ctl, svc]);
  assert.deepEqual(r.divergences, []);
  assert.equal(r.first, null);
  // The same value as a capture is compared: that is what tracepoints give.
  const cap = (id, shape) => span({ parentId: ctl.spanId, kind: 'logpoint', name: `logpoint ${id}`, file: 'auth.js', durMs: 0, attrs: { captures: { email: shape } } });
  const c = analyzeDataflowJs([ctl, cap('auth.js:3', str(12)), cap('repo.js:9', { t: 'undefined' })]);
  assert.deepEqual(kinds(c), ['capture.email:type']);
});

const engine = async () => {
  const client = getEngineClient();
  if (!client) return null;
  try { const r = await analyzeDataflow([], { client }); return r.via === 'rust' ? client : null; } catch { return null; }
};
const norm = (x) => JSON.parse(JSON.stringify(x));
const kinds = (r) => r.divergences.map((d) => `${d.path}:${d.kind}`);

test('reference semantics: each rule fires on its fixture and clean runs stay clean', () => {
  const f = fixtures();
  const dropped = analyzeDataflowJs(f.dropped);
  assert.deepEqual(kinds(dropped), ['arg0.email:disappeared', 'arg0.age:type']);
  assert.equal(dropped.first.key, 'handler.js#handler');
  const ne = analyzeDataflowJs(f.nullAndEmpty);
  assert.deepEqual(kinds(ne).sort(), ['arg0.items:became-empty', 'arg0.user.role:became-null']); // `charge(number)` is not compared with `checkout(object)`: different methods
  assert.ok(ne.first.score >= 65);
  const rc = analyzeDataflowJs(f.returnsAndCaptures);
  assert.deepEqual(kinds(rc), ['ret:length', 'capture.items:became-empty']);
  assert.deepEqual(kinds(analyzeDataflowJs(f.otherRun, f.baseRun)).filter((k) => k.endsWith(':vs-base')).sort(), ['arg0.password:vs-base', 'ret.password:vs-base', 'ret:vs-base']);
  assert.deepEqual(analyzeDataflowJs(f.clean).divergences, []);
  assert.equal(analyzeDataflowJs(f.clean).first, null);
  assert.ok(!JSON.stringify(analyzeDataflowJs(f.redacted)).includes('hunter22'));
  assert.ok(analyzeDataflowJs(f.malformed).stats.skipped >= 7);
});

test('dataflow: Rust and JavaScript agree on every fixture, with and without a base', async (t) => {
  const client = await engine();
  if (!client) return t.skip('no engine binary with runtime.dataflow');
  const f = fixtures();
  try {
    const cases = [...Object.entries(f).map(([name, spans]) => [name, spans, undefined]), ['vs-base', f.otherRun, f.baseRun], ['vs-base malformed', f.malformed, f.baseRun], ['same as base', f.baseRun, f.baseRun]];
    for (const [name, spans, base] of cases) {
      const r = await analyzeDataflow(spans, { base, client });
      assert.equal(r.via, 'rust', name);
      assert.deepEqual(norm(r.dataflow), norm(analyzeDataflowJs(spans, base)), name);
    }
    const r = await analyzeDataflow(f.dropped, { client });
    assert.equal(r.dataflow.first.kind, 'disappeared');
  } finally {
    await stopEngine();
  }
});
