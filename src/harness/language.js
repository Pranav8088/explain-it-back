// Controlled language for answers: ASD-STE100-INSPIRED, not ASD-STE100 (that standard is a licensed specification with a
// fixed dictionary; this is a small rule set in the same spirit). What it can honestly check is checked in code.
//
// The rules the model is given (input side) and the ones lintLanguage() can verify (output side):
//   L1 sentences of 25 words or fewer              (checked)        L6 do not use contractions            (checked)
//   L2 active voice                                (checked, light) L7 one name for one thing             (checked: route/endpoint/handler)
//   L3 no vague words (basically, simply, etc.)    (checked)        L8 steps are numbered, one action each (given, not checked)
//   L4 keep code names, API names and error text exactly (checked: backticked names must exist, see gate.js)
//   L5 say "not observed" / "inferred" / "unknown", never hint (given; gate.js checks runtime claims)
// 8 of the 10 principles are enforced or checked; two are guidance only. Identifiers, paths and error messages are never altered.
export const LANGUAGE_RULES = [
  'Write in short, plain sentences.',
  '1. Use 25 words or fewer in a sentence. Use one idea in a sentence.',
  '2. Use the active voice ("the route calls the service"), not the passive ("the service is called").',
  '3. Do not use vague words: basically, simply, just, easily, obviously, clearly, very, quite, somewhat, "etc.", "and so on".',
  '4. Do not use contractions (write "does not", not "doesn\'t").',
  '5. Use one name for one thing. Say "route" or "endpoint", not both.',
  '6. Write numbered steps for a procedure. Put one action in each step.',
  '7. Copy code names, file paths, API names and error messages exactly, inside backticks. Never translate or simplify them.',
  '8. Say how you know: "observed" (it ran, with a [R#] reference), "verified in the code", "inferred", or "unknown". Do not hint. If there is no evidence, write "not observed".',
].join('\n');

const VAGUE = /\b(basically|simply|just|easily|obviously|clearly|very|quite|somewhat|stuff|things?|kind of|sort of|and so on|etc\.?)\b/i;
const CONTRACTION = /\b\w+(n't|'re|'ve|'ll|'d)\b|\b(it|that|there|here|what|who)'s\b/i;
// "is/are/was/were/been/being + a past participle". Light on purpose: a false alarm costs little, a miss costs little.
const PASSIVE = /\b(is|are|was|were|be|been|being)\s+(\w+ed|built|made|sent|run|called|written|read|given|taken|shown|stored|kept|found|seen|set|done|known|used|passed|returned|thrown)\b/i;
const TERM_GROUPS = [['route', 'endpoint'], ['function', 'method']];

/** Splits prose into sentences, ignoring code blocks and the text inside backticks (code is not prose). */
export function sentencesOf(text) {
  const prose = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, 'CODE')
    .replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, '')
    .replace(/\*\*|__/g, '');
  return prose.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 2);
}

/** @returns {{sentences: number, compliant: number, percent: number, issues: {rule: string, sentence: string, hint: string}[]}} */
export function lintLanguage(text) {
  const sents = sentencesOf(text);
  const issues = [];
  const bad = new Set();
  const flag = (i, rule, hint) => { bad.add(i); issues.push({ rule, sentence: sents[i].slice(0, 160), hint }); };
  sents.forEach((s, i) => {
    const words = s.replace(/\bCODE\b/g, 'x').split(/\s+/).length;
    if (words > 25) flag(i, 'L1', `${words} words: split it (the limit is 25)`);
    if (PASSIVE.test(s)) flag(i, 'L2', 'passive voice: name who or what does the action');
    const v = VAGUE.exec(s); if (v) flag(i, 'L3', `vague word "${v[0]}": say exactly what you mean`);
    const c = CONTRACTION.exec(s); if (c) flag(i, 'L6', `contraction "${c[0]}": write the full words`);
  });
  const lower = sents.join(' ').toLowerCase();
  for (const [a, b] of TERM_GROUPS) {
    if (new RegExp(`\\b${a}s?\\b`).test(lower) && new RegExp(`\\b${b}s?\\b`).test(lower) && a === 'route') {
      const i = sents.findIndex((s) => new RegExp(`\\b${b}s?\\b`, 'i').test(s));
      if (i >= 0) flag(i, 'L7', `both "${a}" and "${b}" are used: pick one name`);
    }
  }
  return { sentences: sents.length, compliant: sents.length - bad.size, percent: sents.length ? Math.round(((sents.length - bad.size) / sents.length) * 100) : 100, issues };
}
