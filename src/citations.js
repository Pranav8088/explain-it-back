// Checks the `path:line` locations a model wrote in an answer built from the JSON code index (the path that does not
// use the knowledge engine). Same validator and the same statuses as the knowledge engine (src/knowledge/validate.js):
//   valid             the location is inside code or a doc that was shown to the model
//   outside_evidence  a real location in the repo, but not part of what the model was shown
//   invalid           no such file in the index, or the line does not exist
// Nothing here trusts the model: an answer's own claims about its sources are never used.
import { validateAnswer } from './knowledge/validate.js';

/** Line counts per file from the JSON index, in the shape validateAnswer expects of a code store. */
function indexStore(index) {
  const lines = new Map();
  for (const f of index.files || []) lines.set(f.path, f.lines);
  for (const d of index.docs || []) {
    const end = d.line + String(d.text || '').split('\n').length - 1;
    if ((lines.get(d.file) || 0) < end) lines.set(d.file, end); // a lower bound for docs: chunks may be clipped
  }
  return {
    file(path) {
      const p = String(path).replace(/^\.\//, '');
      if (lines.has(p)) return { path: p, lines: lines.get(p) };
      const matches = [...lines.keys()].filter((k) => k.endsWith('/' + p));
      return matches.length === 1 ? { path: matches[0], lines: lines.get(matches[0]) } : null; // ambiguous short paths are not guessed
    },
  };
}

/**
 * @param {object} index  the JSON code index
 * @param {{file:string,start:number,end:number,kind:string}[]} shown  ranges placed in the prompt (retrieveForDev().shown)
 * @param {string} text   the model's answer
 * @returns {{status:'valid'|'partial'|'invalid'|'none', total:number, valid:number, outside:number, invalid:number,
 *            list:{text:string,file:string,line:number,status:string,reason:string|null}[]}}
 */
export function checkCitations(index, shown, text) {
  const pkg = {
    items: shown.filter((s) => s.kind !== 'doc').map((s, i) => ({ ref: `E${i + 1}`, file: s.file, start: s.start, end: s.end })),
    docs: shown.filter((s) => s.kind === 'doc').map((s, i) => ({ ref: `D${i + 1}`, file: s.file, start: s.start, end: s.end })),
  };
  const v = validateAnswer(pkg, text, indexStore(index));
  // Evidence ids ([E1]) are a knowledge-engine convention; on this path only real locations count.
  const list = v.citations.filter((c) => c.kind === 'path').map((c) => ({ text: c.text, file: c.file, line: c.line, status: c.status, reason: c.reason ?? null }));
  const n = (s) => list.filter((c) => c.status === s).length;
  const status = !list.length ? 'none' : n('valid') === list.length ? 'valid' : n('invalid') === list.length ? 'invalid' : 'partial';
  return { status, total: list.length, valid: n('valid'), outside: n('outside_evidence'), invalid: n('invalid'), list };
}
