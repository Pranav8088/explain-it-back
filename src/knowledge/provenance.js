// How a relationship was established, how much it can be trusted, and how it is shown.
// Rule: anything that is not read directly from the code (or proven by imports / framework rules) is "inferred",
// and an unresolved or ambiguous relationship is shown as such. Never upgraded silently.

export const PROVENANCE = {
  extracted: { confidence: 0.95, label: 'verified', means: 'read directly from the source at the cited line' },
  'import-resolved': { confidence: 0.9, label: 'verified', means: "resolved through the file's import statements" },
  'framework-rule': { confidence: 0.85, label: 'verified', means: 'resolved by a framework rule (router registration, exact URL and method match, file-based route)' },
  'graphify-extracted': { confidence: 1, label: 'verified', means: 'imported from Graphify (tree-sitter AST), tagged EXTRACTED' },
  'framework-rule-partial': { confidence: 0.6, label: 'inferred', means: 'partial framework match (URL suffix under a mounted prefix, or unknown HTTP method)' },
  'unique-symbol': { confidence: 0.65, label: 'inferred', means: 'the only definition with that name in the repository; no import proves it' },
  heuristic: { confidence: 0.4, label: 'inferred', means: 'naming or path convention' },
  'graphify-inferred': { confidence: 0.5, label: 'inferred', means: 'imported from Graphify, tagged INFERRED' },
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
