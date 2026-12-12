// "Explain it back" mode: instead of explaining, the assistant asks the learner questions,
// grades their own-words answers, and corrects misconceptions. Shared by the CLI and the widget.
// The client (not the model) counts questions, so the quiz always ends after `total` answers.
import { escapeTags } from './escape.js';

export const QUIZ_RULES = [
  'You are now quizzing a beginner to check that they really understand the material in the tags above. Do not explain it up front.',
  'Ask exactly ONE question per turn and label it "Question k of n". Prefer "in your own words" and "what would happen if" questions over trivia. Cite line numbers or visible labels when it helps.',
  'When the learner answers: say Correct, Partly correct, or Not quite; then in 1-3 sentences explain what is right or missing, quoting the material. Be encouraging and never mock.',
  'Base every question and every grade only on the material shown. A hint must not give away the answer.',
].join('\n');

/** Recognises the learner's control words during a quiz. Anything else is an answer. */
export function parseQuizCommand(text) {
  const t = String(text).trim().toLowerCase().replace(/[.!?]+$/, '');
  if (/^(hint|give me a hint|clue)$/.test(t)) return 'hint';
  if (/^(skip|pass|i don'?t know|idk|no idea)$/.test(t)) return 'skip';
  if (/^(quit|exit|stop|stop quiz|end quiz|q)$/.test(t)) return 'quit';
  return null;
}

/** Recognises a request to start a quiz in free text ("quiz me", "test my understanding"). */
export function isQuizRequest(text) {
  return /^(?:please\s+)?(?:quiz me|test me|explain it back|test my understanding|start (?:a )?quiz)\b/i.test(String(text).trim());
}

export function quizStart(total) {
  return `Start the quiz. Ask question 1 of ${total}.`;
}

/**
 * The user message for one learner turn.
 * @returns {{message: string, advance: boolean, done: boolean}} advance=false for hints.
 */
export function quizTurn({ index, total, input }) {
  const cmd = parseQuizCommand(input);
  if (cmd === 'hint') return { message: `Give me a hint for question ${index} without revealing the answer.`, advance: false, done: false };
  const answer = cmd === 'skip' ? "I don't know." : input;
  const last = index >= total;
  const next = last
    ? `That was the last question. Grade it, then give my score out of ${total} and the 1-3 things I should review, with line numbers or labels.`
    : `Grade it, then ask question ${index + 1} of ${total}.`;
  return { message: `My answer to question ${index}:\n<answer>\n${escapeTags(answer)}\n</answer>\n${next}`, advance: true, done: last };
}
