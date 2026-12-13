// Protocol contract: talks NDJSON to the REAL engine process with no client in between,
// so these pin the wire format that every client (and a future second implementation) depends on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { ensureEngineBinary, SKIP_ENGINE } from '../helpers/engine.mjs';

const skip = SKIP_ENGINE;

/** A raw session: send lines, collect parsed output lines, wait for a line matching a predicate. */
function session({ diagnostics = false } = {}) {
  const child = spawn(ensureEngineBinary(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, EXPLAIN_ENGINE_DIAGNOSTICS: diagnostics ? '1' : '0' } });
  const lines = [];
  const waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(raw); // stdout must be protocol lines only: a non-JSON line fails the test here
      lines.push(msg);
      for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  return {
    child, lines, exited,
    send: (o) => child.stdin.write(typeof o === 'string' ? `${o}\n` : `${JSON.stringify(o)}\n`),
    next: (pred, ms = 5000) => {
      const hit = lines.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no matching line within ${ms} ms; got ${JSON.stringify(lines)}`)), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
      });
    },
    async close() { child.stdin.end(); return Promise.race([exited, new Promise((r) => setTimeout(() => { child.kill(); r('killed'); }, 5000))]); },
  };
}

test('hello: identifies the engine, the protocol and what it can do', { skip }, async () => {
  const s = session();
  s.send({ v: 1, id: 1, method: 'hello', params: { protocols: [1] } });
  const r = await s.next((m) => m.id === 1);
  assert.equal(r.ok, true);
  assert.equal(r.v, 1);
  assert.equal(r.result.protocol, 1);
  assert.equal(r.result.engine.name, 'explain-engine');
  assert.match(r.result.engine.version, /^\d+\.\d+\.\d+/);
  assert.ok(r.result.capabilities.includes('health') && r.result.capabilities.includes('cancel'));
  assert.ok(!r.result.capabilities.some((c) => c.startsWith('diag.')), 'diagnostics are off unless the process was started with them');
  assert.equal(await s.close(), 0);
});

test('hello refuses a client that cannot speak protocol 1', { skip }, async () => {
  const s = session();
  s.send({ v: 1, id: 1, method: 'hello', params: { protocols: [2, 3] } });
  const r = await s.next((m) => m.id === 1);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'unsupported_version');
  await s.close();
});

test('malformed input never kills the engine; each problem gets a structured error', { skip }, async () => {
  const s = session();
  s.send('this is not json');
  s.send('[1,2,3]');
  s.send('{"v":1,"id":1.5,"method":"health"}');
  s.send({ v: 9, id: 'x', method: 'health' });
  s.send({ v: 1, id: 2, method: 'no.such.method' });
  s.send({ v: 1, id: 3, method: 'cancel', params: {} });
  s.send(Buffer.from([0xff, 0xfe, 0x0a]).toString('latin1')); // invalid UTF-8 once encoded
  s.send({ v: 1, id: 4, method: 'health' });
  const h = await s.next((m) => m.id === 4);
  assert.equal(h.ok, true, 'still serving after all of the above');
  const codes = s.lines.filter((m) => !m.ok).map((m) => [m.id, m.error.code]);
  assert.deepEqual(codes.slice(0, 3), [[null, 'bad_request'], [null, 'bad_request'], [null, 'bad_request']]);
  assert.deepEqual(codes.find(([id]) => id === 'x'), ['x', 'unsupported_version'], 'a rejected request keeps its id');
  assert.deepEqual(codes.find(([id]) => id === 2), [2, 'unknown_method']);
  assert.deepEqual(codes.find(([id]) => id === 3), [3, 'invalid_params']);
  assert.equal(await s.close(), 0);
});

test('an oversized line is refused and skipped; the next request still works', { skip }, async () => {
  const s = session();
  const huge = `{"v":1,"id":1,"method":"hello","params":{"pad":"${'x'.repeat(17 * 1024 * 1024)}"}}`;
  s.child.stdin.write(`${huge}\n`);
  s.send({ v: 1, id: 2, method: 'health' });
  const big = await s.next((m) => m.error?.code === 'too_large', 15000);
  assert.equal(big.id, null);
  assert.equal((await s.next((m) => m.id === 2)).ok, true);
  await s.close();
});

test('diagnostics: sleep reports progress, can be cancelled, and a duplicate id is refused', { skip }, async () => {
  const s = session({ diagnostics: true });
  s.send({ v: 1, id: 'slow', method: 'diag.sleep', params: { ms: 10000 } });
  s.send({ v: 1, id: 'slow', method: 'diag.sleep', params: { ms: 10 } });
  const dup = await s.next((m) => m.id === 'slow' && m.ok === false && m.error.code === 'invalid_params');
  assert.match(dup.error.message, /already running/);
  const prog = await s.next((m) => m.id === 'slow' && m.event === 'progress');
  assert.equal(prog.data.totalMs, 10000);
  s.send({ v: 1, id: 'c', method: 'cancel', params: { target: 'slow' } });
  assert.equal((await s.next((m) => m.id === 'c')).result.cancelled, true);
  const done = await s.next((m) => m.id === 'slow' && m.ok === false && m.error.code === 'cancelled');
  assert.equal(done.error.retryable, false);
  s.send({ v: 1, id: 'c2', method: 'cancel', params: { target: 'slow' } });
  assert.equal((await s.next((m) => m.id === 'c2')).result.cancelled, false, 'cancelling a finished request is not an error');
  await s.close();
});

test('a panic inside a request is answered as internal and the same process keeps serving', { skip }, async () => {
  const s = session({ diagnostics: true });
  s.send({ v: 1, id: 1, method: 'health' });
  const pid = (await s.next((m) => m.id === 1)).result.pid;
  s.send({ v: 1, id: 2, method: 'diag.panic' });
  const p = await s.next((m) => m.id === 2);
  assert.equal(p.error.code, 'internal');
  s.send({ v: 1, id: 3, method: 'health' });
  assert.equal((await s.next((m) => m.id === 3)).result.pid, pid, 'same process');
  await s.close();
});

test('requests run concurrently; a quick request is answered while a long one runs', { skip }, async () => {
  const s = session({ diagnostics: true });
  s.send({ v: 1, id: 'long', method: 'diag.sleep', params: { ms: 600 } });
  s.send({ v: 1, id: 'q', method: 'health' });
  const q = await s.next((m) => m.id === 'q');
  assert.equal(q.result.inFlight, 1);
  assert.equal(s.lines.some((m) => m.id === 'long' && m.ok !== undefined), false, 'the long request had not finished yet');
  assert.equal((await s.next((m) => m.id === 'long' && m.ok !== undefined)).ok, true);
  await s.close();
});

test('shutdown: in-flight work finishes first, then the process exits 0; new requests are refused', { skip }, async () => {
  const s = session({ diagnostics: true });
  s.send({ v: 1, id: 'work', method: 'diag.sleep', params: { ms: 300 } });
  s.send({ v: 1, id: 'bye', method: 'shutdown', params: { graceMs: 3000 } });
  s.send({ v: 1, id: 'late', method: 'health' });
  assert.equal((await s.next((m) => m.id === 'bye')).result.shuttingDown, true);
  assert.equal((await s.next((m) => m.id === 'work' && m.ok !== undefined)).ok, true, 'the running request completed');
  assert.equal(await s.exited, 0);
  assert.equal(s.lines.find((m) => m.id === 'late')?.ok ?? false, false, 'the request after shutdown was not served as normal');
});

test('shutdown past its grace period cancels what is still running', { skip }, async () => {
  const s = session({ diagnostics: true });
  s.send({ v: 1, id: 'forever', method: 'diag.sleep', params: { ms: 60000 } });
  s.send({ v: 1, id: 'bye', method: 'shutdown', params: { graceMs: 200 } });
  assert.equal(await s.exited, 0);
  assert.equal(s.lines.find((m) => m.id === 'forever' && m.ok !== undefined).error.code, 'cancelled');
});

test('closing stdin is a shutdown too', { skip }, async () => {
  const s = session();
  s.send({ v: 1, id: 1, method: 'health' });
  await s.next((m) => m.id === 1);
  assert.equal(await s.close(), 0);
});

test('diagnostics are unreachable by default', { skip }, async () => {
  const s = session();
  s.send({ v: 1, id: 1, method: 'diag.sleep', params: { ms: 1 } });
  assert.equal((await s.next((m) => m.id === 1)).error.code, 'unknown_method');
  s.send({ v: 1, id: 2, method: 'diag.panic' });
  assert.equal((await s.next((m) => m.id === 2)).error.code, 'unknown_method');
  await s.close();
});
