// Environment for programs this tool starts but does not own: the project's tests, the Rust engine, graphify.
// Your AI provider keys and the developer token are for this tool only, so they are not handed down to them.
// (A project's test script is project code. It must not be able to read the developer's API key.)
const PRIVATE = /^(?:ANTHROPIC_[A-Z_]*|OPENAI_[A-Z_]*|GEMINI_[A-Z_]*|GOOGLE_API_KEY|EXPLAIN_API_KEY|EXPLAIN_EMBED_API_KEY|EXPLAIN_DEV_TOKEN)$/;

/** A copy of `env` without provider keys, provider URLs and the developer token. */
export function withoutProviderSecrets(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!PRIVATE.test(k)) out[k] = v;
  return out;
}
