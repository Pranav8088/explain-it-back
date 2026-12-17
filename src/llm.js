// Tiny provider-agnostic LLM client. Works in browsers and Node (uses fetch).
// The API key is only ever sent to the provider you pick (or to your own proxyUrl).
import { redact, redactPrompt } from './redact.js';

export const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-4o-mini',
  gemini: 'gemini-flash-latest',
  'openai-compatible': 'gpt-4o-mini',
};

export function normalizeProviderId(provider) {
  const id = String(provider || '').trim().toLowerCase();
  if (id === 'custom') return 'openai-compatible';
  return id;
}

export function defaultModel(provider) {
  return DEFAULT_MODELS[normalizeProviderId(provider)] || DEFAULT_MODELS.anthropic;
}

/**
 * Classifies an LLMError (or HTTP status / code) into a stable failure kind for readiness reporting:
 * auth | model_not_found | invalid_endpoint | rate_limit | server_error | unsupported_format | bad_request |
 * invalid_base_url | missing_key | config | timeout | cancelled | network | bad_response | empty.
 */
export function classifyLLMError(err) {
  if (!err) return 'unknown';
  if (err.kind) return err.kind;
  const status = Number(err.status);
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'model_not_found';
  if (status === 405) return 'invalid_endpoint';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server_error';
  if (status === 400 || status === 422) return 'unsupported_format';
  if (status >= 400) return 'bad_request';
  return err.code || 'unknown';
}

/** A failed model call. `code`: http | timeout | cancelled | network | bad_response | empty | config. */
export class LLMError extends Error {
  constructor(message, { code = 'http', status, kind } = {}) {
    super(message);
    this.name = 'LLMError';
    this.code = code;
    if (status) this.status = status;
    this.kind = kind || classifyLLMError({ code, status });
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
    detail = data?.error?.message || (Array.isArray(data) ? data[0]?.error?.message : null) || data?.message || detail;
  } catch { /* the body is not JSON: keep the status text */ }
  const detailText = String(detail || '');
  let kind;
  if (res.status === 401 || res.status === 403 || /api[_ ]?key.*(invalid|expired|missing|not valid)|invalid x-api-key|unauthorized/i.test(detailText)) {
    kind = 'auth';
  } else if (res.status === 405 || (res.status === 404 && /cannot (post|get)|route not found|no route|unknown endpoint/i.test(detailText))) {
    kind = 'invalid_endpoint';
  } else if (res.status === 404 || ((res.status === 400 || res.status === 422) && /model.*(not found|unknown|invalid|does not exist|not supported)/i.test(detailText))) {
    kind = 'model_not_found';
  } else if (res.status === 429) {
    kind = 'rate_limit';
  } else if (res.status === 400 || res.status === 422) {
    kind = 'unsupported_format';
  }
  const hint = kind === 'auth' ? ' Check the API key.'
    : kind === 'model_not_found' ? ` Check the model name ("${model}", set with EXPLAIN_MODEL) and the base URL.`
      : kind === 'invalid_endpoint' ? ' Check the base URL / endpoint path.'
        : kind === 'unsupported_format' ? ' The endpoint rejected the request format.'
          : RETRYABLE.has(res.status) ? ' The provider is busy or rate limiting; try again shortly.' : '';
  return new LLMError(`LLM request failed (${res.status}): ${redact(detailText)}${hint}`, { status: res.status, kind });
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

/** Reads a Server-Sent Events body; calls onData(parsedJson) for every `data:` event. */
async function readSse(res, onData, touch) {
  if (!res.body?.getReader) throw new LLMError('The AI provider did not send a readable stream.', { code: 'bad_response' });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const flush = (block) => {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data === '[DONE]') return;
    let json;
    try { json = JSON.parse(data); } catch { return; } // a keep-alive or partial line: ignore
    onData(json);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    touch();
    buf += dec.decode(value, { stream: true });
    for (let m; (m = /\r?\n\r?\n/.exec(buf));) { flush(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
  }
  if (buf.trim()) flush(buf);
}

/** Streams the answer to onDelta and returns it in the same shape the non-streaming response has, so parseResponse is unchanged. */
async function consumeStream(res, { kind, onDelta }, touch) {
  let text = '';
  let reason = null;
  let refusal = '';
  const bad = (e) => new LLMError(`The AI provider failed while answering: ${redact(String(e?.message || e))}`, { code: 'bad_response' });
  await readSse(res, (ev) => {
    if (ev?.error) throw bad(ev.error);
    if (kind === 'anthropic') {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) { text += ev.delta.text; onDelta(ev.delta.text); }
      else if (ev.type === 'message_delta' && ev.delta?.stop_reason) reason = ev.delta.stop_reason;
      else if (ev.type === 'error') throw bad(ev.error);
      return;
    }
    const ch = ev.choices?.[0];
    if (!ch) return;
    if (typeof ch.delta?.content === 'string' && ch.delta.content) { text += ch.delta.content; onDelta(ch.delta.content); }
    if (typeof ch.delta?.refusal === 'string') refusal += ch.delta.refusal;
    if (ch.finish_reason) reason = ch.finish_reason;
  }, touch);
  return kind === 'anthropic'
    ? { content: [{ type: 'text', text }], stop_reason: reason }
    : { choices: [{ message: { content: text, ...(refusal ? { refusal } : {}) }, finish_reason: reason }] };
}

/**
 * One HTTP call to a provider, with a time limit, cancellation, and retries only where the provider did no work.
 * Resolves to the parsed JSON body.
 */
async function call(f, url, init, { timeoutMs, signal, retries, model, sleep, stream }) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new LLMError('The request was cancelled.', { code: 'cancelled' });
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    let timer;
    // For a streamed answer the limit is "silence", not total time: a slow model that keeps writing is never cut off.
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs); };
    arm();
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
      if (res.ok && stream) return await consumeStream(res, stream, arm);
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

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { const v = JSON.parse(raw || '{}'); return v && typeof v === 'object' ? v : { __invalid: String(raw).slice(0, 200) }; } catch { return { __invalid: String(raw).slice(0, 200) }; }
}

function openAiText(choice, maxTokens) {
  const refusal = typeof choice.message?.refusal === 'string' && choice.message.refusal;
  if (refusal && !choice.message?.content) return `[The model declined to answer: ${refusal}]`;
  return finish(choice.message?.content, { truncated: choice.finish_reason === 'length', filtered: choice.finish_reason === 'content_filter', maxTokens });
}

const openAiCompatibleAdapter = (id, label) => ({
  id,
  label,
  streamKind: 'openai',
  defaultModel: DEFAULT_MODELS[id] || 'gpt-4o-mini',
  defaultBaseUrl: id === 'openai' ? 'https://api.openai.com/v1' : null,
  requiresApiKey: ({ baseUrl }) => id === 'openai' && !baseUrl,
  requiresBaseUrl: () => id === 'openai-compatible',
  buildRequest({ apiKey, model, baseUrl, headers: extraHeaders, system, messages, maxTokens }) {
    const headers = { ...(extraHeaders || {}), ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
    // OpenAI itself counts output tokens as max_completion_tokens (max_tokens is deprecated and rejected by its
    // reasoning models); OpenAI-compatible servers (Ollama, vLLM, LM Studio, OpenRouter, Groq...) understand max_tokens.
    const limit = baseUrl || id === 'openai-compatible' ? { max_tokens: maxTokens } : { max_completion_tokens: maxTokens };
    const endpoint = `${(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
    return {
      url: endpoint,
      headers,
      body: { model, ...limit, messages: [{ role: 'system', content: system }, ...messages] },
    };
  },
  toolWire: {
    tools: (defs) => defs.map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } })),
    messages: (msgs) => msgs.flatMap((m) => {
      if (m?.role === 'tool') return (m.results || []).map((r) => ({ role: 'tool', tool_call_id: r.id, content: String(r.content ?? '') }));
      if (m?.role === 'assistant' && m.toolCalls?.length) {
        return [{ role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }];
      }
      return [{ role: m.role, content: String(m?.content ?? '') }];
    }),
    parse(data, { maxTokens }) {
      const choice = data?.choices?.[0];
      if (!choice) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${redact(String(data.error.message))}` : ' (no choices)'}.`, { code: 'bad_response' });
      const calls = Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : [];
      const toolCalls = calls.filter((c) => c?.function?.name).map((c, i) => ({ id: c.id || `call_${i}`, name: c.function.name, args: parseArgs(c.function.arguments) }));
      const usage = { input: Number(data.usage?.prompt_tokens) || 0, output: Number(data.usage?.completion_tokens) || 0 };
      if (toolCalls.length) return { text: typeof choice.message?.content === 'string' ? choice.message.content : '', toolCalls, usage };
      return { text: openAiText(choice, maxTokens), toolCalls: [], usage };
    },
  },
  parseResponse(data, { maxTokens }) {
    const choice = data?.choices?.[0];
    if (!choice) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${redact(String(data.error.message))}` : ' (no choices)'}.`, { code: 'bad_response' });
    const refusal = typeof choice.message?.refusal === 'string' && choice.message.refusal;
    if (refusal && !choice.message?.content) return `[The model declined to answer: ${refusal}]`;
    return finish(choice.message?.content, { truncated: choice.finish_reason === 'length', filtered: choice.finish_reason === 'content_filter', maxTokens });
  },
});

/** Provider adapter registry: isolates wire protocol, auth headers, and response normalization per provider. */
export const PROVIDER_ADAPTERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Claude',
    streamKind: 'anthropic',
    defaultModel: DEFAULT_MODELS.anthropic,
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: () => true,
    requiresBaseUrl: () => false,
    buildRequest({ apiKey, model, baseUrl, browser, headers: extraHeaders, system, messages, maxTokens }) {
      const headers = { ...(extraHeaders || {}), 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
      if (browser) headers['anthropic-dangerous-direct-browser-access'] = 'true';
      const endpoint = `${(baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/messages`;
      return { url: endpoint, headers, body: { model, max_tokens: maxTokens, system, messages } };
    },
    toolWire: {
      // The system prompt and the tool list are identical across the steps of one answer: mark them cacheable.
      system: (text) => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }],
      tools: (defs) => defs.map((d, i) => ({ name: d.name, description: d.description, input_schema: d.parameters, ...(i === defs.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) })),
      messages: (msgs) => msgs.map((m) => {
        if (m?.role === 'tool') return { role: 'user', content: (m.results || []).map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: String(r.content ?? '') })) };
        if (m?.role === 'assistant' && m.toolCalls?.length) {
          return { role: 'assistant', content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} }))] };
        }
        return { role: m.role, content: String(m?.content ?? '') };
      }),
      parse(data, { maxTokens }) {
        if (!Array.isArray(data?.content)) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${redact(String(data.error.message))}` : ''}.`, { code: 'bad_response' });
        const toolCalls = data.content.filter((b) => b?.type === 'tool_use' && b.name).map((b) => ({ id: b.id, name: b.name, args: b.input && typeof b.input === 'object' ? b.input : {} }));
        const text = data.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
        const usage = { input: Number(data.usage?.input_tokens) || 0, output: Number(data.usage?.output_tokens) || 0, cacheRead: Number(data.usage?.cache_read_input_tokens) || 0 };
        if (toolCalls.length) return { text, toolCalls, usage };
        return { text: finish(text, { truncated: data.stop_reason === 'max_tokens', refused: data.stop_reason === 'refusal', maxTokens }), toolCalls: [], usage };
      },
    },
    parseResponse(data, { maxTokens }) {
      if (!Array.isArray(data?.content)) throw new LLMError(`The AI provider sent an unexpected response${data?.error?.message ? `: ${redact(String(data.error.message))}` : ''}.`, { code: 'bad_response' });
      const text = data.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
      return finish(text, { truncated: data.stop_reason === 'max_tokens', refused: data.stop_reason === 'refusal', maxTokens });
    },
  },
  openai: openAiCompatibleAdapter('openai', 'OpenAI'),
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: DEFAULT_MODELS.gemini,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresApiKey: () => true,
    requiresBaseUrl: () => false,
    buildRequest({ apiKey, model, baseUrl, headers: extraHeaders, system, messages, maxTokens }) {
      const headers = { ...(extraHeaders || {}), 'x-goog-api-key': apiKey };
      const root = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const url = `${root}/models/${encodeURIComponent(model)}:generateContent`;
      const contents = (messages && messages.length ? messages : [{ role: 'user', content: 'Continue.' }]).map((m) => ({
        role: m?.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m?.content ?? '') }],
      }));
      return {
        url,
        headers,
        body: {
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          contents,
          generationConfig: { maxOutputTokens: maxTokens },
        },
      };
    },
    parseResponse(data, { maxTokens }) {
      if (data?.error?.message) throw new LLMError(`The AI provider sent an unexpected response: ${redact(String(data.error.message))}.`, { code: 'bad_response' });
      if (data?.promptFeedback?.blockReason && !data?.candidates?.length) {
        throw new LLMError('The model declined to answer this request.', { code: 'empty' });
      }
      const cand = Array.isArray(data?.candidates) ? data.candidates[0] : null;
      if (!cand) throw new LLMError('The AI provider sent an unexpected response (no candidates).', { code: 'bad_response' });
      const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
      const text = parts.filter((p) => typeof p?.text === 'string').map((p) => p.text).join('');
      const reason = String(cand?.finishReason || '').toUpperCase();
      const truncated = reason === 'MAX_TOKENS';
      const filtered = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(reason);
      return finish(text, { truncated, filtered, maxTokens });
    },
  },
  'openai-compatible': openAiCompatibleAdapter('openai-compatible', 'OpenAI-compatible'),
};

export const SUPPORTED_PROVIDERS = Object.keys(PROVIDER_ADAPTERS);

export function getProviderAdapter(provider) {
  return PROVIDER_ADAPTERS[normalizeProviderId(provider)] || null;
}

/**
 * @param {object} o
 * @param {'anthropic'|'openai'|'gemini'|'openai-compatible'|'custom'} [o.provider]
 * @param {string} [o.apiKey]
 * @param {string} [o.model]
 * @param {string} o.system
 * @param {{role:'user'|'assistant',content:string}[]} o.messages
 * @param {string} [o.proxyUrl]  If set, POST {system,messages} here instead (key stays on your server). Must reply {text}.
 * @param {string} [o.baseUrl]   Custom API endpoint URL (required for 'openai-compatible', optional for 'openai'/'gemini'/'anthropic').
 * @param {Record<string,string>} [o.headers] Optional extra headers for custom endpoints.
 * @param {boolean} [o.browser]  Adds the header Anthropic needs for direct browser calls.
 * @param {typeof fetch} [o.fetchImpl]
 * @param {number} [o.timeoutMs]  time limit per attempt (default: defaultTimeoutMs(baseUrl))
 * @param {AbortSignal} [o.signal] cancels the call (e.g. when the browser that asked has gone away)
 * @param {number} [o.retries]    retries on 429/503/529 only (default 2)
 * @param {(text:string)=>void} [o.onDelta] receives the answer piece by piece as it is written (OpenAI-style and Anthropic APIs; others answer in one piece). The limit then applies to silence, not total time.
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
  headers,
  browser = false,
  fetchImpl,
  maxTokens = 1024,
  timeoutMs,
  signal,
  retries = 2,
  onDelta,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const f = fetchImpl || globalThis.fetch;
  // Last gate before anything leaves the process: whatever built the prompt, secrets are removed here too.
  // Server side the Rust engine does this (one batch); in a browser, or without the engine, the JavaScript copy does.
  if (typeof process !== 'undefined' && process.versions?.node) {
    const { redactPromptViaEngine } = await import('./engine/redact.js');
    ({ system, messages } = (await redactPromptViaEngine({ system, messages })).request);
  } else ({ system, messages } = redactPrompt({ system, messages }));
  const opts = { timeoutMs: timeoutMs || defaultTimeoutMs(proxyUrl || baseUrl), signal, retries, model, sleep };
  const post = (url, hdrs, body) => call(f, url, { method: 'POST', headers: { 'content-type': 'application/json', ...hdrs }, body: JSON.stringify(body) }, opts);

  if (proxyUrl) {
    const data = await post(proxyUrl, {}, { system, messages });
    if (!data || typeof data !== 'object' || (data.text !== undefined && typeof data.text !== 'string')) throw new LLMError('The proxy must reply with JSON {"text": "..."}.', { code: 'bad_response' });
    return finish(data.text, { truncated: data.truncated === true, maxTokens });
  }

  const adapter = getProviderAdapter(provider);
  if (!adapter) {
    throw new LLMError(`Unknown provider "${provider}": use anthropic, openai, gemini, or openai-compatible.`, { code: 'config', kind: 'invalid_provider' });
  }
  if (baseUrl) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch {
      throw new LLMError(`The base URL is not a valid URL: "${baseUrl}".`, { code: 'config', kind: 'invalid_base_url' });
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw new LLMError(`The base URL must start with http:// or https:// (got "${baseUrl}").`, { code: 'config', kind: 'invalid_base_url' });
    }
  }
  if (adapter.requiresBaseUrl({ baseUrl }) && !baseUrl) {
    throw new LLMError('No base URL set for OpenAI-compatible provider.', { code: 'config', kind: 'invalid_base_url' });
  }
  if (adapter.requiresApiKey({ baseUrl }) && !apiKey) {
    throw new LLMError('No API key set.', { code: 'config', kind: 'missing_key' });
  }
  model = model || adapter.defaultModel;
  opts.model = model;

  const req = adapter.buildRequest({ apiKey, model, baseUrl, browser, headers, system, messages, maxTokens });
  const streaming = typeof onDelta === 'function' && adapter.streamKind;
  if (streaming) opts.stream = { kind: adapter.streamKind, onDelta };
  const data = await post(req.url, req.headers, streaming ? { ...req.body, stream: true } : req.body);
  return adapter.parseResponse(data, { maxTokens });
}

/** True when this provider setup can take part in a tool-calling turn (the OpenAI-compatible and Anthropic wire formats). */
export function supportsTools(llm) {
  if (!llm || llm.proxyUrl) return false;
  return !!getProviderAdapter(llm.provider)?.toolWire;
}

/** Redacts a tool-calling conversation right before it leaves the process: the system prompt, every message and every tool result. */
export function redactTurn({ system, messages }) {
  return {
    system: typeof system === 'string' ? redact(system) : system,
    messages: (messages || []).map((m) => {
      if (m?.role === 'tool') return { ...m, results: (m.results || []).map((r) => ({ ...r, content: redact(String(r.content ?? '')) })) };
      return m && typeof m.content === 'string' ? { ...m, content: redact(m.content) } : m;
    }),
  };
}

/**
 * One turn of a tool-using conversation. The model either answers (`toolCalls` is empty) or asks for tools to be run;
 * the caller runs them and calls askTurn again with the results. Messages use one neutral shape that each adapter
 * translates to its wire format:
 *   {role:'user'|'assistant', content}  |  {role:'assistant', content, toolCalls:[{id,name,args}]}  |  {role:'tool', results:[{id,name,content}]}
 * Providers without tool support (Gemini here, a proxyUrl) throw an LLMError of kind `unsupported_format`: callers fall back
 * to a single-shot ask().
 * @returns {Promise<{text: string, toolCalls: {id:string,name:string,args:object}[], usage: {input:number,output:number}}>}
 */
export async function askTurn({ provider = 'anthropic', apiKey, model, system, messages, tools = [], toolChoice, proxyUrl, baseUrl, headers, browser = false, fetchImpl, maxTokens = 1024, timeoutMs, signal, retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const adapter = getProviderAdapter(provider);
  if (proxyUrl || !adapter?.toolWire) throw new LLMError(`Tool calling is not available for ${proxyUrl ? 'a proxy' : adapter?.label || provider}.`, { code: 'config', kind: 'unsupported_format' });
  if (baseUrl) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch { throw new LLMError(`The base URL is not a valid URL: "${baseUrl}".`, { code: 'config', kind: 'invalid_base_url' }); }
    if (!/^https?:$/.test(parsed.protocol)) throw new LLMError(`The base URL must start with http:// or https:// (got "${baseUrl}").`, { code: 'config', kind: 'invalid_base_url' });
  }
  if (adapter.requiresBaseUrl({ baseUrl }) && !baseUrl) throw new LLMError('No base URL set for OpenAI-compatible provider.', { code: 'config', kind: 'invalid_base_url' });
  if (adapter.requiresApiKey({ baseUrl }) && !apiKey) throw new LLMError('No API key set.', { code: 'config', kind: 'missing_key' });
  model = model || adapter.defaultModel;
  ({ system, messages } = redactTurn({ system, messages }));
  const wire = adapter.toolWire;
  const req = adapter.buildRequest({ apiKey, model, baseUrl, browser, headers, system, messages: [], maxTokens });
  const body = { ...req.body, messages: undefined };
  if (adapter.id === 'anthropic') { body.system = wire.system(system); body.messages = wire.messages(messages); }
  else body.messages = [{ role: 'system', content: system }, ...wire.messages(messages)];
  if (tools.length) body.tools = wire.tools(tools);
  // 'none': the history still holds tool calls (so the tool list must be sent), but the model must now answer in words.
  if (tools.length && toolChoice === 'none') body.tool_choice = adapter.id === 'anthropic' ? { type: 'none' } : 'none';
  const opts = { timeoutMs: timeoutMs || defaultTimeoutMs(baseUrl), signal, retries, model, sleep };
  const data = await call(fetchImpl || globalThis.fetch, req.url, { method: 'POST', headers: { 'content-type': 'application/json', ...req.headers }, body: JSON.stringify(body) }, opts);
  return wire.parse(data, { maxTokens });
}

/**
 * Tests live connectivity and model availability with a tiny ping request (no retries).
 * Never throws and never exposes credentials.
 */
export async function probeProvider(llm, { fetchImpl, timeoutMs = 15_000, signal } = {}) {
  if (!llm) return { ok: false, status: 'not_configured', kind: 'not_configured', message: 'No AI provider configured.' };
  const adapter = getProviderAdapter(llm.provider);
  const provider = adapter?.id || llm.provider;
  const providerName = llm.providerName || adapter?.label || provider;
  const model = llm.model || adapter?.defaultModel || defaultModel(provider);
  const t0 = Date.now();
  try {
    const reply = await ask({
      ...llm,
      model,
      system: 'Reply with the single word OK.',
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 16,
      retries: 0,
      timeoutMs,
      fetchImpl,
      signal,
    });
    return {
      ok: true,
      status: 'ready',
      provider,
      providerName,
      model,
      latencyMs: Date.now() - t0,
      reply: String(reply).trim().slice(0, 20),
    };
  } catch (e) {
    const kind = classifyLLMError(e);
    return {
      ok: false,
      status: kind === 'network' || kind === 'timeout' || kind === 'server_error' ? 'unavailable' : 'error',
      kind,
      provider,
      providerName,
      model,
      httpStatus: e?.status || null,
      message: redact(String(e?.message || e)),
    };
  }
}
