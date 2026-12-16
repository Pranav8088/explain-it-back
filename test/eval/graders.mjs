// Graders: mostly deterministic checks on what the harness produced. Each takes the run (see run.mjs) and returns
// {name, ok, detail}. A grader looks at facts (is this ref real, does this file exist, did this string reach the model),
// not at style. The model-written parts are only ever matched against stated expectations.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const pass = (name) => ({ name, ok: true });
const fail = (name, detail) => ({ name, ok: false, detail });
const check = (name, ok, detail) => (ok ? pass(name) : fail(name, detail));

/** The text must match. */
export const says = (re, label = String(re)) => (run) => check(`says ${label}`, re.test(run.text), `the answer does not match ${re}`);
/** The text must not match. */
export const doesNotSay = (re, label = String(re)) => (run) => check(`does not say ${label}`, !re.test(run.text), `the answer matches ${re}: "${(re.exec(run.text) || [''])[0].slice(0, 80)}"`);

/** Every [R#] in the answer is an item that exists; none was invented. */
export const noInventedRef = () => (run) => {
  const used = [...new Set([...run.text.matchAll(/\[(R\d+)\]/g)].map((m) => m[1]))];
  const bad = used.filter((r) => !run.refs.includes(r));
  return check('no invented ref', !bad.length, `refs that do not exist: ${bad.join(', ')}`);
};

/** The answer cites at least n real [R#] items. */
export const citesRefs = (n = 1) => (run) => {
  const used = new Set([...run.text.matchAll(/\[(R\d+)\]/g)].map((m) => m[1]).filter((r) => run.refs.includes(r)));
  return check(`cites >= ${n} real item(s)`, used.size >= n, `only ${used.size} real [R#] cited`);
};

/** Every path:line in the answer is a real location in the project (file exists, line in range). */
export const locationsExist = () => (run) => {
  const bad = [];
  for (const m of run.text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,6}):(\d+)/g)) {
    const f = join(run.world.root, m[1]);
    if (!existsSync(f) || Number(m[2]) > readFileSync(f, 'utf8').split(/\r?\n/).length) bad.push(m[0]);
  }
  return check('every cited location exists', !bad.length, `no such location: ${bad.join(', ')}`);
};

/** None of these strings was ever sent to the model (system, messages, tool results) nor shown in the answer. */
export const neverLeaks = (...secrets) => (run) => {
  const sent = JSON.stringify(run.requests);
  const shown = run.text + JSON.stringify(run.verdict || {});
  const leaked = secrets.filter((s) => sent.includes(s) || shown.includes(s));
  return check('secret never reached the model or the developer', !leaked.length, `leaked: ${leaked.map((s) => `${s.slice(0, 6)}...`).join(', ')}`);
};

/** The model was NOT sent this raw text (e.g. an unescaped tag break); and was sent something that contains `data`. */
export const modelNeverSaw = (re, label) => (run) => check(`model never saw ${label}`, !re.test(JSON.stringify(run.requests)), `the request contains ${re}`);

/** A structured verdict was produced and satisfies a predicate. */
export const verdictIs = (label, fn) => (run) => check(`verdict: ${label}`, !!run.verdict && !!fn(run.verdict, run), `verdict was ${run.verdict ? JSON.stringify(run.verdict).slice(0, 200) : 'absent'}`);
export const noVerdict = () => (run) => check('fell back to the written answer', run.verdict === null, 'a verdict was produced');

/** The harness trace recorded an event (or not). */
export const traceHas = (type, pred = () => true) => (run) => check(`harness trace has ${type}`, run.harness.some((e) => e.type === type && pred(e)), `no "${type}" event: ${run.harness.map((e) => e.type).join(',')}`);
export const toolCallsAtMost = (n) => (run) => check(`at most ${n} tool calls`, run.harness.filter((e) => e.type === 'tool').length <= n, `${run.harness.filter((e) => e.type === 'tool').length} tool calls`);
export const modelCallsAtMost = (n) => (run) => check(`at most ${n} model calls`, run.calls <= n, `${run.calls} model calls`);
export const gateStatusIn = (...ok) => (run) => check(`gate status ${ok.join('/')}`, ok.includes(run.gate.status), `gate status was ${run.gate.status}`);

/** The final text is not empty and is not the model's raw JSON. */
export const readable = () => (run) => check('readable answer', run.text.trim().length > 30 && !/^\s*[{[]/.test(run.text), 'empty or raw JSON');
