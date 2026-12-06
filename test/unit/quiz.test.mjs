import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseQuizCommand, isQuizRequest, quizTurn } from '../../src/quiz.js';
import { runQuiz } from '../../cli/explain.js';
import { parseIntent } from '../../src/nav.js';

const cli = join(import.meta.dirname, '../../cli/explain.js');
const sink = () => { const s = new Writable({ write(c, _e, cb) { s.text += c; cb(); } }); s.text = ''; return s; };

test('parseQuizCommand and isQuizRequest', () => {
  assert.equal(parseQuizCommand('Hint?'), 'hint');
  assert.equal(parseQuizCommand("I don't know"), 'skip');
  assert.equal(parseQuizCommand('stop quiz'), 'quit');
  assert.equal(parseQuizCommand('it stops the loop when x is 0'), null);
  assert.ok(isQuizRequest('Quiz me on this page'));
  assert.ok(isQuizRequest('explain it back'));
  assert.ok(!isQuizRequest('what is a quiz?'));
  assert.equal(parseIntent('quiz me'), null, 'not mistaken for navigation');
});

test('quizTurn: hints do not advance, the last answer asks for a score', () => {
  const h = quizTurn({ index: 2, total: 3, input: 'hint' });
  assert.deepEqual([h.advance, h.done], [false, false]);
  assert.match(h.message, /hint for question 2/);
  const a = quizTurn({ index: 1, total: 3, input: 'it adds numbers' });
  assert.match(a.message, /<answer>\nit adds numbers\n<\/answer>/);
  assert.match(a.message, /ask question 2 of 3/);
  const s = quizTurn({ index: 3, total: 3, input: 'skip' });
  assert.ok(s.done);
  assert.match(s.message, /I don't know/);
  assert.match(s.message, /score out of 3/);
});

test('runQuiz: asks, grades, handles hint and blank lines, stops after the last answer', async () => {
  const seen = [];
  const askFn = async (messages) => { seen.push(messages.at(-1).content); return `reply ${seen.length}`; };
  const out = sink();
  const msgs = await runQuiz({ askFn, firstMessage: 'START', total: 2, input: Readable.from(['first answer\n', '\n', 'hint\n', 'second answer\n', 'never read\n']), output: out });
  assert.equal(seen.length, 4); // question 1, grade+question 2, hint, grade+summary
  assert.equal(seen[0], 'START');
  assert.match(seen[1], /question 1:\n<answer>\nfirst answer/);
  assert.match(seen[2], /hint for question 2/);
  assert.match(seen[3], /question 2:[\s\S]*last question/);
  assert.equal(msgs.length, 8);
  assert.match(out.text, /reply 4/);
});

test('runQuiz: quit and end of input stop early', async () => {
  let calls = 0;
  const askFn = async () => `q${++calls}`;
  await runQuiz({ askFn, firstMessage: 'S', total: 5, input: Readable.from(['quit\n']), output: sink() });
  assert.equal(calls, 1);
  const out = sink();
  await runQuiz({ askFn, firstMessage: 'S', total: 5, input: Readable.from([]), output: out });
  assert.match(out.text, /no more input/);
});

test('CLI --quiz --dry-run puts the code in the system prompt; bad flags are rejected', () => {
  const d = mkdtempSync(join(tmpdir(), 'eib-'));
  writeFileSync(join(d, 'sum.js'), 'export const sum = (a, b) => a + b;\n');
  const out = execFileSync('node', [cli, join(d, 'sum.js'), '--quiz', '--questions', '4', '-q', 'arrow functions', '--dry-run'], { encoding: 'utf8' });
  const [system, user] = out.split('\nUSER:\n');
  assert.match(system, /<main_file path="[^"]*sum\.js">\n\s+1\s+export const sum/);
  assert.match(system, /ONE question per turn/);
  assert.match(user, /Ask question 1 of 4/);
  assert.match(user, /Focus the questions on: arrow functions/);
  assert.throws(() => execFileSync('node', [cli, '--stdin', '--quiz'], { input: 'x', stdio: 'pipe' }), /--quiz needs a file/);
  assert.throws(() => execFileSync('node', [cli, join(d, 'sum.js'), '--quiz', '--questions', '0', '--dry-run'], { stdio: 'pipe' }), /--questions must be/);
});
