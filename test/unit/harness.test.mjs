// The harness parts: query classification, controlled language, runtime evidence, and the validation gate.
// Recordings used here come from the REAL recorder (nested async calls with real timers), not hand-written span JSON.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyQuery } from '../../src/harness/classify.js';
import { lintLanguage, sentencesOf, LANGUAGE_RULES } from '../../src/harness/language.js';
import { buildRuntimeEvidence, NO_RUNTIME_NOTE } from '../../src/harness/runtime-evidence.js';
import { evidenceOnlySummary, inspectAnswer, renderNotes, runGate, sanitize } from '../../src/harness/gate.js';
import { createHarness } from '../../src/harness/index.js';
import { createRecorder } from '../../src/trace/recorder.js';
import { nodeContext } from '../../src/trace/node.js';
import { createTraceStore } from '../../src/trace/store.js';
import { createSqliteTraceStore } from '../../src/trace/sqlite-store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function recording(store, { hashes } = {}) {
  const batches = [];
  const rec = createRecorder({ context: nodeContext(), level: 'detailed', sink: async (b) => { batches.push(...b); store.addBatch(b); } });
  const fn = (name, file, line, body) => rec.traced(name, { kind: 'function', file, line, fn: name, locationSource: 'declared' }, body);
  return { rec, fn, done: () => rec.flush() };
}

/** One real execution: createOrder -> placeOrder -> priceFor, insertOrder (awaits a timer). `fail` makes createOrder throw. */
async function runOrder(store, { fail = false } = {}) {
  const { rec, fn, done } = recording(store);
  rec.manifest({ file: 'routes.js', functions: [{ name: 'createOrder', line: 1, endLine: 9 }], skipped: [] });
  rec.manifest({ file: 'services/orders.js', functions: [{ name: 'placeOrder', line: 1, endLine: 5 }, { name: 'priceFor', line: 7, endLine: 9 }], skipped: [] });
  rec.manifest({ file: 'db/repo.js', functions: [{ name: 'insertOrder', line: 1, endLine: 6 }], skipped: [] });
  rec.manifest({ file: 'lib/numbers.js', functions: [], skipped: [{ reason: 'generator', line: 2, name: 'numbers' }] });
  await rec.traced('POST /api/orders', { kind: 'http.server', attrs: { 'http.status': fail ? 400 : 200 } }, async () => {
    await fn('createOrder', 'routes.js', 12, async () => {
      if (fail) throw Object.assign(new Error('sku is required'), { name: 'ValidationError' });
      await fn('placeOrder', 'services/orders.js', 3, async () => {
        fn('priceFor', 'services/orders.js', 8, () => 2000);
        await fn('insertOrder', 'db/repo.js', 2, async () => { await sleep(8); });
      });
    }).catch(() => {});
  });
  await done();
  return rec;
}
const STATIC = [
  { name: 'createOrder', qname: 'createOrder', file: 'routes.js', start: 12, kind: 'function' },
  { name: 'placeOrder', qname: 'placeOrder', file: 'services/orders.js', start: 3, kind: 'function' },
  { name: 'insertOrder', qname: 'insertOrder', file: 'db/repo.js', start: 2, kind: 'function' },
  { name: 'numbers', qname: 'numbers', file: 'lib/numbers.js', start: 2, kind: 'function' },
  { name: 'auditLog', qname: 'auditLog', file: 'lib/audit.js', start: 1, kind: 'function' },
];

// ---------- classification ----------
test('classifyQuery: what is being asked, deterministically', () => {
  assert.equal(classifyQuery('how does `createOrder` work?').intent, 'explain');
  assert.equal(classifyQuery('how does `createOrder` work?').wantsRuntime, false);
  for (const q of ['what happened when I clicked subscribe?', 'why did the request fail?', 'did insertOrder actually run?', 'why is the cart count not updating?', 'it took 3 seconds, why so slow?']) assert.equal(classifyQuery(q).wantsRuntime, true, q);
  assert.equal(classifyQuery('why did it return a 500 error?').failure, true);
  assert.equal(classifyQuery('why is this so slow?').slow, true);
  assert.deepEqual(classifyQuery('what does `placeOrder` call and handleSubscribe?').identifiers.sort(), ['handleSubscribe', 'placeOrder']);
  assert.equal(classifyQuery('x', { lens: 'bugs' }).intent, 'bugs');
  assert.equal(classifyQuery('trace it', { lens: 'flow' }).intent, 'flow');
});

// ---------- controlled language ----------
test('lintLanguage flags what it can honestly check, and leaves code alone', () => {
  const clean = 'The route calls `placeOrder`. It stores the order. The browser then shows the total.';
  assert.deepEqual([lintLanguage(clean).percent, lintLanguage(clean).issues.length], [100, 0]);
  const rules = (t) => lintLanguage(t).issues.map((i) => i.rule);
  assert.ok(rules(`The route that receives the request from the browser after it has been validated by the middleware and then parsed into a structure that the service can read calls the service function which stores it.`).includes('L1'));
  assert.ok(rules('The order is stored by the service.').includes('L2'), 'passive');
  assert.ok(rules('This simply stores the order.').includes('L3'), 'vague');
  assert.ok(rules("It doesn't store the order.").includes('L6'), 'contraction');
  assert.ok(rules('The route calls the endpoint.').includes('L7'), 'route and endpoint mixed');
  assert.deepEqual(rules('Call `justDoIt()` and `isStored(order)` now.'), [], 'names inside backticks are code, not prose');
  assert.deepEqual(sentencesOf('Use `a.b()` here.\n```js\nconst x = veryLongCodeLine();\n```\nDone now.'), ['Use CODE here.', 'Done now.']);
  const mixed = lintLanguage('The route stores it. The order is saved. This is simply done.');
  assert.equal(mixed.sentences, 3);
  assert.ok(mixed.percent < 100 && mixed.percent >= 0);
  assert.match(LANGUAGE_RULES, /25 words or fewer/);
  assert.match(LANGUAGE_RULES, /Copy code names/);
});

// ---------- runtime evidence ----------
test('runtime evidence: the relevant recording is chosen, cited as [R#], and the static path is compared honestly with what ran', async () => {
  const store = createSqliteTraceStore({ path: ':memory:' });
  await runOrder(store);
  const r = buildRuntimeEvidence({ store, question: 'what happened when createOrder ran?', items: STATIC });
  assert.equal(r.used, true);
  assert.match(r.context, /<runtime_evidence trace="POST \/api\/orders"/);
  assert.match(r.context, /\[R\d+\][^\n]*createOrder · \(function\) · routes\.js:12/);
  assert.match(r.context, /<runtime_rules>/);
  const state = Object.fromEntries(r.states.map((s) => [s.name, s.state]));
  assert.deepEqual(state, { createOrder: 'observed', placeOrder: 'observed', insertOrder: 'observed', numbers: 'not_instrumented', auditLog: 'unknown' });
  assert.match(r.context, /numbers lib\/numbers\.js:2 — NOT INSTRUMENTED/);
  assert.match(r.context, /auditLog lib\/audit\.js:1 — UNKNOWN/);
  assert.equal(r.refs.find((x) => x.name === 'insertOrder').file, 'db/repo.js');
  assert.ok(r.refs.find((x) => x.name === 'insertOrder').durMs >= 7, 'timings are the recorded ones');
  assert.ok(r.notes.some((n) => /Cannot tell whether these ran/.test(n)));
  assert.ok(r.notes.some((n) => /does not prove other inputs/.test(n)));
});

test('runtime evidence: "instrumented but not executed" is only said where absence is evidence', async () => {
  const store = createSqliteTraceStore({ path: ':memory:' });
  await runOrder(store, { fail: true });
  const r = buildRuntimeEvidence({ store, question: 'why did createOrder fail?', items: STATIC });
  const state = Object.fromEntries(r.states.map((s) => [s.name, s.state]));
  assert.equal(state.createOrder, 'observed');
  assert.equal(state.placeOrder, 'not_run', 'placeOrder is instrumented and did not run: the validation failed first');
  assert.equal(state.insertOrder, 'not_run');
  assert.equal(state.auditLog, 'unknown', 'a file nobody reported on is unknown, not "did not run"');
  assert.match(r.context, /placeOrder services\/orders\.js:3 — INSTRUMENTED BUT NOT EXECUTED/);
  assert.match(r.context, /FAILED ValidationError: sku is required/);
  assert.ok(r.notes.some((n) => /Instrumented but not executed in this trace: `placeOrder`, `insertOrder`/.test(n)));
});

test('runtime evidence: a failure question prefers the failing recording; a pinned trace wins; nothing recorded is said plainly', async () => {
  const store = createTraceStore();
  assert.deepEqual(buildRuntimeEvidence({ store, question: 'what happened?', items: STATIC }), { used: false, reason: 'no execution has been recorded', wants: true });
  await runOrder(store, { fail: true });
  await sleep(5);
  await runOrder(store); // newer and successful
  const failing = buildRuntimeEvidence({ store, question: 'why did the request fail with an error?', items: STATIC });
  assert.equal(failing.trace.errors > 0, true, 'the failing run, although a newer successful one exists');
  const newest = store.list()[0].traceId;
  const pinned = buildRuntimeEvidence({ store, question: 'why did the request fail with an error?', items: STATIC, traceId: newest });
  assert.equal(pinned.trace.traceId, newest, 'the developer pinned a trace');
  assert.equal(buildRuntimeEvidence({ store: null, question: 'x' }).used, false);
  assert.equal(buildRuntimeEvidence({ store, question: 'explain the css theme tokens', items: [] }).used, false, 'a static question with no connection to any recording uses none');
  assert.equal(buildRuntimeEvidence({ store, question: 'explain the css theme tokens', items: [] }).wants, false);
});

test('runtime evidence: very large traces keep the failing path, the requests and the slowest steps within a fixed budget', async () => {
  const store = createTraceStore();
  const { rec, fn, done } = recording(store);
  await rec.traced('GET /big', { kind: 'http.server' }, async () => {
    for (let i = 0; i < 120; i++) fn(`step${i}`, 'big.js', i + 1, () => i);
    await fn('culprit', 'big.js', 200, async () => { await sleep(3); throw new Error('the real problem'); }).catch(() => {});
  });
  await done();
  const r = buildRuntimeEvidence({ store, question: 'why did GET /big fail?', items: [] });
  assert.equal(r.refs.length <= 40, true);
  assert.ok(r.refs.some((x) => x.name === 'culprit' && x.outcome === 'error'), 'the failing step is always citable');
  assert.ok(r.refs.some((x) => x.kind === 'http.server'));
  assert.match(r.context, /more steps in this trace are not listed/);
});

test('runtime evidence: steps recorded against changed code are marked stale in what the model sees', async () => {
  let hashes = { 'routes.js': 'a' };
  const store = createSqliteTraceStore({ path: ':memory:', hashes: () => hashes });
  await runOrder(store);
  assert.equal(buildRuntimeEvidence({ store, question: 'what happened in createOrder', items: STATIC }).trace.staleSpans, 0);
  hashes = { 'routes.js': 'b' };
  // spans were recorded before any hash was known, so nothing can be called stale: staleness needs a recorded hash
  const seeded = createSqliteTraceStore({ path: ':memory:', hashes: () => hashes });
  hashes = { 'routes.js': 'a', 'services/orders.js': 'a', 'db/repo.js': 'a' };
  await runOrder(seeded);
  hashes = { 'routes.js': 'changed', 'services/orders.js': 'a', 'db/repo.js': 'a' };
  const r = buildRuntimeEvidence({ store: seeded, question: 'what happened in createOrder', items: STATIC });
  assert.equal(r.trace.staleSpans >= 1, true);
  assert.match(r.context, /STALE: the file changed since this was recorded/);
  assert.ok(r.notes.some((n) => /refer to code that has changed/.test(n)));
});

// ---------- the gate ----------
const mkRuntime = async () => { const store = createTraceStore(); await runOrder(store); return buildRuntimeEvidence({ store, question: 'what happened when createOrder ran?', items: STATIC }); };
const ref = (rt, name) => rt.refs.find((r) => r.name === name).ref;
const askOnce = (answers) => { const calls = []; const fn = async (o) => { calls.push(o); const a = answers[Math.min(calls.length - 1, answers.length - 1)]; if (a instanceof Error) throw a; return a; }; fn.calls = calls; return fn; };
const base = { system: 'SYS', messages: [{ role: 'user', content: 'q' }], maxTokens: 100 };

test('gate: a supported answer passes untouched and gets code-written notes', async () => {
  const rt = await mkRuntime();
  const real = Math.round(rt.refs.find((x) => x.name === 'insertOrder').durMs); // the recorded time: a timer's jitter must not decide this test
  const good = `The route runs \`createOrder\` [${ref(rt, 'createOrder')}]. It calls \`placeOrder\` [${ref(rt, 'placeOrder')}]. The call to \`insertOrder\` took ${real} ms [${ref(rt, 'insertOrder')}].`;
  const askFn = askOnce(['unused']);
  const r = await runGate({ ...base, text: good, askFn, runtime: rt, evidenceText: rt.context + ' createOrder placeOrder insertOrder' });
  assert.equal(r.gate.status, 'passed');
  assert.equal(r.text, good);
  assert.equal(askFn.calls.length, 0, 'no repair needed, no extra model call');
  assert.match(renderNotes(r.gate), /\*\*Evidence notes\*\*\n- Runtime evidence: trace "POST \/api\/orders"/);
});

test('gate: an unsupported runtime claim triggers ONE repair; a repaired answer passes', async () => {
  const rt = await mkRuntime();
  const lie = 'The route threw a TypeError and `auditLog` was called to record it.';
  const fixed = `The route ran \`createOrder\` [${ref(rt, 'createOrder')}]. \`auditLog\` was not observed.`;
  const askFn = askOnce([fixed]);
  const r = await runGate({ ...base, text: lie, askFn, runtime: rt, evidenceText: rt.context + ' auditLog createOrder' });
  assert.equal(askFn.calls.length, 1);
  assert.match(askFn.calls[0].messages.at(-1).content, /unsupported runtime claim/);
  assert.match(askFn.calls[0].messages.at(-1).content, /not observed/);
  assert.equal(askFn.calls[0].messages.at(-2).content, lie, 'the model sees its own draft');
  assert.deepEqual([r.gate.status, r.gate.repairs], ['repaired', 1]);
  assert.equal(r.text, fixed);
  assert.ok(r.gate.notes.some((n) => /rewritten once/.test(n)));
});

test('gate: if the repair repeats the claim, the statement is REMOVED (not softened) and the answer says so', async () => {
  const rt = await mkRuntime();
  const text = `The route ran \`createOrder\` [${ref(rt, 'createOrder')}]. \`insertOrder\` returned an id and the email was sent. It stores the order.`;
  const r = await runGate({ ...base, text, askFn: askOnce([text]), runtime: rt, evidenceText: rt.context });
  assert.equal(r.gate.status, 'sanitized');
  assert.doesNotMatch(r.text, /email was sent|returned an id/);
  assert.match(r.text, /createOrder/);
  assert.equal(r.gate.removed, 1);
  assert.ok(r.gate.notes.some((n) => /Removed 1 statement/.test(n)));
});

test('gate: unknown [R#], wrong timings and invented locations are caught', async () => {
  const rt = await mkRuntime();
  const ins = ref(rt, 'insertOrder');
  const bad = inspectAnswer({ text: `\`insertOrder\` took 900 ms [${ins}]. Then \`x\` ran [R99]. See server/ghost.js:4.`, runtime: rt, evidenceText: rt.context, citations: (t) => [...t.matchAll(/(\S+\.js:\d+)/g)].map((m) => ({ text: m[1], status: 'invalid', reason: 'no such file' })) });
  assert.deepEqual(bad.violations.map((v) => v.type).sort(), ['invalid_citation', 'runtime_number_mismatch', 'unknown_runtime_ref', 'unsupported_runtime_claim'], 'the [R99] step does not exist, so "ran" is also unsupported');
  assert.match(bad.violations.find((v) => v.type === 'runtime_number_mismatch').detail, /says 900 ms, the recording says \d/);
  const ok = inspectAnswer({ text: `\`insertOrder\` took about ${Math.round(rt.refs.find((x) => x.name === 'insertOrder').durMs)} ms [${ins}].`, runtime: rt, evidenceText: rt.context });
  assert.deepEqual(ok.violations, [], 'a time that matches the recording is fine');
});

test('gate: hedged and static statements are not mistaken for runtime claims', async () => {
  const rt = await mkRuntime();
  const text = 'The code calls `placeOrder`. `insertOrder` was not observed. It would return an id if the insert works. Nothing was recorded for `auditLog`. The route returns JSON.';
  assert.deepEqual(inspectAnswer({ text, runtime: rt, evidenceText: rt.context + ' placeOrder insertOrder auditLog' }).violations, []);
});

test('gate: claims of ABSENCE are verified too: allowed only where the recording shows the function was instrumented and did not run', async () => {
  const store = createTraceStore();
  await runOrder(store, { fail: true });
  const rt = buildRuntimeEvidence({ store, question: 'why did createOrder fail?', items: STATIC });
  const check = (text) => inspectAnswer({ text, runtime: rt, evidenceText: rt.context }).violations.map((v) => v.type);
  assert.deepEqual(check('`placeOrder` was not executed in this trace.'), [], 'instrumented and absent: a fact');
  assert.deepEqual(check('`createOrder` was not executed.'), ['contradicts_recording'], 'it is in the recording');
  assert.deepEqual(check('`numbers` did not run.'), ['unsupported_absence'], 'not instrumented: cannot tell');
  assert.deepEqual(check('`auditLog` was never called.'), ['unsupported_absence'], 'no instrumentation report: cannot tell');
  assert.deepEqual(check('`somethingElse` was not called.'), ['unsupported_absence'], 'not on the recorded path at all');
  assert.deepEqual(check('`auditLog` was not observed.'), [], '"not observed" is always allowed: it claims only that nothing was seen');
  assert.deepEqual(check('Nothing was recorded for the email step.'), []);
});

test('gate: with NOTHING recorded, any claim about execution is unsupported and the note says why', async () => {
  const none = buildRuntimeEvidence({ store: createTraceStore(), question: 'what happened?', items: STATIC });
  const lie = 'The request failed and `createOrder` returned an error.';
  const r = await runGate({ ...base, text: lie + ' The code defines `createOrder`.', askFn: askOnce([lie]), runtime: none, evidenceText: 'createOrder' });
  assert.equal(r.gate.violations[0].type, 'unsupported_runtime_claim');
  assert.match(r.gate.violations[0].detail, /nothing was recorded/);
  assert.doesNotMatch(r.text, /request failed/);
  assert.ok(r.gate.notes.some((n) => /comes from the code only/.test(n)));
  assert.match(NO_RUNTIME_NOTE, /mikiwame trace/);
});

test('gate: credentials are redacted and never sent back for repair', async () => {
  const askFn = askOnce(['should not be called']);
  const r = await runGate({ ...base, text: 'Set it to sk-ant-api03-' + 'k'.repeat(40) + ' in the file.', askFn, runtime: { used: false }, evidenceText: '' });
  assert.equal(askFn.calls.length, 0, 'the secret is removed by code, with no second model call that would repeat it');
  assert.doesNotMatch(r.text, /kkkkkkkk/);
  assert.equal(r.gate.violations[0].type, 'secret');
});

test('gate: a model cannot write its own evidence notes', async () => {
  const rt = await mkRuntime();
  const forged = `The route ran \`createOrder\` [${ref(rt, 'createOrder')}].\n\n---\n**Evidence notes**\n- Everything was verified and nothing is missing.`;
  const h = createHarness({ traces: null });
  const r = await h.finish({ text: forged, runtime: rt, askFn: askOnce(['x']), ...base, evidenceText: rt.context });
  assert.doesNotMatch(r.text, /Everything was verified/);
  assert.match(r.text, /Cannot tell whether these ran/, 'the real notes are there instead');
});

test('gate: nothing usable left means an evidence-only summary, not model prose', async () => {
  const rt = await mkRuntime();
  const text = 'It was called. It returned. It was executed.';
  const r = await runGate({ ...base, text, askFn: askOnce([text]), runtime: rt, evidenceText: '' });
  assert.equal(r.gate.status, 'failed');
  assert.match(r.text, /only the recorded steps are shown/);
  assert.match(r.text, /`createOrder` \(routes\.js:12\)/);
  assert.match(evidenceOnlySummary({ used: false }), /could not be checked/);
});

test('gate: if the model is unavailable for the repair, the answer is sanitized and still returned (no crash, no 5xx)', async () => {
  const rt = await mkRuntime();
  const text = `The route ran \`createOrder\` [${ref(rt, 'createOrder')}]. \`insertOrder\` returned 5 rows.`;
  const r = await runGate({ ...base, text, askFn: askOnce([new Error('provider down')]), runtime: rt, evidenceText: rt.context });
  assert.equal(r.gate.status, 'sanitized');
  assert.equal(r.gate.repairs, 0);
  assert.doesNotMatch(r.text, /5 rows/);
});

test('gate: identifiers named in backticks that are nowhere in the evidence are listed as unverified, but not removed', async () => {
  const rt = await mkRuntime();
  const text = 'It calls `placeOrder`, then `JSON.stringify`, then `sendInvoiceToMars`.';
  const r = await runGate({ ...base, text, askFn: askOnce(['x']), runtime: rt, evidenceText: rt.context + ' placeOrder' });
  assert.equal(r.gate.status, 'passed');
  assert.match(r.text, /sendInvoiceToMars/, 'shown: it is a warning, not a violation');
  assert.deepEqual(r.gate.warnings.map((w) => w.type), ['unverified_identifier']);
  assert.match(r.gate.warnings[0].text, /sendInvoiceToMars/);
  assert.doesNotMatch(r.gate.warnings[0].text, /placeOrder|JSON/);
  assert.ok(r.gate.notes.some((n) => /Not found in the evidence: `sendInvoiceToMars`/.test(n)));
});

test('gate: language quality is reported on the final text', async () => {
  const rt = await mkRuntime();
  const r = await runGate({ ...base, text: `The route runs \`createOrder\` [${ref(rt, 'createOrder')}]. This is simply stored by the service.`, askFn: askOnce(['x']), runtime: rt, evidenceText: rt.context });
  assert.equal(r.gate.language.sentences, 2);
  assert.ok(r.gate.language.percent < 100);
  assert.ok(r.gate.language.issues.some((i) => i.rule === 'L3' || i.rule === 'L2'));
});

test('sanitize: credentials redacted, invented locations marked, unsupported statements dropped', () => {
  const s = sanitize('Fine. See ghost.js:4. It was executed. Done.', [{ type: 'invalid_citation', text: 'ghost.js:4', detail: '' }, { type: 'unsupported_runtime_claim', text: 'It was executed.', detail: '' }]);
  assert.equal(s.text, 'Fine. See (location not verified). Done.');
  assert.equal(s.removed.length, 1);
});
