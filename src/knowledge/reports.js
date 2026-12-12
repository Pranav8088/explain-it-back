// Questions about the knowledge itself, answered from the store, deterministically, without an LLM:
//   "what did you not find?", "which relationships are uncertain?", "which files have not been indexed?",
//   "what parts of this flow remain unexplained?", "what is stale?", "status".

const META = [
  ['unindexed', /\b(not|never|n't) (been )?indexed\b|\bunindexed\b|\bskipped files?\b|\bwhich files (were|are|have) (skipped|missing|ignored)/i],
  ['uncertain', /\b(uncertain|ambiguous|unsure|unconfirmed|inferred|guess(ed)?)\b.*\b(relationship|relation|link|edge|call)s?\b|\bwhich (relationships|links|calls) (are|were) (uncertain|guesses|inferred)/i],
  ['unexplained', /\b(remain|still|left)\b.*\bunexplained\b|\bunexplained\b|\bwhat (parts|part) .*(flow|path).*(missing|unexplained|unknown)/i],
  ['missing', /\bwhat (did|didn't|did not) you (not )?find\b|\bwhat('s| is| was) missing\b|\bwhat couldn'?t you find\b|\bnot found\b.*\?$/i],
  ['stale', /\b(stale|out[- ]of[- ]date|outdated)\b.*\b(answer|knowledge|graph|index)/i],
  ['status', /^\s*(knowledge|index) status\s*\??$/i],
];

export function detectMeta(text) {
  const t = String(text || '').trim();
  if (t.length > 200) return null;
  for (const [kind, re] of META) if (re.test(t)) return kind;
  return null;
}

const list = (rows, empty) => (rows.length ? rows.map((r) => `- ${r}`).join('\n') : empty);

/** @param {import('./index.js').KnowledgeEngine} engine */
export function report(engine, kind, { answerId } = {}) {
  const { code, memory } = engine;
  const answer = answerId && memory ? memory.store.answer(Number(answerId)) : null;
  const scope = answer ? `for the last answer (#${answer.id})` : 'for the whole repository';
  if (kind === 'unindexed') {
    const rows = code.skipped();
    const byReason = {};
    for (const r of rows) (byReason[r.reason.replace(/\s*\(.*$/, '')] ||= []).push(r.path);
    const parts = Object.entries(byReason).sort((a, b) => b[1].length - a[1].length).map(([reason, paths]) => `**${reason}** (${paths.length}): ${paths.slice(0, 8).map((p) => `\`${p}\``).join(', ')}${paths.length > 8 ? ', …' : ''}`);
    return `**Files not indexed** (${rows.length}${rows.length >= 5000 ? '+' : ''}):\n${list(parts, '- None: every file of a supported type was indexed.')}\n\nEverything else (${code.counts().files} files) is in the knowledge graph.`;
  }
  if (kind === 'uncertain') {
    let ids = null;
    if (answer) ids = memory.store.evidence(answer.id).filter((e) => e.role === 'item').map((e) => e.entity_id);
    const rows = code.uncertainEdges(25, { ids }).map((e) => {
      const from = code.entity(e.src)?.qname || e.src || '?';
      const to = e.dst ? code.entity(e.dst)?.qname || e.dst : `"${e.target_name}"`;
      const why = e.status === 'ambiguous' ? `ambiguous: ${(e.candidates || []).slice(0, 3).map((c) => c.replace(/^sym:/, '')).join(' | ')}` : e.status === 'unresolved' ? `unresolved${e.data?.why ? `: ${e.data.why}` : ''}` : `inferred (${e.provenance})`;
      return `${from} ${e.type} ${to} — ${why}${e.line ? ` (\`${e.origin_file}:${e.line}\`)` : ''}`;
    });
    return `**Uncertain relationships ${scope}:**\n${list(rows, '- None: every relationship used was read from the code, its imports or a framework rule.')}`;
  }
  if (kind === 'missing' || kind === 'unexplained') {
    if (!answer) {
      const c = code.counts();
      return `Ask a question first, then ask this again: I report what was missing for that answer.\n\nRepository-wide: ${c.ambiguous} ambiguous and ${c.unresolved} unresolved relationships, ${c.skipped} files not indexed. Ask "which relationships are uncertain?" or "which files have not been indexed?" for the lists.`;
    }
    const stages = (answer.coverage?.stages || []).filter((s) => kind === 'missing' ? ['missing', 'unresolved', 'not_detected'].includes(s.status) : !['verified', 'not_applicable'].includes(s.status));
    const gaps = (answer.gaps || []).filter((g) => kind === 'missing' || g.type !== 'note');
    const out = [`**${kind === 'missing' ? 'Not found' : 'Not fully explained'} ${scope}:**`];
    out.push(list(stages.map((s) => `${s.label}: ${s.status.replace('_', ' ')}${s.note ? ` — ${s.note}` : ''}`), answer.coverage ? '- Every applicable stage of the flow was found.' : '- (this was not a flow question, so stages were not tracked)'));
    if (gaps.length) out.push('', '**Gaps:**', list(gaps.map((g) => g.text + (g.at ? ` (\`${g.at}\`)` : '')), ''));
    const f = memory.freshness(answer.id);
    if (!f.fresh) out.push('', `**This answer is stale:** ${f.reasons.join('; ')}.`);
    return out.join('\n');
  }
  if (kind === 'stale') {
    const stale = memory ? memory.store.answersWithStatus(['stale'], 2000).slice(0, 15) : [];
    const gfy = [...code.graphifyFiles().values()].filter((g) => g.stale).map((g) => `\`${g.path}\``);
    return `**Stale answers** (code changed since they were given; never reused):\n${list(stale.map((a) => `#${a.id} "${memory.store.question(a.question_id)?.text?.slice(0, 80)}" — ${a.stale_reason || 'evidence changed'}`), '- None.')}\n\n**Stale Graphify facts:** ${gfy.length ? gfy.slice(0, 10).join(', ') + ' (run `graphify update .`)' : 'none.'}`;
  }
  return statusReport(engine);
}

export function statusReport(engine) {
  const { code, memory } = engine;
  const g = code.generation(code.currentGeneration());
  const c = code.counts();
  const m = memory?.store.counts();
  const prov = Object.entries(c.byProvenance).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  return [
    `**Knowledge graph** generation ${g?.id ?? 0} (${g?.mode || 'none'}, ${g?.finished_at || 'never built'})`,
    `- ${c.files} files indexed, ${c.skipped} not indexed`,
    `- ${c.entities} entities: ${Object.entries(c.byKind).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    `- ${c.edges} relationships (${prov}); ${c.ambiguous} ambiguous, ${c.unresolved} unresolved`,
    `- ${c.chunks} retrieval chunks, ${c.vectors} vectors (${code.meta('embedder') || 'no embedder'})`,
    m ? `- memory: ${m.questions} questions, ${m.answers} answers (${Object.entries(m.byStatus).map(([k, v]) => `${k} ${v}`).join(', ') || 'none yet'})` : '',
  ].filter(Boolean).join('\n');
}
