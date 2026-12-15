// Evidence package -> prompt text, and the rules that tell the model to explain evidence, not invent it.
// Every piece of repository text goes through escapeTags/escapeAttr, so code or docs cannot forge prompt structure.
import { escapeAttr, escapeTags } from '../escape.js';

export const EVIDENCE_RULES = [
  'You are given an <evidence_package>: code items E1..En, documentation D1..Dn, a <flow> of relationships between them, a <coverage> report and known <gaps>. It was retrieved and checked by a deterministic engine; you only explain it.',
  'Ground every statement in the package. Cite as `path:line` (or [E3]). Do not cite files or lines that are not in the package.',
  'Answer the exact question asked, about THIS code: name the real functions, routes, files and tables from the package. Never give generic advice that would fit any codebase (e.g. "add error handling", "validate inputs") unless you point at the specific line where it is missing.',
  'Relationships are labelled. [verified] = read from the code, imports or a framework rule: state it as fact. [inferred] = likely but not proven: say "probably" / "appears to". [unresolved] / [ambiguous] = unknown: say so, never pick a candidate yourself.',
  'If a stage in <coverage> is missing or unresolved, or something is listed in <gaps>, say plainly what could not be found. Never fill a gap with a guess.',
  'An item shown as "outline" was found but its code was left out for space: mention it, do not describe its internals.',
].join('\n');

export const COMPACT_RULES = [
  'Explain ONLY the <evidence_package>. Cite `path:line`. [verified]=fact, [inferred]=say "probably", [unresolved]=say unknown.',
  'Answer the exact question with the real names from the package. No generic advice.',
  'Say what <gaps> and missing <coverage> stages mean. Never guess missing parts.',
].join('\n');

const attr = (k, v) => (v == null || v === '' ? '' : ` ${k}="${escapeAttr(v)}"`);

/** @param {'full'|'compact'} style  compact: shortest form, for small local models */
export function formatEvidence(pkg, { style = 'full' } = {}) {
  const out = [];
  out.push(`<evidence_package${attr('generation', pkg.generation)}${attr('intent', pkg.intent)}${attr('items', pkg.items.length)}${attr('budget_tokens', pkg.tokens?.budget)}>`);
  if (pkg.element) {
    const e = pkg.element;
    const summary = [
      e.tag ? `<${e.tag}>` : null,
      e.id ? `#${e.id}` : null,
      e.testId ? `[data-testid="${e.testId}"]` : null,
      e.role ? `role=${e.role}` : null,
      e.type ? `type=${e.type}` : null,
      e.ariaLabel ? `aria-label="${e.ariaLabel}"` : null,
      e.text ? `text="${e.text}"` : null,
      e.classes?.length ? `classes="${e.classes.join(' ')}"` : null,
      e.path?.length ? `hierarchy="${e.path.join(' < ')}"` : null,
      e.events?.length ? `inline_events="${e.events.join('; ')}"` : null,
      e.near?.length ? `near="${e.near.join(' | ')}"` : null,
      e.detached ? '(detached/re-rendered since selection)' : null,
    ].filter(Boolean).join(' ');
    if (summary) out.push(`<selected_element>${escapeTags(summary)}</selected_element>`);
  }
  if (pkg.located?.matches?.length) {
    out.push('<screen_element_found_in_code>');
    for (const m of pkg.located.matches.slice(0, style === 'compact' ? 2 : 6)) out.push(escapeTags(`${m.file}:${m.line}  ${m.how} "${m.text}"`));
    out.push('</screen_element_found_in_code>');
  }
  // Execution order: by the position of the item the hop starts from (E1 is the entry point).
  const pos = (ref) => (ref ? Number(ref.slice(1)) : 1e6);
  const flow = pkg.flow.filter((f) => f.type !== 'CONTAINS').sort((x, y) => pos(x.from) - pos(y.from) || pos(x.to) - pos(y.to));
  if (flow.length) {
    out.push('<flow>');
    for (const f of flow.slice(0, style === 'compact' ? 20 : 40)) {
      const from = f.from ? `${f.from} ${f.fromName}` : f.fromName;
      const to = f.status === 'resolved' ? (f.to ? `${f.to} ${f.toName}` : f.toName) : `"${f.toName}"`;
      const tag = f.status === 'ambiguous' ? `ambiguous: ${(f.candidates || []).length} candidates` : f.status === 'unresolved' ? 'unresolved' : `${f.label}: ${f.provenances?.join('+') || f.provenance}`;
      out.push(escapeTags(`${from} -${f.type}-> ${to} [${tag}]${f.at && style !== 'compact' ? ` at ${f.at}` : ''}`));
    }
    out.push('</flow>');
  }
  if (pkg.coverage) {
    out.push(`<coverage${attr('complete', pkg.coverage.complete ? 'yes' : 'no')}>`);
    for (const s of pkg.coverage.stages) {
      if (style === 'compact' && s.status === 'not_applicable') continue;
      const ev = s.evidence.map((id) => pkg.items.find((i) => i.id === id)?.ref).filter(Boolean);
      out.push(escapeTags(`${s.label}: ${s.status.replace('_', ' ')}${ev.length ? ` (${ev.join(', ')})` : ''}${s.note ? ` — ${s.note}` : ''}`));
    }
    out.push('</coverage>');
  }
  if (pkg.gaps.length) {
    out.push('<gaps>');
    for (const g of pkg.gaps.slice(0, style === 'compact' ? 6 : 15)) out.push(escapeTags(`- ${g.text}${g.at ? ` (${g.at})` : ''}`));
    out.push('</gaps>');
  }
  for (const p of pkg.priorAnswers || []) {
    out.push(`<prior_verified_answer${attr('question', p.question)}${attr('verified_at', p.verifiedAt)} evidence="unchanged since verification">`);
    out.push(escapeTags(p.text));
    out.push('</prior_verified_answer>');
  }
  for (const it of pkg.items) {
    const callsOut = pkg.flow.filter((f) => f.from === it.ref && f.type === 'CALLS' && f.status === 'resolved').map((f) => f.toName.split('.').pop());
    out.push(`<code${attr('ref', it.ref)}${attr('file', it.file)}${attr('lines', `${it.start}-${it.end}`)}${attr('symbol', it.qname)}${attr('kind', it.kind)}${callsOut.length ? attr('calls', callsOut.join(', ')) : ''}${it.shown === 'outline' ? ' shown="outline"' : ''}${it.label && it.label !== 'retrieved' ? attr('reached', it.label) : ''}>`);
    for (const r of it.rationale || []) out.push(`<recorded_rationale${attr('confidence', r.provenance)}>${escapeTags(r.text)}</recorded_rationale>`);
    out.push(escapeTags(it.code));
    out.push('</code>');
  }
  if (style !== 'compact') {
    const hist = [...new Map(pkg.items.flatMap((i) => (i.history || []).map((h) => [`${i.file}:${h.hash}`, `${i.file}: ${h.date} ${h.hash} ${h.subject}`]))).values()].slice(0, 12);
    if (hist.length) out.push('<git_history>\n' + escapeTags(hist.join('\n')) + '\n</git_history>');
  }
  for (const d of pkg.docs) {
    out.push(`<doc${attr('ref', d.ref)}${attr('file', d.file)}${attr('line', d.start)}${d.adr ? ' type="architecture-decision"' : ''}>`);
    out.push(escapeTags(d.text));
    out.push('</doc>');
  }
  out.push('</evidence_package>');
  return out.join('\n');
}

/** Shown when nothing relevant was found: the model must say so instead of improvising. */
export const NOTHING_FOUND = '<evidence_package items="0">\n<gaps>\n- No code in the knowledge index matched this question. Say that, explain only what is visible on screen, and suggest rephrasing with a function, file or route name, or re-running `mikiwame index`.\n</gaps>\n</evidence_package>';
