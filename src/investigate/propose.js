// The one model request of the fix flow: "given this evidence, propose exact text replacements".
// The model's answer is only ever a PROPOSAL: it is parsed, checked against the real files (the text to replace must
// exist exactly once), shown as a diff, and applied only after the developer confirms.

export const PROPOSE_SYSTEM = `You propose small, safe code fixes for a developer. You are given evidence from a recorded run and source excerpts.
Rules:
- Use ONLY the excerpts and evidence given. If they are not enough to fix the problem, return {"rationale":"<what is missing>","edits":[]}.
- Change as little as possible. Do not refactor, rename or reformat.
- Each edit replaces an exact piece of existing text. "find" must be copied character for character from an excerpt and must be long enough to occur once in the file.
- Never write secrets, keys or passwords. Never edit lock files, .env files or files that were not shown.
- Reply with ONE JSON object and nothing else: {"rationale":"<why this fixes it, in two sentences or fewer>","edits":[{"file":"<path as shown>","find":"<exact text>","replace":"<new text>"}]}`;

/** @param {{problem?: string, analysis?: object, windows: {file: string, startLine: number, text: string}[]}} o */
export function buildProposalMessages({ problem, analysis, windows }) {
  const parts = [];
  if (problem) parts.push(`Problem described by the developer:\n${String(problem).slice(0, 2000)}`);
  if (analysis?.suspects?.length) {
    parts.push('Evidence from the recorded run (observed unless marked inferred):');
    parts.push(`${analysis.observed.spans} steps ran, ${analysis.observed.failedSpans} failed.${analysis.observed.httpStatus != null ? ` HTTP status ${analysis.observed.httpStatus}.` : ''}`);
    for (const s of analysis.suspects.slice(0, 4)) parts.push(`- ${s.name} ${s.file ? `${s.file}:${s.line ?? '?'}` : ''} (${s.role}): ${s.reasons.join(' ')}`);
  }
  for (const w of windows) parts.push(`Excerpt of ${w.file} (starting at line ${w.startLine}):\n\`\`\`\n${w.text}\n\`\`\``);
  parts.push('Return the JSON object now.');
  return [{ role: 'user', content: parts.join('\n\n') }];
}
