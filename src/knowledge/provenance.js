// How a relationship was established, how much it can be trusted, and how it is shown.
// Rule: anything that is not read directly from the code (or proven by imports / framework rules) is "inferred",
// and an unresolved or ambiguous relationship is shown as such. Never upgraded silently.

export const PROVENANCE = {
  extracted: { confidence: 0.95, label: 'verified', means: 'read directly from the source at the cited line' },
  'import-resolved': { confidence: 0.9, label: 'verified', means: "resolved through the file's import statements" },
  'type-resolved': { confidence: 0.9, label: 'verified', means: "resolved through the receiver's declared type and the dependency-injection registration (C# syntax tree, read by the Rust engine)" },
  'framework-rule': { confidence: 0.85, label: 'verified', means: 'resolved by a framework rule (router registration, exact URL and method match, file-based route)' },
  'graphify-extracted': { confidence: 1, label: 'verified', means: 'imported from Graphify (tree-sitter AST), tagged EXTRACTED' },
  'framework-rule-partial': { confidence: 0.6, label: 'inferred', means: 'partial framework match (URL suffix under a mounted prefix, or unknown HTTP method)' },
  'unique-symbol': { confidence: 0.65, label: 'inferred', means: 'the only definition with that name in the repository; no import proves it' },
  heuristic: { confidence: 0.4, label: 'inferred', means: 'naming or path convention' },
  'graphify-inferred': { confidence: 0.5, label: 'inferred', means: 'imported from Graphify, tagged INFERRED' },
  // Runtime evidence ("Record a click"): what the running app actually did.
  // Recordings come from the browser, so anyone with developer access could forge one. They CORROBORATE a
  // relationship found in the code (added to its provenance list, never replacing it) and never confirm anything
  // on their own: an observation-only link is "inferred".
  'runtime-observed': { confidence: 0.6, label: 'inferred', means: 'a request to this route was recorded right after the element was clicked (client-reported; corroborates the code, never confirms on its own)' },
  'runtime-correlated': { confidence: 0.5, label: 'inferred', means: 'a request to this route was recorded right after the click, but no code path links them' },
  unresolved: { confidence: 0, label: 'unresolved', means: 'no target found, or several candidates (ambiguous)' },
};

export const EDGE_TYPES = ['CONTAINS', 'IMPORTS', 'CALLS', 'IMPLEMENTS', 'EXTENDS', 'RENDERS', 'HANDLES', 'TRIGGERS', 'REQUESTS', 'ROUTES_TO', 'USES', 'QUERIES', 'MODIFIES', 'TESTS', 'DOCUMENTS'];

export const ENTITY_KINDS = ['repository', 'directory', 'file', 'test', 'documentation', 'config', 'class', 'function', 'method', 'interface', 'type', 'variable', 'component', 'ui_event', 'route', 'db_table', 'db_procedure', 'dependency', 'external', 'doc'];

export const confidenceOf = (provenance) => PROVENANCE[provenance]?.confidence ?? 0;
export const labelOf = (provenance, status = 'resolved') => (status !== 'resolved' ? 'unresolved' : PROVENANCE[provenance]?.label || 'inferred');

/** Combines the labels along a path: one inferred hop makes the path inferred; one unresolved hop breaks it. */
export function pathLabel(labels) {
  if (labels.includes('unresolved')) return 'unresolved';
  if (labels.includes('inferred')) return 'inferred';
  return 'verified';
}
