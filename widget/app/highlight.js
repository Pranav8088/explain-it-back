// Light syntax tinting for the source viewer: keywords, strings, comments, numbers. No library; the result is DOM
// nodes built with textContent, so source text can never become markup.
const KEYWORDS = new Set('async await break case catch class const continue default delete do else export extends finally for from function if import in instanceof let new null of return static super switch this throw true false try typeof undefined var void while with yield def elif lambda None True False self pass raise except print public private protected final interface enum void int string bool string'.split(' '));
const TOKEN = /(\/\/.*|#.*|\/\*.*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d[\d_.]*\b)|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)/g;

/** @param {string} line one line of source @returns {DocumentFragment} */
export function highlightLine(line, { hash = false } = {}) {
  const frag = document.createDocumentFragment();
  let last = 0;
  const push = (text, cls) => {
    if (!text) return;
    if (!cls) { frag.append(document.createTextNode(text)); return; }
    const s = document.createElement('span'); s.className = cls; s.textContent = text; frag.append(s);
  };
  for (const m of line.matchAll(TOKEN)) {
    if (m[1] && m[1][0] === '#' && !hash) continue;
    push(line.slice(last, m.index));
    if (m[1]) push(m[0], 'hl-c');
    else if (m[2]) push(m[0], 'hl-s');
    else if (m[3]) push(m[0], 'hl-n');
    else if (m[4]) push(m[0], KEYWORDS.has(m[0]) ? 'hl-k' : 'hl-f');
    else push(m[0], KEYWORDS.has(m[0]) ? 'hl-k' : null);
    last = m.index + m[0].length;
  }
  push(line.slice(last));
  return frag;
}
