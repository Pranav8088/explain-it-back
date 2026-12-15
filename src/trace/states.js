// How a function that the code says is involved relates to what a recording shows. Shared by the AI harness and the
// offline investigator so both say exactly the same thing:
//   observed          a span for it exists in the trace
//   not_run           its file is instrumented, it is in the instrumented list, and it did NOT run in this trace
//   not_instrumented  its file was reported, but this function was skipped (generator, constructor, ...) or the file was left alone
//   unknown           no instrumentation report for its file at all: nothing can be said
const sameFile = (a, b) => !!a && !!b && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`));

/** @returns {{state: 'observed'|'not_run'|'not_instrumented'|'unknown', span?: object, why?: string}} */
export function classifyFunction({ name, file }, spans, manifests) {
  const hit = spans.find((s) => s.fn === name && s.file && sameFile(s.file, file));
  if (hit) return { state: 'observed', span: hit };
  const m = manifests.find((x) => sameFile(x.file, file));
  if (!m) return { state: 'unknown', why: 'no instrumentation report for this file' };
  if (m.functions.some((f) => f.name === name)) return { state: 'not_run' };
  return { state: 'not_instrumented', why: m.skipped.find((s) => s.name === name)?.reason || m.whole || 'not among the instrumented functions' };
}
