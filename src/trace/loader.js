// ESM loader hooks (run on Node's hooks thread). Rewrites project modules with instrument() as they load.
// The recorder lives on the main thread, so what was (and was not) instrumented is reported back over a MessagePort.
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, relative } from 'node:path';
import { instrument } from './instrument.js';

const SELF = dirname(fileURLToPath(import.meta.url));
let port = null;
let cfg = { root: process.cwd(), exclude: [] };

export function initialize(data) {
  port = data?.port || null;
  cfg = { root: data?.root || process.cwd(), exclude: data?.exclude || [] };
}

/** Project-relative path (forward slashes) if this file should be instrumented, else null. */
export function relativeIfTraceable(root, filename, exclude = []) {
  if (filename.startsWith(SELF)) return null; // never the recorder itself
  const rel = relative(root, filename).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  if (/(^|\/)(node_modules|\.explain|\.git)(\/|$)/.test(rel)) return null;
  if (exclude.some((p) => rel === p || rel.startsWith(p.endsWith('/') ? p : `${p}/`))) return null;
  return rel;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== 'module' || result.source == null || !url.startsWith('file:')) return result;
  let filename;
  try { filename = fileURLToPath(url); } catch { return result; }
  const rel = relativeIfTraceable(cfg.root, filename, cfg.exclude);
  if (!rel) return result;
  const text = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  const out = instrument(text, rel);
  port?.postMessage({ file: rel, functions: out.functions, skipped: out.skipped, whole: out.whole });
  return out.code === text ? result : { ...result, source: out.code };
}
