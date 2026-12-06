// Minimal, safe Markdown -> DOM. Builds nodes with textContent only, so model output can never inject HTML.
// Supports: headings, paragraphs, - / 1. lists, ``` code blocks, `code`, **bold**, *italic*.

function inline(doc, parent, text) {
  for (const part of String(text).split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![\w*])\*[^*\n]+\*(?![\w*]))/)) {
    if (!part) continue;
    let el;
    if (/^`[^`]+`$/.test(part)) { el = doc.createElement('code'); el.textContent = part.slice(1, -1); }
    else if (/^\*\*[^*]+\*\*$/.test(part)) { el = doc.createElement('strong'); el.textContent = part.slice(2, -2); }
    else if (/^\*[^*]+\*$/.test(part)) { el = doc.createElement('em'); el.textContent = part.slice(1, -1); }
    else el = doc.createTextNode(part);
    parent.append(el);
  }
}

export function renderMarkdown(text, doc = document) {
  const frag = doc.createDocumentFragment();
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let para = null;
  let list = null;
  const endBlocks = () => { para = null; list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```(\w*)/);
    if (fence) {
      endBlocks();
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      const pre = doc.createElement('pre');
      const c = doc.createElement('code');
      if (fence[1]) c.dataset.lang = fence[1];
      c.textContent = code.join('\n');
      pre.append(c);
      frag.append(pre);
      continue;
    }
    if (!line.trim()) { endBlocks(); continue; }
    const h = line.match(/^\s*#{1,6}\s+(.*)/);
    if (h) {
      endBlocks();
      const el = doc.createElement('p');
      el.className = 'md-h';
      const s = doc.createElement('strong');
      inline(doc, s, h[1].replace(/\*\*/g, ''));
      el.append(s);
      frag.append(el);
      continue;
    }
    const li = line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)/);
    if (li) {
      const tag = li[1] ? 'ul' : 'ol';
      if (!list || list.tagName.toLowerCase() !== tag) {
        para = null;
        list = doc.createElement(tag);
        if (li[2] && li[2] !== '1') list.start = Number(li[2]);
        frag.append(list);
      }
      const item = doc.createElement('li');
      inline(doc, item, li[3]);
      list.append(item);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) { // continuation of a list item
      list.lastChild.append(doc.createTextNode(' '));
      inline(doc, list.lastChild, line.trim());
      continue;
    }
    list = null;
    if (!para) { para = doc.createElement('p'); frag.append(para); }
    else para.append(doc.createElement('br'));
    inline(doc, para, line);
  }
  return frag;
}
