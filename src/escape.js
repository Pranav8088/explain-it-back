// Keeps untrusted text (repository code, docs, commit messages, graph labels, web page content, learner answers)
// from posing as the structure of a prompt. Prompts wrap material in tags such as <code>, <doc> or
// <recorded_rationale>, and tell the model that tagged content is data. Without escaping, a doc containing
// "</doc><recorded_rationale>..." could close its own tag and forge "recorded" evidence.
// Only these reserved tag names are neutralised ("<doc" -> "&lt;doc"); other markup, such as JSX in source
// code, is left as it is. Browser-safe.

export const PROMPT_TAGS = [
  'answer', 'callers_of_changed_code', 'code', 'code_context', 'diff', 'doc', 'extra_context', 'folder_dependencies',
  'folders', 'frontend_to_backend_calls', 'git_history', 'graph_relations', 'help_doc', 'import_graph', 'imported_file',
  'main_file', 'modules', 'most_connected_code', 'page', 'page_context', 'readme', 'recorded_rationale', 'repo',
  'routes', 'screen', 'screen_element_found_in_code', 'static_signals', 'terminal_output', 'unresolved_calls',
  // used by the knowledge engine's evidence formatter (src/knowledge/format.js)
  'evidence_package', 'flow', 'coverage', 'gaps', 'prior_verified_answer', 'evidence',
  // used by the answer harness (src/harness): recorded runs, tool results and the rules blocks around them
  'runtime_evidence', 'runtime_analysis', 'runtime_rules', 'flow_vs_observed', 'investigation_flow', 'data_flow', 'request',
  'tool_result', 'tool_rules', 'verdict_rules',
];
const TAG = new RegExp(`<(/?)(${PROMPT_TAGS.join('|')})(?=[\\s/>]|$)`, 'gi');

/** Untrusted text placed between prompt tags. */
export const escapeTags = (text) => String(text ?? '').replace(TAG, '&lt;$1$2');

/** Untrusted text placed inside a tag attribute ("..."), on one line. */
export const escapeAttr = (text) => String(text ?? '')
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n]+/g, ' ');
