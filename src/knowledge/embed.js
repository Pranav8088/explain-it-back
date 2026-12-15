// Embedders turn text into vectors. Default: a local, deterministic, offline "hashing" embedder.
// Optional: any OpenAI-compatible /embeddings endpoint (Ollama, LM Studio, vLLM, OpenAI) — only when configured,
// because it sends code to that endpoint.
//
// Honest label for the default: it is lexical-semantic, not a neural model. Identifier sub-tokens, character
// trigrams (subscribe ~ subscription) and a small code-concept lexicon (login ~ sign in ~ authenticate) are hashed
// into a fixed-size vector. It needs no key and no network, and it is the same on every machine.
import { conceptOf, splitTerms } from './util.js';
import { isLocalBaseUrl } from '../provider.js';

const STOP = new Set('the a an and or of to in on for is are be it this that with as by from at if else return const let var function def class new true false null none undefined self this await async public private static void int string'.split(' '));

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function createHashEmbedder({ dim = 256 } = {}) {
  const add = (vec, feature, weight) => {
    const h = fnv1a(feature);
    vec[h % dim] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  return {
    id: `hash-v1-${dim}`,
    dim,
    local: true,
    async embed(texts) { return texts.map((t) => this.embedOne(t)); },
    embedOne(text) {
      const vec = new Float32Array(dim);
      const terms = splitTerms(String(text || '').slice(0, 6000)).filter((t) => !STOP.has(t));
      const tf = new Map();
      for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
      for (const [t, n] of tf) {
        const w = 1 + Math.log(n);
        add(vec, `w:${t}`, w);
        const padded = `#${t}#`;
        if (t.length > 3) for (let i = 0; i + 3 <= padded.length; i++) add(vec, `g:${padded.slice(i, i + 3)}`, 0.25 * w);
        const c = conceptOf(t);
        if (c) add(vec, `c:${c}`, 1.2 * w);
      }
      for (let i = 0; i + 1 < terms.length && i < 400; i++) add(vec, `b:${terms[i]}_${terms[i + 1]}`, 0.35);
      return normalize(vec);
    },
  };
}

/** Any OpenAI-compatible embeddings API: Ollama (http://localhost:11434/v1), LM Studio, vLLM, OpenAI. */
export function createRemoteEmbedder({ baseUrl, apiKey, model, fetchImpl = globalThis.fetch, batch = 32 }) {
  if (!baseUrl || !model) throw new Error('Remote embeddings need EXPLAIN_EMBED_BASE_URL and EXPLAIN_EMBED_MODEL.');
  const url = `${baseUrl.replace(/\/+$/, '')}/embeddings`;
  return {
    id: `remote:${model}`,
    dim: null,
    local: isLocalBaseUrl(baseUrl),
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += batch) {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model, input: texts.slice(i, i + batch).map((t) => String(t).slice(0, 8000)) }),
        });
        if (!res.ok) throw new Error(`embeddings request failed (${res.status})`);
        const data = await res.json();
        for (const d of data.data || []) out.push(normalize(Float32Array.from(d.embedding)));
      }
      if (out.length !== texts.length) throw new Error('embeddings response did not match the request');
      return out;
    },
  };
}

/** Embedder from the environment. Default: local hashing. */
export function embedderFromEnv(env = process.env) {
  const kind = (env.EXPLAIN_EMBEDDINGS || 'hash').toLowerCase();
  if (kind === 'hash' || kind === 'local' || kind === 'off') return createHashEmbedder();
  const baseUrl = env.EXPLAIN_EMBED_BASE_URL || (kind === 'ollama' ? 'http://localhost:11434/v1' : kind === 'openai' ? 'https://api.openai.com/v1' : null);
  const model = env.EXPLAIN_EMBED_MODEL || (kind === 'ollama' ? 'nomic-embed-text' : kind === 'openai' ? 'text-embedding-3-small' : null);
  // Embedding sends code chunks to the endpoint. Away from this machine that needs the developer's explicit opt-in.
  if (!isLocalBaseUrl(baseUrl) && env.EXPLAIN_EMBED_ALLOW_REMOTE !== '1') {
    throw new Error(`Embeddings to ${baseUrl} would send your code off this machine. Set EXPLAIN_EMBED_ALLOW_REMOTE=1 in your own environment to allow it. Using local embeddings instead.`);
  }
  return createRemoteEmbedder({ baseUrl, model, apiKey: env.EXPLAIN_EMBED_API_KEY || (kind === 'openai' ? env.OPENAI_API_KEY : undefined) });
}

export function normalize(vec) {
  let n = 0;
  for (let i = 0; i < vec.length; i++) n += vec[i] * vec[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= n;
  return vec;
}

/** int8 quantisation: 4 bytes of scale + 1 byte per dimension. ~4x smaller, cosine error well under 1%. */
export function quantize(vec) {
  let max = 0;
  for (let i = 0; i < vec.length; i++) max = Math.max(max, Math.abs(vec[i]));
  const scale = max / 127 || 1;
  const buf = new Uint8Array(4 + vec.length);
  new DataView(buf.buffer).setFloat32(0, scale, true);
  const q = new Int8Array(buf.buffer, 4);
  for (let i = 0; i < vec.length; i++) q[i] = Math.round(vec[i] / scale);
  return buf;
}

export function dequantize(blob) {
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const scale = new DataView(u8.buffer, u8.byteOffset, 4).getFloat32(0, true);
  const q = new Int8Array(u8.buffer, u8.byteOffset + 4, u8.length - 4);
  const out = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) out[i] = q[i] * scale;
  return out;
}

export function cosine(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}
