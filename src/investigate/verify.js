// Run the project's own tests and compare before and after a fix. The command is never taken from a request:
// it is `npm test` when package.json defines a real test script (or the command the developer passed on the CLI).
// Output is redacted and capped. A timeout or a cancel kills the whole process tree.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../redact.js';
import { withoutProviderSecrets } from '../safe-env.js';

const MAX_OUTPUT = 200_000;
const TAIL = 6_000;

export function detectTestCommand(root) {
  const p = join(root, 'package.json');
  if (!existsSync(p)) return null;
  try {
    const t = JSON.parse(readFileSync(p, 'utf8'))?.scripts?.test;
    if (typeof t !== 'string' || !t.trim() || /no test specified/i.test(t)) return null;
    return { command: 'npm test', script: t.slice(0, 200), source: 'package.json scripts.test' };
  } catch { return null; }
}

function killTree(child) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

/** Counts from common reporters (node:test/TAP "# pass 3", jest/vitest "Tests: 1 failed, 2 passed", mocha "3 passing"). null if none is recognised. */
export function parseCounts(out) {
  const n = (re) => { const m = out.match(re); return m ? Number(m[1]) : undefined; };
  let pass = n(/^# pass (\d+)/m); let failed = n(/^# fail (\d+)/m);
  if (pass === undefined) { pass = n(/(\d+) passed/); failed = n(/(\d+) failed/) ?? failed; }
  if (pass === undefined) { pass = n(/(\d+) passing/); failed = n(/(\d+) failing/) ?? failed; }
  return pass === undefined && failed === undefined ? null : { passed: pass ?? 0, failed: failed ?? 0 };
}

/**
 * @param {{root: string, command?: string, timeoutMs?: number, signal?: AbortSignal, env?: object}} o
 * @returns {Promise<{ok: boolean, exitCode: number|null, timedOut: boolean, cancelled: boolean, durationMs: number, command: string, counts: object|null, output: string, truncated: boolean}>}
 */
export function runTests({ root, command, timeoutMs = 120_000, signal, env = process.env }) {
  const { NODE_TEST_CONTEXT, ...cleanEnv } = withoutProviderSecrets(env); // a test run started from inside another node --test run would otherwise report success without running
  const found = command ? { command } : detectTestCommand(root);
  if (!found) return Promise.reject(Object.assign(new Error('This project has no test command (package.json has no "test" script). Nothing was run.'), { status: 400, code: 'no_tests' }));
  const t0 = Date.now();
  return new Promise((resolve) => {
    // The command is fixed text (npm test, or typed by the developer on their own CLI), run in the project folder.
    const child = spawn(found.command, { cwd: root, shell: true, env: { ...cleanEnv, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    let out = ''; let truncated = false; let timedOut = false; let cancelled = false;
    const take = (b) => { if (out.length < MAX_OUTPUT) out += b.toString('utf8'); else truncated = true; };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => { cancelled = true; killTree(child); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const done = (code, err) => {
      clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort);
      const text = redact(err ? `${out}\n${err.message}` : out);
      resolve({
        ok: code === 0 && !timedOut && !cancelled, exitCode: code, timedOut, cancelled, durationMs: Date.now() - t0, command: found.command,
        counts: parseCounts(text), output: text.length > TAIL ? `…${text.slice(-TAIL)}` : text, truncated: truncated || text.length > TAIL,
      });
    };
    child.on('error', (e) => done(null, e));
    child.on('close', (code) => done(code));
  });
}

/** What the two runs, taken together, show. Only claims "fixed" when a run failed before and passed after. */
export function compareRuns(before, after) {
  if (before.cancelled || after.cancelled) return { verdict: 'cancelled', message: 'The verification was cancelled. The result is unknown.' };
  if (before.timedOut || after.timedOut) return { verdict: 'inconclusive', message: 'A test run timed out. The result is unknown.' };
  if (!before.ok && after.ok) return { verdict: 'fixed', message: 'Observed: the tests failed before the fix and pass after it.' };
  if (before.ok && after.ok) return { verdict: 'no_change', message: 'Observed: the tests passed before and after. The tests do not show whether the fix changed anything: add a test that fails without it.' };
  if (before.ok && !after.ok) return { verdict: 'regression', message: 'Observed: the tests passed before the fix and fail after it.' };
  const b = before.counts?.failed; const a = after.counts?.failed;
  if (a !== undefined && b !== undefined && a < b) return { verdict: 'improved', message: `Observed: failing tests went from ${b} to ${a}; some still fail.` };
  return { verdict: 'still_failing', message: 'Observed: the tests fail before and after the fix.' };
}

/**
 * Baseline run, apply, run again; roll back on a regression. Needs confirm: true (it writes files and runs project code).
 * @param {{root:string, store: ReturnType<import('./fix.js').createFixStore>, id:string, confirm:boolean, run?: Function, timeoutMs?: number, signal?: AbortSignal, keepOnRegression?: boolean}} o
 */
export async function verifyFix({ root, store, id, confirm, run = runTests, timeoutMs, signal, keepOnRegression = false }) {
  if (confirm !== true) throw Object.assign(new Error('Verification applies the fix and runs your tests. It needs explicit confirmation (confirm: true). Nothing was changed.'), { status: 400, code: 'confirm' });
  const before = await run({ root, timeoutMs, signal });
  if (before.cancelled) return { before, after: null, ...compareRuns(before, before), applied: false };
  const fix = store.apply(id, { confirm: true });
  let after;
  try { after = await run({ root, timeoutMs, signal }); } catch (e) { store.rollback(id); throw e; }
  const cmp = compareRuns(before, after);
  let rolledBack = false;
  if ((cmp.verdict === 'regression' || cmp.verdict === 'cancelled') && !keepOnRegression) { store.rollback(id); rolledBack = true; }
  const result = { verdict: cmp.verdict, message: cmp.message + (rolledBack ? ' The fix was rolled back.' : ''), rolledBack, before: slim(before), after: slim(after), at: new Date().toISOString() };
  store.attachVerification(id, result);
  return { ...result, fix: store.get(id), applied: !rolledBack, before, after, status: fix.status };
}
const slim = (r) => ({ ok: r.ok, exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs, counts: r.counts, output: r.output.slice(-1500) });
