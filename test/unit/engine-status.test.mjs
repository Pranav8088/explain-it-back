// What the rest of the product reports about the engine: /config readiness and `mikiwame doctor`.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExplainHandler } from '../../server/explain-server.js';
import { cmdDoctor } from '../../cli/commands.js';
import { engineStatus } from '../../src/engine/index.js';

async function config(host) {
  const handler = createExplainHandler({ index: { name: 'x', stats: { files: 0, symbols: 0 }, symbols: [], docs: [], files: [], routes: [], calls: [], clientCalls: [] }, askFn: async () => 'x', dev: 'open', knowledge: false });
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    // fetch() cannot set Host; a raw request can (this is how a DNS-rebinding page would present itself).
    return await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/explain/config', headers: host ? { host } : {}, agent: false }, (res) => {
        let t = '';
        res.on('data', (d) => { t += d; });
        res.on('end', () => resolve(JSON.parse(t)));
      }).on('error', reject);
    });
  } finally { server.close(); }
}

test('/config tells unlocked callers where the engine stands, and nobody else', async () => {
  const local = await config();
  assert.equal(typeof local.readiness.engine.available, 'boolean');
  assert.ok(['unavailable', 'stopped', 'starting', 'ready', 'failed'].includes(local.readiness.engine.state));
  const foreign = await config('attacker.example');
  assert.equal(foreign.unlocked, false);
  assert.equal('engine' in foreign.readiness, false, 'no engine details (paths, versions) for a locked caller');
});

test('EXPLAIN_ENGINE=off is reported as disabled, with the reason', () => {
  const s = engineStatus({ env: { EXPLAIN_ENGINE: 'off' } });
  assert.deepEqual([s.available, s.state, s.reason], [false, 'unavailable', 'disabled by EXPLAIN_ENGINE=off']);
});

test('doctor reports the engine honestly: a warning with the reason when it is off, never a failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eib-doctor-'));
  mkdirSync(join(dir, '.explain'), { recursive: true });
  writeFileSync(join(dir, 'a.js'), 'export function a() {}\n');
  const before = process.env.EXPLAIN_ENGINE;
  const exitBefore = process.exitCode; // doctor sets a failing exit code when it finds problems (this empty repo has some)
  process.env.EXPLAIN_ENGINE = 'off';
  const out = [];
  try { await cmdDoctor({ dir, log: (l) => out.push(String(l)) }); } finally {
    if (before === undefined) delete process.env.EXPLAIN_ENGINE; else process.env.EXPLAIN_ENGINE = before;
    process.exitCode = exitBefore;
  }
  const line = out.find((l) => /Rust engine/.test(l));
  assert.ok(line, `doctor mentions the engine: ${out.join(' / ')}`);
  assert.match(line, /not in use: disabled by EXPLAIN_ENGINE=off/);
});
