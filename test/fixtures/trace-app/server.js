// Fixture: a small CommonJS HTTP backend used to test real execution tracing end to end.
const http = require('node:http');
const { routes } = require('./routes');

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const a = r.path.split('/');
    const b = pathname.split('/');
    if (a.length !== b.length) continue;
    const params = {};
    if (a.every((seg, i) => (seg.startsWith(':') ? (params[seg.slice(1)] = b[i]) : seg === b[i]))) return { handler: r.handler, params };
  }
  return null;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const hit = matchRoute(req.method, url.pathname);
    if (!hit) { res.statusCode = 404; return res.end('not found'); }
    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      const out = await hit.handler({ params: hit.params, body, query: url.searchParams });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out));
    } catch (e) {
      res.statusCode = e.status || 500;
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

module.exports = { createServer };

if (require.main === module) {
  const server = createServer();
  server.listen(Number(process.env.PORT) || 0, '127.0.0.1', () => console.log(`LISTENING ${server.address().port}`));
}
