// Serves a folder of frontend files next to the mikiwame server (`mikiwame serve --static <dir>`).
// It refuses anything that is not plainly a public file inside that folder: dot files and folders
// (.git, .env, .explain), paths that leave the folder (also through symlinks), names that Windows
// silently aliases ("file.", "file ", "file::$DATA"), and the files passed in `deny` (the code index
// and the developer token), whatever folder they live in.
import { realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
};
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const canon = (p) => (CASE_INSENSITIVE ? p.toLowerCase() : p);
const inside = (root, p) => {
  const r = relative(canon(root), canon(p));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};
const realOrResolved = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };

function end(res, status, text, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...headers }).end(text);
}

/**
 * @param {string} dir     the folder to serve
 * @param {object} [o]
 * @param {string[]} [o.deny]  files that must never be served, even if they are inside `dir`
 * @returns {(req, res) => Promise<void>}
 */
export function createStaticHandler(dir, { deny = [] } = {}) {
  const root = realpathSync.native(resolve(dir));
  return async function serveStatic(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    let path;
    try {
      path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return end(res, 400, 'Bad request');
    }
    const segments = path.split(/[\\/]+/).filter(Boolean);
    if (path.includes('\0') || segments.some((s) => s.startsWith('.') || /[. ]$/.test(s) || s.includes(':'))) return end(res, 404, 'not found');
    try {
      let file = join(root, ...segments);
      if (!inside(root, file)) return end(res, 404, 'not found');
      let info = await stat(file);
      if (info.isDirectory()) { file = join(file, 'index.html'); info = await stat(file); }
      if (!info.isFile()) return end(res, 404, 'not found');
      const real = await realpath(file);
      if (!inside(root, real)) return end(res, 404, 'not found'); // a symlink pointing out of the folder
      if (deny.some((d) => canon(realOrResolved(d)) === canon(real))) return end(res, 404, 'not found');
      const body = await readFile(real);
      res.writeHead(200, { 'content-type': TYPES[extname(real).toLowerCase()] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      end(res, 404, 'not found');
    }
  };
}
