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

async function readError(res) {
  let detail = res.statusText;
  try {
    const data = await res.json();
    detail = data?.error?.message || data?.message || detail;
  } catch {}
  return new Error(`LLM request failed (${res.status}): ${detail}`);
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
 * @returns {Promise<string>}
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
}) {
  const f = fetchImpl || globalThis.fetch;
  // Last gate before anything leaves the process: whatever built the prompt, secrets are removed here too.
  ({ system, messages } = redactPrompt({ system, messages }));

  if (proxyUrl) {
    const res = await f(proxyUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ system, messages }),
    });
    if (!res.ok) throw await readError(res);
    return (await res.json()).text ?? '';
  }

  if (!apiKey && !(provider === 'openai' && baseUrl)) throw new Error('No API key set.');
  model = model || defaultModel(provider);

  if (provider === 'anthropic') {
    const headers = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    if (browser) headers['anthropic-dangerous-direct-browser-access'] = 'true';
    const res = await f('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages }),
    });
    if (!res.ok) throw await readError(res);
    const data = await res.json();
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  if (provider === 'openai') {
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`; // local servers (e.g. Ollama) need no key
    const res = await f(`${(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, ...messages],
      }),
    });
    if (!res.ok) throw await readError(res);
    const data = await res.json();
    return data.choices?.[0]?.message?.content ?? '';
  }

  throw new Error(`Unknown provider: ${provider}`);
}
