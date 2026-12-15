// Deterministic suspect ranking from ONE recorded trace. No model, no network.
//
// What is observed (spans really ran, an exception really had this throw site) is kept apart from what is inferred
// (the RANKING, and the "this is probably the origin" judgement). Every suspect points at spans and at file:line.
// Rules, in order of weight:
//   1. The throw site of an exception that was recorded.                         (observed location, inferred origin)
//   2. The innermost span that failed: failures below it are absent, so it started the failure.
//   3. Callers above it only passed the failure upward: listed with a low score.
//   4. Where no span failed: the span that took most of the trace's time on its own.
const SLOW_SHARE = 0.5;     // a span whose own time is over half of the trace is a suspect when nothing failed
const SLOW_MIN_MS = 50;     // and only if it is not trivially fast

function selfMs(node) {
  const kids = node.children || [];
  return Math.max(0, (node.durMs || 0) - kids.reduce((a, c) => a + (c.durMs || 0), 0));
}

function* walk(nodes, depth = 0, path = []) {
  for (const n of nodes) {
    const here = [...path, n];
    yield { node: n, depth, path: here };
    yield* walk(n.children || [], depth + 1, here);
  }
}

/** @param {object} trace  a trace as returned by the trace store (get) */
export function rankSuspects(trace) {
  if (!trace?.roots) return { basis: 'none', suspects: [], summary: 'No recorded trace to investigate.', observed: {} };
  const all = [...walk(trace.roots)];
  const failed = all.filter(({ node }) => node.outcome === 'error' || node.error);
  const suspects = [];
  const seen = new Set();
  const add = (s) => { const k = `${s.file || ''}:${s.line || ''}:${s.name}`; if (seen.has(k)) return; seen.add(k); suspects.push(s); };

  for (const { node, path } of failed) {
    const kidFailed = (node.children || []).some((c) => c.outcome === 'error' || c.error);
    if (kidFailed) continue;
    const thrown = node.error?.file ? { file: node.error.file, line: node.error.line } : null;
    const reasons = [];
    if (thrown) reasons.push(`Exception ${node.error.name}${node.error.message ? `: ${node.error.message}` : ''} was thrown here (observed).`);
    else if (node.error) reasons.push(`This step recorded an error: ${`${node.error.name} ${node.error.message || ''}`.trim()} (observed).`);
    else reasons.push('This step ended with an error outcome (observed).');
    reasons.push('No step below it failed, so the failure most likely started here (inferred).');
    if (thrown && node.file && (thrown.file !== node.file || thrown.line !== node.line)) reasons.push(`The step runs ${node.file}:${node.line}; the throw is at ${thrown.file}:${thrown.line}.`);
    add({ name: node.fn || node.name, file: thrown?.file || node.file, line: thrown?.line || node.line, score: thrown ? 100 : node.file ? 85 : 60, role: 'origin', spanId: node.spanId, reasons, stale: !!node.stale });
    for (const anc of path.slice(0, -1).reverse()) {
      if (anc.outcome !== 'error' && !anc.error) continue;
      add({ name: anc.fn || anc.name, file: anc.file, line: anc.line, score: 35, role: 'propagated', spanId: anc.spanId, reasons: ['This step failed because something it called failed (observed). It is probably not the cause (inferred).'], stale: !!anc.stale });
    }
  }

  if (!failed.length) {
    const total = Math.max(1, trace.durMs || Math.max(0, ...trace.roots.map((r) => r.durMs || 0)));
    const slow = all.map(({ node }) => ({ node, own: selfMs(node) })).filter((x) => x.own >= SLOW_MIN_MS && x.own / total >= SLOW_SHARE).sort((a, b) => b.own - a.own);
    for (const { node, own } of slow.slice(0, 3)) {
      add({ name: node.fn || node.name, file: node.file, line: node.line, score: 30, role: 'slow', spanId: node.spanId, reasons: [`${own} ms of ${total} ms was spent in this step itself (observed).`, 'No step failed, so this is a performance suspect, not a bug (inferred).'], stale: !!node.stale });
    }
  }
  suspects.sort((a, b) => b.score - a.score);
  suspects.forEach((s, i) => { s.rank = i + 1; });
  const top = suspects[0];
  return {
    basis: failed.length ? 'failure' : suspects.length ? 'timing' : 'none',
    suspects,
    observed: { spans: all.length, failedSpans: failed.length, httpStatus: statusOf(trace) },
    summary: !top
      ? (all.length ? 'This recording shows no failed step and no step that dominated the time. Nothing here points at a cause.' : 'This trace has no steps.')
      : `Most likely starting point: ${top.name}${top.file ? ` at ${top.file}${top.line ? `:${top.line}` : ''}` : ''}. The ranking is inferred from what ran; confirm it by reading the source.`
        + (suspects.some((s) => s.stale) ? ' Part of this recording is from older code than the current files.' : ''),
  };
}

function statusOf(trace) {
  for (const { node } of walk(trace.roots)) if (node.attrs && node.attrs['http.status'] != null) return node.attrs['http.status'];
  return undefined;
}
