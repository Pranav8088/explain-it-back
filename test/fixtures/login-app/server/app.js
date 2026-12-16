// The Harbor server: serves public/ and the JSON API (POST /api/login).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRoutes } from './routes.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

/** A tiny express-like router: router.post(path, ...middleware, handler). Each middleware calls next() to continue. */
export function createRouter() {
  const table = [];
  const add = (method) => (path, ...handlers) => table.push({ method, path, handlers });
  const router = { get: add('GET'), post: add('POST') };
  router.handle = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const route = table.find((r) => r.method === req.method && r.path === url.pathname);
    if (!route) return false;
    req.body = await readJson(req);
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    let i = 0;
    const next = async () => { const h = route.handlers[i++]; if (h) await h(req, res, next); };
    await next();
    return true;
  };
  return router;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

/** extra(req, res) runs first and returns true if it handled the request (used for mikiwame).
 *  transform(relPath, text) optionally rewrites served .js files (used by execution recording). */
export function createLoginServer({ extra, transform } = {}) {
  const router = createRouter();
  registerRoutes(router);
  return http.createServer(async (req, res) => {
    try {
      if (extra && (await extra(req, res))) return;
      try {
        if (await router.handle(req, res)) return;
      } catch {
        // A handler that throws is a server error (500), like any real server, not a missing page.
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"Something went wrong."}');
        return;
      }
      const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[\\/]+/, '') || 'index.html';
      if (path.includes('..')) return res.writeHead(400).end();
      let body = await readFile(join(publicDir, path));
      if (transform && extname(path) === '.js') body = transform(`public/${path.replace(/\\/g, '/')}`, body.toString('utf8'));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
    } catch {
      if (!res.headersSent) res.writeHead(404).end('not found');
    }
  });
}
