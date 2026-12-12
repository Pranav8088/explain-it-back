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
// A file that is a JS/TS server: imports a server framework or has (req, res) handlers.
const SERVER_FILE = /\b(?:require\(\s*|from\s+)['"](?:express|fastify|koa|@koa\/router|koa-router|hono|restify|@hapi\/hapi|polka|h3|elysia|@nestjs\/[\w-]+|next\/server)['"]|\bexpress\.Router\(|\bRouter\(\s*\)|\(\s*req\s*,\s*res\b|\(\s*request\s*,\s*reply\b/;
// Receivers that are almost always servers, wherever they appear (the demo's `registerRoutes(router)` imports nothing).
const SERVER_RECEIVERS = /^(?:app|router|fastify|hono|server)$/i;
// Named routers (authRouter, userRoutes, adminApp, apiServer) and names front-end HTTP clients also use
// (`const api = axios.create()`): routes only in files that are clearly servers.
const NAMED_SERVER = /^[\w$]*(?:router|routes|app|server)$/i;
const AMBIGUOUS_RECEIVERS = /^(?:api|r|route|routes)$/i;
// `const v1 = express.Router()`, `let app = new Hono()`: whatever the name, it is a router.
const ROUTER_DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>]+\s*)?=\s*(?:await\s+)?(?:express\.Router|Router|express|new\s+(?:express\.)?Router|new\s+Hono|new\s+Koa|new\s+Elysia|Fastify|fastify|polka)\s*\(/g;

/** Is `name.get('/x', handler)` a route definition rather than an HTTP client call? */
function serverReceiver(name, ctx) {
  if (SERVER_RECEIVERS.test(name) || ctx.routers.has(name)) return true;
  return ctx.serverFile && (NAMED_SERVER.test(name) || AMBIGUOUS_RECEIVERS.test(name));
}

const ROUTE_RES = [
  // Express, Koa, Fastify, Hono, Elysia: app.get('/x', handler). A route always has a handler after the path, so
  // `api.get('/cart')` (a client call) and `app.get('env')` (an Express setting) are not routes.
  { re: /(?<![\w$])(?<recv>[A-Za-z_$][\w$]*)\.(?<verb>get|post|put|patch|delete|all)\(\s*['"`](?<path>[^'"`]+)['"`]\s*(?<comma>,)?/gi,
    accept: (m, ctx) => !!m.groups.comma && serverReceiver(m.groups.recv, ctx) },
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
  const ctx = { serverFile: SERVER_FILE.test(source), routers: new Set([...source.matchAll(ROUTER_DECL)].map((m) => m[1])) };
  const found = [];
  for (const { re, swap, method, prefix, accept } of ROUTE_RES) {
    for (const m of source.matchAll(re)) {
      if (accept && !accept(m, ctx)) continue;
      let [verb, path] = m.groups ? [m.groups.verb, m.groups.path] : swap ? [m[2], m[1]] : [m[1], m[2]];
      if (method) [verb, path] = [method, m[1]];
      found.push({ verb, path, index: m.index, prefix });
    }
  }
  // Express chains: router.route('/x').get(list).post(auth, create) — one path, several methods, each with its
  // own handler (the last plain name in its arguments; middleware like `auth` comes first).
  for (const m of source.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\.route\(\s*['"`]([^'"`]+)['"`]\s*\)((?:\s*\.\s*(?:get|post|put|patch|delete|all)\s*\([^;]{0,400}?\))+)/gi)) {
    if (!serverReceiver(m[1], ctx)) continue;
    for (const v of m[3].matchAll(/\.\s*(get|post|put|patch|delete|all)\s*\(([^()]*)\)/gi)) {
      const handlerName = v[2].split(',').map((a) => a.trim()).filter((a) => /^[A-Za-z_$][\w$.]*$/.test(a)).at(-1)?.split('.').at(-1);
      found.push({ verb: v[1], path: m[2], index: m.index, handlerName });
    }
  }
  found.sort((a, b) => a.index - b.index); // source order, whichever pattern found the route
  for (const { verb, path: rawPath, index, prefix, handlerName } of found) {
    if (rawPath === undefined) continue;
    let path = rawPath;
    const line = lineAt(source, index);
    if (line === prefixLine) continue; // the class-level mapping itself is a prefix, not a route
    if (prefix && !path.startsWith('/')) path = prefix + path;
    if (!path.startsWith('/') && !path.startsWith('*')) path = '/' + path;
    if (filePrefix && !path.startsWith(filePrefix + '/') && path !== filePrefix) path = (filePrefix + (path === '/' ? '' : path)) || '/';
    const v = String(verb || 'ANY').toUpperCase();
    const key = `${line}:${v}:${path}`;
    if (seen.has(key)) continue; // two patterns can match the same line (e.g. router.get)
    seen.add(key);
    routes.push({ method: v, path, line, ...(handlerName ? { handlerName } : {}) });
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

/**
 * The code with comments and string literals blanked out (newlines kept), so text like "// call deleteAll()"
 * or 'click save() to continue' is never mistaken for a call. Code inside `${...}` in template literals is kept.
 * Limits (regex-free scanner, no parser): a regex literal containing a quote can blank the rest of its line.
 */
export function codeOnly(src, { hashComments = false } = {}) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      out += src.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
      continue;
    }
    if (hashComments && c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const triple = c !== '`' && src.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      i += quote.length;
      out += ' ';
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src.startsWith(quote, i)) { i += quote.length; break; }
        if (c === '`' && src[i] === '$' && src[i + 1] === '{') {
          let depth = 1;
          const start = i + 2;
          i = start;
          while (i < n && depth) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++; }
          out += ` ${codeOnly(src.slice(start, i - 1), { hashComments })} `;
          continue;
        }
        if (src[i] === '\n') {
          if (!triple && c !== '`') break; // an unterminated one-line string ends with its line
          out += '\n';
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Call sites in a piece of code (comments and strings ignored).
 * @returns {Map<string, {member: boolean}>} member: every call of that name is on an object (`x.save()`, `A::b()`),
 *   so which definition it reaches depends on the object's type, which a regex index cannot know.
 */
export function callSites(code, lang) {
  const out = new Map();
  const clean = codeOnly(code, { hashComments: !!lang?.hashComments });
  for (const m of clean.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*\(/g)) {
    const name = m[1];
    if (isKeyword(name)) continue;
    const before = clean.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:function|def|fn|func|fun|sub|class|new\s+class)\s*\*?\s*$/.test(before)) continue; // a definition, not a call
    const member = /(?:\.|\?\.|->|::)\s*$/.test(before);
    const prev = out.get(name);
    out.set(name, { member: prev ? prev.member && member : member });
  }
  return out;
}

/** Identifiers that are called somewhere in a piece of code: name( ... (comments and strings ignored) */
export function calledNames(code, lang) {
  const out = new Set(callSites(code, lang).keys());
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
// One implementation for the whole product (src/redact.js); re-exported here for existing callers.
export { redact, containsSecret as looksSecret } from '../redact.js';

export const MAX_BODY = MAX_BODY_LINES;
