// Tiny provider-agnostic LLM client. Works in browsers and Node (uses fetch).
// The API key is only ever sent to the provider you pick (or to your own proxyUrl).
import { redactPrompt } from './redact.js';

export const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-4o-mini',
};

export function defaultModel(provider) {
  return DEFAULT_MODELS[provider] || DEFAULT_MODELS.anthropic;
}

/** A failed model call. `code`: http | timeout | cancelled | network | bad_response | empty. */
export class LLMError extends Error {
  constructor(message, { code = 'http', status } = {}) {
    super(message);
    this.name = 'LLMError';
    this.code = code;
    if (status) this.status = status;
  }
}

// Only these statuses mean "the provider did not do the work, try again later", so a retry cannot pay twice.
// Timeouts and other 5xx errors are never retried: the provider may already have generated (and billed) the answer.
const RETRYABLE = new Set([429, 503, 529]);
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;

/** Default time limit: generous for cloud APIs, much longer for local models (CPU generation is slow). */
export function defaultTimeoutMs(baseUrl) {
  try { if (baseUrl && LOCAL_HOST.test(new URL(baseUrl).hostname)) return 600_000; } catch { /* not a URL: use the cloud default */ }
  return 120_000;
}

async function readError(res, model) {
  let detail = res.statusText;
  try {
    const data = await res.json();
    detail = data?.error?.message || data?.message || detail;
  } catch { /* the body is not JSON: keep the status text */ }
  const hint = res.status === 401 || res.status === 403 ? ' Check the API key.'
    : res.status === 404 ? ` Check the model name ("${model}", set with EXPLAIN_MODEL) and the base URL.`
      : RETRYABLE.has(res.status) ? ' The provider is busy or rate limiting; try again shortly.' : '';
  return new LLMError(`LLM request failed (${res.status}): ${detail}${hint}`, { status: res.status });
}

/** Seconds or an HTTP date in Retry-After, in ms. */
function retryAfterMs(res) {
  const ms = Number(res.headers?.get?.('retry-after-ms'));
  if (ms > 0) return ms;
  const v = res.headers?.get?.('retry-after');
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return s * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/**
 * One HTTP call to a provider, with a time limit, cancellation, and retries only where the provider did no work.
 * Resolves to the parsed JSON body.
 */
async function call(f, url, init, { timeoutMs, signal, retries, model, sleep }) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new LLMError('The request was cancelled.', { code: 'cancelled' });
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const fail = (e) => {
      if (timedOut) return new LLMError(`The AI provider did not answer within ${Math.round(timeoutMs / 1000)} s (raise EXPLAIN_TIMEOUT_MS for slow models).`, { code: 'timeout' });
      if (signal?.aborted) return new LLMError('The request was cancelled.', { code: 'cancelled' });
      if (e instanceof LLMError) return e;
      let host = url;
      try { host = new URL(url).host; } catch { /* keep the raw url */ }
      const why = e?.cause?.code || e?.cause?.message || e?.message || String(e);
      return new LLMError(`Cannot reach the AI provider at ${host}: ${why}.`, { code: 'network' });
    };
    try {
      const res = await f(url, { ...init, signal: ctrl.signal });
      if (res.ok) {
        try {
          return await res.json();
        } catch (e) {
          if (ctrl.signal.aborted) throw e;
          throw new LLMError(`The AI provider sent a response that is not valid JSON (HTTP ${res.status}).`, { code: 'bad_response' });
        }
      }
      if (RETRYABLE.has(res.status) && attempt < retries) {
        const wait = retryAfterMs(res) ?? 1000 * 2 ** attempt;
        if (wait <= 20_000) {
          clearTimeout(timer);
          await sleep(wait);
          continue;
        }
      }
      throw await readError(res, model);
    } catch (e) {
      throw fail(e);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Turns the provider's answer into text. An empty answer is an error, never an empty "explanation";
 * an answer cut off by the token limit says so in the text itself.
 */
function finish(text, { truncated, refused, filtered, maxTokens }) {
  const t = typeof text === 'string' ? text : '';
  if (!t.trim()) {
    if (truncated) throw new LLMError(`The model hit its ${maxTokens}-token limit before writing an answer.`, { code: 'empty' });
    if (refused || filtered) throw new LLMError('The model declined to answer this request.', { code: 'empty' });
    throw new LLMError('The AI provider returned an empty answer.', { code: 'empty' });
  }
  if (truncated) return `${t}\n\n[This answer was cut off: it reached the ${maxTokens}-token limit, so it is incomplete. Ask a narrower question, or ask it to continue.]`;
  if (filtered) return `${t}\n\n[The provider's content filter stopped this answer early, so it may be incomplete.]`;
  return t;
}

/**
 * @param {object} o
 * @param {'anthropic'|'openai'} [o.provider]
 * @param {string} [o.apiKey]
 * @param {string} [o.model]
 * @param {string} o.system
 * @param {{role:'user'|'assistant',content:string}[]} o.messages
 * @param {string} [o.proxyUrl]  If set, POST {system,messages} here instead (key stays on your server). Must reply {text}.
 * @param {string} [o.baseUrl]   For provider 'openai': any OpenAI-compatible API (Ollama, LM Studio, vLLM, OpenRouter, Groq...).
 * @param {boolean} [o.browser]  Adds the header Anthropic needs for direct browser calls.
 * @param {typeof fetch} [o.fetchImpl]
 * @param {number} [o.timeoutMs]  time limit per attempt (default: defaultTimeoutMs(baseUrl))
 * @param {AbortSignal} [o.signal] cancels the call (e.g. when the browser that asked has gone away)
 * @param {number} [o.retries]    retries on 429/503/529 only (default 2)
 * @returns {Promise<string>} the answer; an answer cut off by the token limit ends with a note saying so
 * @throws {LLMError}
 */
export async function ask({
  provider = 'anthropic',
  apiKey,
  model,
  system,
  messages,
  proxyUrl,
  baseUrl,
  browser = false,
  fetchImpl,
  maxTokens = 1024,
  timeoutMs,
  signal,
  retries = 2,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const f = fetchImpl || globalThis.fetch;
  // Last gate before anything leaves the process: whatever built the prompt, secrets are removed here too.
  ({ system, messages } = redactPrompt({ system, messages }));
  const opts = { timeoutMs: timeoutMs || defaultTimeoutMs(proxyUrl || baseUrl), signal, retries, model, sleep };
  const post = (url, headers, body) => call(f, url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, opts);

  if (proxyUrl) {
    const data = await post(proxyUrl, {}, { system, messages });
    if (!data || typeof data !== 'object' || (data.text !== undefined && typeof data.text !== 'string')) throw new LLMError('The proxy must reply with JSON {"text": "..."}.', { code: 'bad_response' });
    return finish(data.text, { truncated: data.truncated === true, maxTokens });
  }

  if (provider !== 'anthropic' && provider !== 'openai') throw new LLMError(`Unknown provider "${provider}": use anthropic or openai (openai also covers OpenAI-compatible servers).`, { code: 'config' });
  if (!apiKey && !(provider === 'openai' && baseUrl)) throw new LLMError('No API key set.', { code: 'config' });
  model = model || defaultModel(provider);
  opts.model = model;

  if (provider === 'anthropic') {
    const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    if (browser) headers['anthropic-dangerous-direct-browser-access'] = 'true';
    const data = await post('https://api.anthropic.com/v1/messages', headers, { model, max_tokens: maxTokens, system, messages });
    if (!Array.isArray(data?.content)) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${data.error.message}` : ''}.`, { code: 'bad_response' });
    const text = data.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
    return finish(text, { truncated: data.stop_reason === 'max_tokens', refused: data.stop_reason === 'refusal', maxTokens });
  }

  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {}; // local servers (e.g. Ollama) need no key
  // OpenAI itself counts output tokens as max_completion_tokens (max_tokens is deprecated and rejected by its
  // reasoning models); OpenAI-compatible servers (Ollama, vLLM, LM Studio...) understand max_tokens.
  const limit = baseUrl ? { max_tokens: maxTokens } : { max_completion_tokens: maxTokens };
  const data = await post(`${(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`, headers, {
    model,
    ...limit,
    messages: [{ role: 'system', content: system }, ...messages],
  });
  const choice = data?.choices?.[0];
  if (!choice) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${data.error.message}` : ' (no choices)'}.`, { code: 'bad_response' });
  const refusal = typeof choice.message?.refusal === 'string' && choice.message.refusal;
  if (refusal && !choice.message?.content) return `[The model declined to answer: ${refusal}]`;
  return finish(choice.message?.content, { truncated: choice.finish_reason === 'length', filtered: choice.finish_reason === 'content_filter', maxTokens });
}
