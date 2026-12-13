// Project parsing through the Rust engine (tree-sitter), with the JavaScript extractor as the fallback.
// Both produce the same shape:
//   { files: [{path, lang, symbols: [{name, kind, line, endLine, parent?}], imports: [{spec, kind?, line?}], calls?: [...]}],
//     skipped: [{path, reason}], stats: {files, skipped, bytes, ms, threads?}, via: 'rust'|'js', fallbackReason? }
// The Rust side streams its files in batches, so a very large project is never one JSON document in memory.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runWithFallback, getEngineClient } from './index.js';
import { extractImports, extractSymbols } from '../indexer/extract.js';
import { languageFor } from '../indexer/languages.js';

const RUST_LANGS = /\.(m?js|cjs|jsx|mts|cts|ts|tsx)$/i;
export const supportedByRust = (path) => RUST_LANGS.test(path);

/** The JavaScript extractor, reshaped. Regex-based: it finds what its patterns see (see docs/architecture for the known differences). */
export function parseWithJs({ root, paths, maxBytes = 1_000_000, onProgress, signal }) {
  const t0 = Date.now();
  const files = []; const skipped = []; let bytes = 0;
  paths.forEach((p, i) => {
    if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    const info = languageFor(p);
    if (!info || info.markup) { skipped.push({ path: p, reason: 'unsupported language' }); return; }
    let text;
    try { const full = join(root, p); if (statSync(full).size > maxBytes) { skipped.push({ path: p, reason: 'too large' }); return; } text = readFileSync(full, 'utf8'); } catch (e) { skipped.push({ path: p, reason: `cannot read (${e.code || 'error'})` }); return; }
    bytes += Buffer.byteLength(text);
    const symbols = extractSymbols(text.split(/\r?\n/), info.lang).map((s) => ({ name: s.name, kind: s.kind, line: s.line, endLine: s.end }));
    files.push({ path: p.replace(/\\/g, '/'), lang: info.lang.name, lines: text.split('\n').length, symbols, imports: extractImports(text, info.lang).map((spec) => ({ spec })) });
    if ((i + 1) % 200 === 0) onProgress?.({ done: i + 1, total: paths.length });
  });
  return { files, skipped, stats: { files: files.length, skipped: skipped.length, bytes, ms: Date.now() - t0 } };
}

/**
 * @param {object} o
 * @param {string} o.root @param {string[]} o.paths  project-relative paths
 * @param {object|null} [o.client]  an EngineClient (default: the shared one); null forces JavaScript
 * @param {AbortSignal} [o.signal] @param {(p: {done: number, total: number}) => void} [o.onProgress]
 */
export async function parseProject({ root, paths, client = getEngineClient(), signal, onProgress, threads, maxBytes, timeoutMs = 10 * 60_000 }) {
  const jsPaths = paths.filter((p) => languageFor(p));
  const rustPaths = client ? paths.filter(supportedByRust) : [];
  const rustFiles = [];
  const fallback = () => parseWithJs({ root, paths: jsPaths, maxBytes, onProgress, signal });
  const r = await runWithFallback({
    method: 'index.parse', params: { root, paths: rustPaths, ...(threads ? { threads } : {}), ...(maxBytes ? { maxBytes } : {}) }, client, fallback, signal, timeoutMs,
    onProgress: (d) => { if (d?.kind === 'files') { rustFiles.push(...d.files); onProgress?.({ done: d.done, total: d.total }); } },
  });
  if (r.via !== 'rust') return { ...r.value, via: 'js', fallbackReason: r.fallbackReason };
  // Files the Rust engine does not handle (other languages) still go through the JavaScript extractor, so nothing is dropped.
  const rest = paths.filter((p) => !supportedByRust(p));
  const extra = rest.length ? parseWithJs({ root, paths: rest.filter((p) => languageFor(p)), maxBytes, signal }) : { files: [], skipped: [], stats: { bytes: 0 } };
  return {
    files: [...rustFiles, ...extra.files], skipped: [...(r.value.skipped || []), ...extra.skipped],
    stats: { ...r.value.stats, files: rustFiles.length + extra.files.length, bytes: (r.value.stats?.bytes || 0) + (extra.stats.bytes || 0) },
    via: 'rust', rustFiles: rustFiles.length, jsFiles: extra.files.length,
  };
}
