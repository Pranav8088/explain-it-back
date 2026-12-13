// Starts the shop: serves public/, the JSON API, and the explain-it-back assistant.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRoutes } from './routes.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

/** A tiny router with the express-like API that routes.js expects. */
export function createRouter() {
  const table = [];
  const add = (method) => (path, handler) => table.push({ method, parts: path.split('/'), handler });
  const router = { get: add('GET'), post: add('POST') };
  router.handle = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/');
    for (const r of table) {
      if (r.method !== req.method || r.parts.length !== parts.length) continue;
      const params = {};
      if (!r.parts.every((p, i) => (p.startsWith(':') ? (params[p.slice(1)] = decodeURIComponent(parts[i])) : p === parts[i]))) continue;
      req.params = params;
      req.body = await readJson(req);
      req.sessionId = req.headers.cookie || 'anon';
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
      await r.handler(req, res);
      return true;
    }
    return false;
  };
  return router;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

/** extra(req, res) runs first and returns true if it handled the request (used for the assistant).
 *  transform(relPath, text) optionally rewrites served .js files (used by execution recording). */
export function createShopServer({ extra, transform } = {}) {
  const router = createRouter();
  registerRoutes(router);
  return http.createServer(async (req, res) => {
    try {
      if (extra && (await extra(req, res))) return;
      if (await router.handle(req, res)) return;
      const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[\\/]+/, '') || 'index.html';
      if (path.includes('..')) return res.writeHead(400).end();
      let body = await readFile(join(publicDir, path));
      // Optional: serve project JavaScript instrumented (execution recording). Same bytes otherwise.
      if (transform && extname(path) === '.js') body = transform(`public/${path.replace(/\\/g, '/')}`, body.toString('utf8'));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
    } catch {
      if (!res.headersSent) res.writeHead(404).end('not found');
    }
  });
}
