// Per-file extraction: symbols (with body ranges and doc comments), imports, HTTP routes,
// client-side API calls, and the UI strings / ids / event handlers that link screen elements to code.
import { GENERIC, isKeyword } from './languages.js';

const MAX_BODY_LINES = 120;
const indentOf = (line) => line.match(/^\s*/)[0].replace(/\t/g, '    ').length;

/** Finds where a symbol's body ends using indentation, which works for braces, `end` and Python alike. */
function findEnd(lines, start, indent) {
  let last = start;
  for (let i = start + 1; i < lines.length && i < start + 2000; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    const ind = indentOf(l);
    if (ind <= indent) {
      // End of a multi-line signature, not of the body: `) -> Any:`  `): Promise<T> {`  `) error {`  `) throws X {`
      if (/^\s*\)[^;]*(?::|\{|=>\s*\{?)\s*$/.test(l)) { last = i; continue; }
      // A closing line at the same indent belongs to the symbol: }  end  )  ];  </script>
      if (/^\s*(\}|end\b|\)|\]|<\/)/.test(l)) return i;
      return last; // the body ended (or it was a one-line definition)
    }
    last = i;
  }
  return last;
}

function docComment(lines, start, lang) {
  const out = [];
  let i = start - 1;
  while (i >= 0 && /^\s*@[\w.]+/.test(lines[i])) i--; // skip decorators / annotations
  for (; i >= 0 && out.length < 12; i--) {
    const l = lines[i];
    if (!lang.comment.test(l) && !/^\s*\/\*\*?/.test(l)) break;
    const text = l.replace(lang.comment, '').replace(/\*\/\s*$/, '').trim();
    out.unshift(text);
  }
  if (lang.docstring) {
    const next = (lines[start + 1] || '').trim();
    const m = next.match(/^[rbuRBU]?("""|''')(.*)/);
    if (m) {
      const body = [m[2]];
      for (let j = start + 2; !body.join(' ').includes(m[1]) && j < start + 15 && j < lines.length; j++) body.push(lines[j].trim());
      out.push(body.join(' ').split(m[1])[0]);
    }
  }
  return out.filter(Boolean).join(' ').slice(0, 500);
}

export function extractSymbols(lines, lang = GENERIC) {
  const symbols = [];
  lines.forEach((line, i) => {
    if (line.length > 400) return;
    for (const { kind, re } of lang.symbols) {
      const m = line.match(re);
      if (!m) continue;
      const name = m[2];
      if (!name || isKeyword(name) || /^\d/.test(name)) continue;
      const indent = indentOf(line);
      const end = findEnd(lines, i, indent);
      symbols.push({
        name,
        kind: kind === 'function' && indent > 0 && lang.name === 'python' ? 'method' : kind,
        line: i + 1,
        end: end + 1,
        indent,
        signature: line.trim().slice(0, 200),
        doc: docComment(lines, i, lang),
      });
      break;
    }
  });
  // Parent (class) links: the closest preceding class whose range contains the symbol.
  for (const s of symbols) {
    const parent = symbols.filter((p) => p !== s && p.kind === 'class' && p.line < s.line && p.end >= s.end && p.indent < s.indent).at(-1);
    if (parent) s.parent = parent.name;
  }
  return symbols;
}

export function extractImports(source, lang) {
  const out = new Set();
  for (const re of lang?.imports || []) {
    for (const m of source.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))) if (m[1]) out.add(m[1]);
  }
  return [...out];
}

// ---------- HTTP routes (server side), across frameworks ----------
const ROUTE_RES = [
  // Express, Koa, Fastify, Hono, Elysia, NestJS-style routers
  { re: /\b(?:app|router|server|api|fastify|routes|r|route|hono)\.(get|post|put|patch|delete|all)\(\s*['"`]([^'"`]+)['"`]/gi },
  // NestJS / Spring / Micronaut annotations
  { re: /@(Get|Post|Put|Patch|Delete)(?:Mapping)?\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*['"]([^'"]*)['"]/g },
  { re: /@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?['"]([^'"]+)['"](?:[^)]*method\s*=\s*RequestMethod\.(\w+))?/g, swap: true },
  // Flask, FastAPI, Starlette, Sanic, Bottle
  { re: /@\w+\.route\(\s*['"]([^'"]+)['"](?:[^)]*methods\s*=\s*\[\s*['"](\w+))?/g, swap: true },
  { re: /@\w+\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g },
  // Django
  { re: /\b(?:re_)?path\(\s*r?['"]\^?([^'"$]*)\$?['"]\s*,/g, method: 'ANY', prefix: '/' },
  // ASP.NET
  { re: /\[Http(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)"/g },
  // Go net/http, gin, echo, chi, fiber, gorilla
  { re: /\.(?:HandleFunc|Handle)\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"]+)"/g },
  { re: /\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*"(\/[^"]*)"/g },
  // Rails, Sinatra
  { re: /^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]/gm },
  // Laravel
  { re: /Route::(get|post|put|patch|delete|any)\(\s*['"]([^'"]+)['"]/g },
  // Rust: axum, actix, rocket
  { re: /\.route\(\s*"([^"]+)"\s*,\s*(get|post|put|patch|delete)/g, swap: true },
  { re: /#\[(get|post|put|patch|delete)\(\s*"([^"]+)"/g },
  // Phoenix
  { re: /^\s*(get|post|put|patch|delete)\s+"([^"]+)"\s*,/gm },
];

const lineAt = (source, index) => source.slice(0, index).split('\n').length;

// A prefix declared once for every route in the file.
const FILE_PREFIX = [
  /APIRouter\([^)]*?prefix\s*=\s*['"]([^'"]+)['"]/, // FastAPI
  /Blueprint\([^)]*?url_prefix\s*=\s*['"]([^'"]+)['"]/, // Flask
  /@Controller\(\s*['"]([^'"]+)['"]/, // NestJS
  /@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?['"]([^'"]+)['"][^)]*\)\s*(?:\n\s*@\w+(?:\([^)]*\))?)*\s*\n?\s*(?:public\s+|final\s+|abstract\s+)*class\b/, // Spring class-level
  /\[Route\(\s*"([^"[\]]+)"\s*\)\]\s*(?:\[[^\]]+\]\s*)*(?:public\s+)?(?:sealed\s+)?class\b/, // ASP.NET class-level
];

export function extractRoutes(source) {
  const routes = [];
  const seen = new Set();
  let filePrefix = '';
  let prefixLine = -1;
  for (const re of FILE_PREFIX) {
    const m = source.match(re);
    if (m) { filePrefix = ('/' + m[1]).replace(/\/+/g, '/').replace(/\/$/, ''); prefixLine = lineAt(source, m.index); break; }
  }
  for (const { re, swap, method, prefix } of ROUTE_RES) {
    for (const m of source.matchAll(re)) {
      let [verb, path] = swap ? [m[2], m[1]] : [m[1], m[2]];
      if (method) [verb, path] = [method, m[1]];
      if (path === undefined) continue;
      const line = lineAt(source, m.index);
      if (line === prefixLine) continue; // the class-level mapping itself is a prefix, not a route
      if (prefix && !path.startsWith('/')) path = prefix + path;
      if (!path.startsWith('/') && !path.startsWith('*')) path = '/' + path;
      if (filePrefix && !path.startsWith(filePrefix + '/') && path !== filePrefix) path = (filePrefix + (path === '/' ? '' : path)) || '/';
      const v = String(verb || 'ANY').toUpperCase();
      const key = `${line}:${v}:${path}`;
      if (seen.has(key)) continue; // two patterns can match the same line (e.g. router.get)
      seen.add(key);
      routes.push({ method: v, path, line });
    }
  }
  return routes;
}

/** File-system routing (Next.js, Nuxt, SvelteKit, Remix, Astro): the path is the route. */
export function fileRoute(path) {
  const p = path.replace(/\\/g, '/');
  let m = p.match(/(?:^|\/)(?:src\/)?pages\/(.+)\.(?:jsx?|tsx?|vue|astro|svelte|mdx?)$/);
  if (m) {
    const r = '/' + m[1].replace(/(^|\/)index$/, '').replace(/\[\.\.\.(\w+)\]/g, '*').replace(/\[(\w+)\]/g, ':$1');
    return { method: m[1].startsWith('api/') ? 'ANY' : 'PAGE', path: r === '/' ? '/' : r.replace(/\/$/, '') };
  }
  m = p.match(/(?:^|\/)(?:src\/)?app\/(.*?)\/?(page|route)\.(?:jsx?|tsx?)$/);
  if (m) {
    const r = '/' + m[1].split('/').filter((s) => !/^\(.*\)$/.test(s)).join('/').replace(/\[\.\.\.(\w+)\]/g, '*').replace(/\[(\w+)\]/g, ':$1');
    return { method: m[2] === 'route' ? 'ANY' : 'PAGE', path: r.replace(/\/$/, '') || '/' };
  }
  m = p.match(/(?:^|\/)src\/routes\/(.*?)\/?\+(page|server)\.(?:svelte|js|ts)$/);
  if (m) return { method: m[2] === 'server' ? 'ANY' : 'PAGE', path: ('/' + m[1].replace(/\[(\w+)\]/g, ':$1')).replace(/\/$/, '') || '/' };
  return null;
}

// ---------- Client-side calls to the backend ----------
const CLIENT_RES = [
  { re: /\bfetch\(\s*['"`]([^'"`]+?)(?:\$\{|['"`])(?:\s*,\s*\{[^}]*?method\s*:\s*['"](\w+))?/g, url: 1, method: 2 },
  // anything.post('/path') — axios, ky, Angular HttpClient, custom api wrappers (URL must start with / or http)
  { re: /(?<=[\w$)\]])\.(get|post|put|patch|delete)\s*(?:<[^()]*?>)?\(\s*['"`]((?:\/|https?:\/\/)[^'"`]*?)(?:\$\{|['"`])/gi, url: 2, method: 1 },
  // (options.client ?? client).put({ ..., url: '/path' }) — generated OpenAPI clients (hey-api, openapi-ts, orval)
  { re: /(?<=[\w$)\]])\.(get|post|put|patch|delete)\s*(?:<[^()]*?>)?\(\s*\{[\s\S]{0,400}?\burl\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])/gi, url: 2, method: 1 },
  { re: /\brequests\.(get|post|put|patch|delete)\(\s*f?['"](?:https?:\/\/[^/'"]+)?(\/[^'"{]*)/g, url: 2, method: 1 },
  { re: /\$\.(?:ajax|get|post|getJSON)\(\s*['"]([^'"]+)['"]/g, url: 1 },
  { re: /\b(?:useSWR|useQuery|useFetch)\(\s*(?:\[\s*)?['"`]([^'"`]+?)(?:\$\{|['"`])/g, url: 1 },
  // Request config objects: axios({method, url}), OpenAPI/orval/hey-api generated clients, ky, custom wrappers.
  { re: /\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*(?:\/\/[^\n]*\n\s*)?url\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])/gi, url: 2, method: 1 },
  { re: /\burl\s*:\s*['"`]([^'"`]+?)(?:\$\{|['"`])\s*,\s*method\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/gi, url: 1, method: 2 },
];

export function extractClientCalls(source) {
  const out = [];
  for (const { re, url, method } of CLIENT_RES) {
    for (const m of source.matchAll(re)) {
      let u = m[url];
      if (!u || !/^(\/|https?:\/\/)/.test(u)) continue;
      // Server-side route definitions look the same: @router.get("/x"), app.get('/x', handler).
      const lineStart = source.lastIndexOf('\n', m.index) + 1;
      if (/^\s*@/.test(source.slice(lineStart, m.index))) continue;
      u = u.replace(/^https?:\/\/[^/]+/, '') || '/';
      // fetch() without a readable method is unknown (''); the other helpers name their method.
      const verb = method && m[method] ? m[method] : re === CLIENT_RES[0].re ? '' : 'GET';
      out.push({ method: verb.toUpperCase(), path: u.split('?')[0], line: lineAt(source, m.index), ...(m[0].endsWith('${') ? { partial: true } : {}) });
    }
  }
  return out;
}

// ---------- UI: visible text, ids and event handlers ----------
const UI_ATTR = /\b(?:id|data-testid|data-test|data-cy|aria-label|name|placeholder|title|alt|label|value|android:text|android:contentDescription|Content|Text|Header)\s*=\s*\{?\s*["']([^"'{}<>\n]{1,80})["']/g;
const UI_TEXT = />\s*([^<>{}\n]*[A-Za-z][^<>{}\n]{0,78}?)\s*</g;
const UI_ANDROID_ID = /android:id\s*=\s*"@\+?id\/(\w+)"/g;
const UI_SELECTOR = /(?:getElementById|querySelector(?:All)?|findViewById|\$|jQuery|By\.(?:id|css|cssSelector)|getByTestId|getByRole|getByText|cy\.get)\(\s*(?:R\.id\.)?['"`]?[#.]?([\w-]+(?: [\w-]+)*)/g;
const UI_TEXT_ASSIGN = /\.(?:textContent|innerText|text|label|title)\s*=\s*['"`]([^'"`\n]{2,80})['"`]/g;
const UI_HANDLER = [
  /\bon[A-Z]\w*\s*=\s*\{\s*(?:\([^)]*\)\s*=>\s*)?(?:this\.)?([\w$.]+)(?:\(\s*([\w$.]+))?/g, // React onClick={handleX} / {() => save(id)} / {handleSubmit(onSubmit)}
  /\bon[a-z]+\s*=\s*["']\s*(?:return\s+)?([\w$.]+)\s*\(/g, // HTML onclick="doX()"
  /(?:@|v-on:)\w+(?:\.\w+)*\s*=\s*["']\s*([\w$.]+)/g, // Vue @click="x"
  /\(\w+\)\s*=\s*["']\s*([\w$.]+)\s*\(/g, // Angular (click)="x()"
  /\bon:\w+\s*=\s*\{\s*([\w$.]+)/g, // Svelte on:click={x}
  /addEventListener\(\s*['"]\w+['"]\s*,\s*(?:this\.)?([\w$.]+)\s*[,)]/g, // el.addEventListener('click', x)
  /\.(?:on|click|submit|change)\(\s*(?:['"]\w+['"]\s*,\s*)?([A-Za-z_$][\w$.]*)\s*\)/g, // jQuery $(x).on('click', y)
  /setOnClickListener\s*\{?\s*(?:\w+\s*->\s*)?([\w$.]+)/g, // Android
  /\b(?:Click|Command)\s*=\s*"(?:\{Binding\s+)?([\w.]+)/g, // XAML
];

export function extractUi(source) {
  const strings = [];
  const handlers = [];
  const seen = new Set();
  const add = (text, index) => {
    const t = text.trim().replace(/\s+/g, ' ');
    if (t.length < 2 || /^[\d\W_]+$/.test(t) || /[;=(){}]/.test(t)) return;
    const line = lineAt(source, index);
    const key = t.toLowerCase() + ':' + line;
    if (seen.has(key) || strings.length >= 400) return;
    seen.add(key);
    strings.push({ text: t, line });
  };
  for (const re of [UI_ATTR, UI_ANDROID_ID, UI_SELECTOR, UI_TEXT_ASSIGN]) for (const m of source.matchAll(re)) add(m[1], m.index);
  for (const m of source.matchAll(UI_TEXT)) if (!/^\s*[\w.]+\s*$/.test(m[1]) || /[A-Z]/.test(m[1][0])) add(m[1], m.index + 1);
  for (const re of UI_HANDLER) {
    for (const m of source.matchAll(re)) {
      // m[2] is a wrapped handler: onSubmit={handleSubmit(onSubmit)} -> handleSubmit and onSubmit
      for (const raw of [m[1], m[2]]) {
        const name = raw?.split('.').at(-1);
        if (name && !isKeyword(name) && name.length > 1) handlers.push({ handler: name, line: lineAt(source, m.index) });
      }
    }
  }
  return { strings, handlers };
}

/** Identifiers that are called somewhere in a piece of code: name( ... */
export function calledNames(code) {
  const out = new Set();
  for (const m of code.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*\(/g)) if (!isKeyword(m[1])) out.add(m[1]);
  return out;
}

// ---------- Docs ----------
export function chunkMarkdown(text, maxChars = 1800) {
  const chunks = [];
  let cur = { heading: '', line: 1, text: [] };
  text.split('\n').forEach((l, i) => {
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) {
      if (cur.text.join('').trim()) chunks.push(cur);
      cur = { heading: h[1].trim(), line: i + 1, text: [] };
    }
    cur.text.push(l);
  });
  if (cur.text.join('').trim()) chunks.push(cur);
  return chunks.map((c) => ({ heading: c.heading, line: c.line, text: c.text.join('\n').trim().slice(0, maxChars) }));
}

// ---------- Secrets ----------
const SECRET_LINE = [
  /(api[_-]?key|secret|passw(or)?d|pwd|token|private[_-]?key|client[_-]?secret|access[_-]?key)\w*["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i,
  /\b(sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
export const looksSecret = (line) => SECRET_LINE.some((re) => re.test(line));
export const redact = (text) => text.split('\n').map((l) => (looksSecret(l) ? l.replace(/(["'])[^"']{8,}\1/g, '$1[REDACTED]$1').replace(SECRET_LINE[1], '[REDACTED]').replace(SECRET_LINE[2], '[REDACTED PRIVATE KEY]') : l)).join('\n');

export const MAX_BODY = MAX_BODY_LINES;
