// Per-file facts for the knowledge graph. Pure: (path, text) in, facts out. Reuses the indexer's extractors.
//
// A file produces:
//   entities  things defined in it (file, symbols, routes, UI events, doc sections, tables, dependencies)
//   edges     relationships fully known from this file alone (CONTAINS, decorator route -> next function...)
//   refs      relationships that name something possibly defined elsewhere (a call by name, an import spec,
//             a client URL). The resolver turns them into edges, with provenance, after all files are known.
//   ui        visible strings / ids / selectors, to find a clicked screen element in the code
//   chunks    retrieval units: one per function/method, class outlines, module-level code, doc sections
import { posix } from 'node:path';
import { chunkMarkdown, extractClientCalls, extractImports, extractRoutes, extractSymbols, extractUi, fileRoute, MAX_BODY, redact } from '../indexer/extract.js';
import { isKeyword, languageFor } from '../indexer/languages.js';
import { sha, TEST_FILE, toPosix } from './util.js';

const CONFIG_FILE = /(^|\/)(package\.json|tsconfig[\w.-]*\.json|jsconfig\.json|pyproject\.toml|setup\.cfg|requirements[\w.-]*\.txt|go\.mod|Cargo\.toml|Gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|Dockerfile|docker-compose[\w.-]*\.ya?ml|\.env\.example|\.env\.sample|[\w.-]+\.(ya?ml|toml|ini|cfg|conf|properties)|schema\.prisma|[\w.-]+\.prisma)$/i;
const MAX_CONFIG_BYTES = 60_000;
const MAX_REFS_PER_SYMBOL = 150;
const WINDOW = 60;

export const isConfigFile = (path) => CONFIG_FILE.test(path) && !/(^|\/)(\.github|node_modules)\//.test(path);

/** What kind of file this is for the knowledge engine, or null if it is not indexed. */
export function classify(path) {
  const info = languageFor(path);
  if (info?.doc) return { kind: 'documentation', info };
  if (isConfigFile(path)) return { kind: 'config', info: null };
  if (!info) return null;
  if (TEST_FILE.test(path)) return { kind: 'test', info };
  return { kind: info.lang ? 'file' : 'markup', info };
}

const SERVICE_PATH = /(^|\/)(services?|usecases?|use_cases|domain|business|managers?|interactors?)\//i;
const DATA_PATH = /(^|\/)(db|dao|daos|repositor(?:y|ies)|models?|stores?|persistence|database|entities|schemas?|migrations?)\/|(^|\/)[\w-]*(store|repository|repo|dao|model|models|db|database)\.[a-z]+$/i;
const CONTROLLER_PATH = /(^|\/)(controllers?|routes?|routers?|handlers?|endpoints?|api|views)\/|(^|\/)[\w-]*(routes?|controller|router|handlers?|views)\.[a-z]+$/i;
const COMPONENT_EXT = /\.(jsx|tsx|vue|svelte|astro)$/i;

function symbolKind(s, path) {
  const sig = s.signature || '';
  if (s.kind === 'class') {
    if (/\b(interface|trait|protocol)\b/.test(sig)) return 'interface';
    if (/\benum\b/.test(sig)) return 'type';
    return 'class';
  }
  if (s.kind === 'type') return /\b(interface|trait)\b/.test(sig) ? 'interface' : 'type';
  if (s.kind === 'method' || (s.parent && s.kind === 'function')) return 'method';
  if (s.kind === 'function' && COMPONENT_EXT.test(path) && /^[A-Z]/.test(s.name)) return 'component';
  if (s.kind === 'value') return 'variable';
  return 'function';
}

function rolesFor(kind, qname, path, fileKind) {
  const roles = {};
  if (fileKind === 'test') roles.test = 'extracted';
  if (kind === 'component') roles.component = 'heuristic';
  if (SERVICE_PATH.test(path) || /Service\b/.test(qname)) roles.service = 'heuristic';
  if (DATA_PATH.test(path) || /(Repository|Repo|Dao|Store|Model)\b/.test(qname)) roles.data_access = 'heuristic';
  if (CONTROLLER_PATH.test(path) || /Controller\b/.test(qname)) roles.controller = 'heuristic';
  return roles;
}

// ---------- imports with the names they bind ----------
/** Local name -> {spec, imported} for JS/TS and Python import statements. Other languages: specs only. */
export function importBindings(text, langName) {
  const out = new Map();
  if (langName === 'javascript') {
    for (const m of text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g)) {
      const clause = m[1];
      const spec = m[2];
      const def = clause.match(/^([A-Za-z_$][\w$]*)\s*(?:,|$)/);
      if (def) out.set(def[1], { spec, imported: 'default' });
      const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (ns) out.set(ns[1], { spec, imported: '*' });
      const named = clause.match(/\{([^}]*)\}/);
      if (named) {
        for (const part of named[1].split(',')) {
          const p = part.trim().replace(/^type\s+/, '');
          if (!p) continue;
          const [imported, local] = p.split(/\s+as\s+/).map((x) => x.trim());
          if (/^[A-Za-z_$][\w$]*$/.test(local || imported)) out.set(local || imported, { spec, imported });
        }
      }
    }
    for (const m of text.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (m[1].startsWith('{')) {
        for (const part of m[1].slice(1, -1).split(',')) {
          const [imported, local] = part.split(':').map((x) => x.trim());
          if (imported) out.set(local || imported, { spec: m[2], imported });
        }
      } else out.set(m[1], { spec: m[2], imported: '*' });
    }
  } else if (langName === 'python') {
    for (const m of text.matchAll(/^\s*from\s+([.\w]+)\s+import\s+\(?([^)\n]+(?:\n[^)\n]+)*?)\)?\s*$/gm)) {
      for (const part of m[2].split(',')) {
        const [imported, local] = part.trim().split(/\s+as\s+/).map((x) => x.trim());
        if (/^\w+$/.test(local || imported || '')) out.set(local || imported, { spec: m[1], imported, from: true });
      }
    }
    for (const m of text.matchAll(/^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?\s*$/gm)) out.set(m[2] || m[1].split('.')[0], { spec: m[1], imported: '*' });
  }
  return out;
}

// ---------- calls (with receiver) ----------
const CALL_RE = /(?<![\w$])(?:(this|self|[A-Za-z_$][\w$]*)\s*(?:\?\.|\.|::|->)\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^<>()\n]*>)?\s*\(/g;
const NOT_CALLS = new Set(['async', 'require', 'import', 'super', 'print', 'println', 'printf', 'len', 'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'range', 'isinstance', 'console', 'typeof', 'instanceof', 'assert', 'expect', 'describe', 'it', 'test']);

export function callSites(code, firstLine) {
  const out = [];
  const seen = new Set();
  code.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|#(?!\[)|\*|\/\*)/.test(line)) return; // comments
    const clean = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""'); // string contents are not calls
    for (const m of clean.matchAll(CALL_RE)) {
      const name = m[2];
      if (isKeyword(name) || NOT_CALLS.has(name) || /^\d/.test(name)) continue;
      const receiver = m[1] || null;
      const key = `${receiver || ''}.${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, receiver, line: firstLine + i });
    }
  });
  return out;
}

// ---------- data access ----------
const SQL_IN_STRING = /(["'`])((?:\\.|(?!\1)[\s\S]){0,2000}?)\1/g;
const SQL_TABLE = /\b(select\b[\s\S]{0,400}?\bfrom|delete\s+from|insert\s+(?:or\s+\w+\s+)?into|update|join|merge\s+into|truncate(?:\s+table)?)\s+[`"[]?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)?)/gi;
const ORM_RULES = [
  { re: /\bprisma\.(\w+)\.(findMany|findFirst|findUnique|findUniqueOrThrow|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany)\b/g, table: 1, op: 2 },
  { re: /\b([A-Z]\w*)\.objects\.(filter|get|all|exclude|values|count|create|update|delete|bulk_create|get_or_create|update_or_create)\b/g, table: 1, op: 2 },
  { re: /\bsession\.query\(\s*([A-Z]\w*)/g, table: 1, op: null },
  { re: /\b(?:knex|db|trx)\(\s*['"](\w+)['"]\s*\)(?:\.\w+\()?/g, table: 1, op: null },
  { re: /\b(?:db|database|client)\.collection\(\s*['"](\w+)['"]\s*\)\.(find|findOne|aggregate|count\w*|insert\w*|update\w*|delete\w*|replace\w*)/g, table: 1, op: 2 },
  { re: /\b([A-Z]\w*)\.(find|findOne|findById|findAll|findByPk|where|create|insertMany|updateOne|updateMany|deleteOne|deleteMany|destroy|save|bulkCreate)\(/g, table: 1, op: 2 },
];
const WRITES = /^(insert|update|delete|merge|truncate|create|createMany|upsert|updateMany|deleteMany|bulk_create|get_or_create|update_or_create|insert\w*|update\w*|delete\w*|replace\w*|updateOne|deleteOne|destroy|save|bulkCreate|insertMany)/i;

export function dataAccess(code, firstLine) {
  const out = [];
  const seen = new Set();
  const lineAt = (idx) => firstLine + code.slice(0, idx).split('\n').length - 1;
  for (const s of code.matchAll(SQL_IN_STRING)) {
    const body = s[2];
    if (!/\b(select|insert|update|delete|merge|truncate)\b/i.test(body)) continue;
    for (const m of body.matchAll(SQL_TABLE)) {
      const table = m[2].split('.').pop().toLowerCase();
      if (['set', 'where', 'values', 'select', 'dual'].includes(table)) continue;
      const write = /^(delete|insert|update|merge|truncate)/i.test(m[1]);
      const key = `${table}:${write}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ table, type: write ? 'MODIFIES' : 'QUERIES', provenance: 'extracted', via: 'sql', line: lineAt(s.index) });
    }
  }
  for (const rule of ORM_RULES) {
    for (const m of code.matchAll(rule.re)) {
      const table = m[rule.table].toLowerCase();
      if (rule === ORM_RULES[5] && (/(Service|Controller|Client|Api|API|Factory|Helper|Utils?|Manager|Handler|Router|Error)$/.test(m[1]) || ['Object', 'Array', 'JSON', 'Math', 'Promise', 'Date', 'Number', 'String', 'Reflect', 'Map', 'Set'].includes(m[1]))) continue;
      const op = rule.op ? m[rule.op] : 'query';
      const write = WRITES.test(op);
      const key = `${table}:${write}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // A literal collection name is read from the code; a model class name is a naming guess for its table.
      const literal = rule === ORM_RULES[3] || rule === ORM_RULES[4];
      out.push({ table, type: write ? 'MODIFIES' : 'QUERIES', provenance: literal ? 'extracted' : 'heuristic', via: 'orm', line: lineAt(m.index) });
    }
  }
  return out;
}

const ENV_RE = /\b(?:process\.env\.([A-Z][A-Z0-9_]{2,})|process\.env\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]|os\.environ(?:\.get)?\[?\(?\s*['"]([A-Z][A-Z0-9_]{2,})['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]|System\.getenv\(\s*"([A-Z][A-Z0-9_]{2,})"|ENV\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]|getenv\(\s*"([A-Z][A-Z0-9_]{2,})")/g;
const RESPONSE_RE = /\bres\.(json|send|end|render|redirect|status|sendFile)\(|\breturn\s+(Response|NextResponse|new Response|jsonify|render|redirect|JSONResponse|HttpResponse|JsonResponse|ResponseEntity|Ok|ok\(|c\.JSON|json\.)|\bctx\.body\s*=|\bc\.(JSON|String|HTML)\(|\breply\.(send|code)\(|\bw\.Write(Header)?\(|\bjson\.NewEncoder\(|\brender\s+json:|\bResults\.\w+\(/;
const CONSUMES_RE = /\.json\(\)|\.text\(\)|\.then\(|\bresponse\.(data|status)\b|\bres\.(ok|status)\b|\bdata\./;

/** Extracts the class/interface names a class declaration extends or implements. */
export function inheritance(signature, langName) {
  const out = [];
  const names = (s) => s.split(',').map((x) => x.trim().replace(/<.*$/, '').replace(/\(.*$/, '').split('.').pop()).filter((x) => /^[A-Za-z_]\w*$/.test(x));
  const ext = signature.match(/\bextends\s+([\w.<>, ]+?)(?=\s+implements\b|\s*\{|\s*$)/);
  const impl = signature.match(/\bimplements\s+([\w.<>, ]+?)(?=\s*\{|\s*$)/);
  if (ext) for (const n of names(ext[1])) out.push({ type: 'EXTENDS', name: n, provenance: 'extracted' });
  if (impl) for (const n of names(impl[1])) out.push({ type: 'IMPLEMENTS', name: n, provenance: 'extracted' });
  if (!ext && !impl) {
    const py = langName === 'python' && signature.match(/^\s*class\s+\w+\s*\(([^)]*)\)/);
    if (py) for (const n of names(py[1]).filter((x) => !['object', 'ABC', 'Protocol'].includes(x))) out.push({ type: 'EXTENDS', name: n, provenance: 'extracted' });
    const rb = langName === 'ruby' && signature.match(/^\s*class\s+[\w:]+\s*<\s*([\w:]+)/);
    if (rb) out.push({ type: 'EXTENDS', name: rb[1].split('::').pop(), provenance: 'extracted' });
    const colon = ['csharp', 'kotlin', 'swift', 'dart', 'c'].includes(langName) && signature.match(/\b(?:class|struct|interface|object|record)\s+\w+(?:<[^>]*>)?\s*(?:\([^)]*\))?\s*:\s*([^{]+)/);
    if (colon) {
      // C#: "IFoo" is an interface by convention; Kotlin/Swift: the first supertype is usually the class. Guesses: heuristic.
      names(colon[1]).forEach((n, i) => out.push({ type: /^I[A-Z]/.test(n) || (i > 0 && langName !== 'c') ? 'IMPLEMENTS' : 'EXTENDS', name: n, provenance: 'heuristic' }));
    }
  }
  return out;
}

const INLINE_FN = /=>|\bfunction\b|\blambda\b|\bdef\b|\bfunc\b|\|[^|]*\|\s*\{/;

/** Arguments after the route path on a registration line: identifiers, in order (middleware..., handler). */
function registrationArgs(lineText) {
  const after = lineText.split(/['"`]\s*,/).slice(1).join(',');
  if (!after) return { names: [], inline: false };
  const inline = INLINE_FN.test(after);
  const names = [];
  for (const m of after.matchAll(/(?<![\w$.'"`])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?=[,)]|$)/g)) {
    const parts = m[1].split('.');
    const name = parts.at(-1);
    if (isKeyword(name) || ['req', 'res', 'next', 'ctx', 'request', 'response', 'true', 'false', 'null', 'undefined', 'async'].includes(name)) continue;
    names.push({ name, receiver: parts.length > 1 ? parts.at(-2) : null });
  }
  return { names, inline };
}

/** End of an inline handler that starts on `start` (0-based): the line that closes the registration call. */
function inlineEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length && i < start + 200; i++) {
    for (const ch of lines[i].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '')) {
      if (ch === '(' || ch === '{' || ch === '[') depth++;
      else if (ch === ')' || ch === '}' || ch === ']') depth--;
    }
    if (depth <= 0) return i;
  }
  return start;
}

const ALLMAN_LANGS = new Set(['csharp']);
const NOT_A_DECLARATION = /^\s*(?:return|throw|await|yield|else|using|new|var|if|while|for|foreach|switch|lock|case|goto)\b/;

/** Index of the `}` closing the first `{` at or after (line, col); strings, chars and comments are skipped. -1 if none. */
function matchBrace(lines, line, limit = 3000) {
  let depth = 0;
  let opened = false;
  let block = false;
  for (let i = line; i < lines.length && i < line + limit; i++) {
    const l = lines[i];
    for (let k = 0; k < l.length; k++) {
      const ch = l[k];
      if (block) { if (ch === '*' && l[k + 1] === '/') { block = false; k++; } continue; }
      if (ch === '/' && l[k + 1] === '/') break;
      if (ch === '/' && l[k + 1] === '*') { block = true; k++; continue; }
      if (ch === '"' || ch === "'") {
        const verbatim = ch === '"' && l[k - 1] === '@';
        for (k++; k < l.length; k++) {
          if (l[k] === '\\' && !verbatim) k++;
          else if (l[k] === ch) { if (verbatim && l[k + 1] === '"') k++; else break; }
        }
        continue;
      }
      if (ch === '{') { depth++; opened = true; } else if (ch === '}' && opened && --depth === 0) return i;
      else if (ch === ';' && !opened && depth === 0) return -1; // a declaration without a body
    }
  }
  return -1;
}

/**
 * The shared extractor finds where a body ends from indentation. C# is usually written with the opening brace on its own line
 * at the declaration's indent, which that rule reads as "the body is empty": a method then has no calls and no class parent.
 * For such languages the real body is found by matching braces, nested keyword lines are dropped (`return Ok(...)` is not a
 * method) and parent links are rebuilt. Other languages are returned untouched.
 */
export function repairAllman(symbols, lines, langName) {
  if (!ALLMAN_LANGS.has(langName)) return symbols;
  const kept = symbols.filter((s) => !(s.kind === 'method' && NOT_A_DECLARATION.test(s.signature)));
  for (const s of kept) {
    const close = matchBrace(lines, s.line - 1);
    if (close >= s.line - 1 && close + 1 > s.end) s.end = close + 1;
  }
  // A "method" that sits inside another method's body is a call spread over several lines, not a declaration.
  const out = kept.filter((s) => s.kind !== 'method' || !kept.some((p) => p !== s && p.kind === 'method' && p.line < s.line && p.end >= s.end));
  for (const s of out) {
    delete s.parent;
    const parent = out.filter((p) => p !== s && p.kind === 'class' && p.line < s.line && p.end >= s.end && p.indent < s.indent).at(-1);
    if (parent) s.parent = parent.name;
  }
  // Attributes ([HttpPost("login")], [EnableRateLimiting("auth")], [Authorize]) are part of what a member does: show them with it.
  for (const s of out) {
    let first = s.line;
    while (first > 1 && s.line - first < 8 && /^\s*\[[^\]]*\]\s*$/.test(lines[first - 2])) first--;
    s.line = first;
  }
  return out;
}

function dedupeId(seen, id) {
  const n = (seen.get(id) || 0) + 1;
  seen.set(id, n);
  return n === 1 ? id : `${id}~${n}`;
}

const DEP_MANIFESTS = {
  'package.json': (text) => {
    try {
      const pkg = JSON.parse(text);
      return Object.entries({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }).map(([name, version]) => ({ name, version: String(version), ecosystem: 'npm', dev: !!pkg.devDependencies?.[name] }));
    } catch { return []; }
  },
  'requirements.txt': (text) => text.split('\n').map((l) => l.trim().match(/^([A-Za-z0-9][\w.-]*)(\[.*\])?\s*([<>=!~].*)?$/)).filter(Boolean).map((m) => ({ name: m[1].toLowerCase(), version: m[3] || '', ecosystem: 'pypi' })),
  'go.mod': (text) => [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+(v[\w.+-]+)/gm)].map((m) => ({ name: m[1], version: m[2], ecosystem: 'go' })),
  'Cargo.toml': (text) => [...(text.split(/^\[dependencies\]/m)[1] || '').split(/^\[/m)[0].matchAll(/^([\w-]+)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/gm)].map((m) => ({ name: m[1], version: m[2] || m[3] || '', ecosystem: 'cargo' })),
  Gemfile: (text) => [...text.matchAll(/^\s*gem\s+['"]([\w-]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)].map((m) => ({ name: m[1], version: m[2] || '', ecosystem: 'gem' })),
  'composer.json': (text) => { try { const c = JSON.parse(text); return Object.entries({ ...c.require, ...c['require-dev'] }).map(([name, version]) => ({ name, version: String(version), ecosystem: 'composer' })); } catch { return []; } },
  'pyproject.toml': (text) => [...text.matchAll(/^\s*["']([A-Za-z0-9][\w.-]*)(?:\[[^\]]*\])?\s*[<>=!~]?[^"']*["']\s*,?\s*$/gm)].map((m) => ({ name: m[1].toLowerCase(), version: '', ecosystem: 'pypi' })),
};
export const EXTERNAL_SDKS = /^(stripe|@stripe\/|twilio|@sendgrid\/|sendgrid|aws-sdk|@aws-sdk\/|boto3|botocore|openai|@anthropic-ai\/|anthropic|firebase|firebase-admin|@supabase\/|@google-cloud\/|google-cloud-|@azure\/|azure-|algoliasearch|@sentry\/|sentry-sdk|@slack\/|slack-sdk|nodemailer|mailgun|@octokit\/|paypal|braintree|plaid|auth0|@auth0\/|@clerk\/|resend|posthog|mixpanel|segment|analytics-node)/i;
export const DB_DRIVERS = /^(pg|postgres|mysql2?|sqlite3?|better-sqlite3|mongodb|mongoose|redis|ioredis|@prisma\/client|prisma|sequelize|typeorm|knex|drizzle-orm|psycopg2?(-binary)?|sqlalchemy|pymongo|django|peewee|asyncpg|aiosqlite|gorm\.io\/gorm|database\/sql|activerecord|diesel|sqlx)$/i;

/**
 * @param {string} path  repo-relative, forward slashes
 * @param {string} raw   file contents
 * @returns {null|{file, entities, edges, refs, ui, chunks}}
 */
export function extractFacts(path, raw) {
  path = toPosix(path);
  const cls = classify(path);
  if (!cls) return null;
  const text = redact(raw);
  const lines = text.split(/\r?\n/);
  const fileId = `file:${path}`;
  const lang = cls.info?.lang?.name || (cls.kind === 'config' ? 'config' : cls.kind === 'documentation' ? 'markdown' : 'markup');
  const file = { path, kind: cls.kind, lang, lines: lines.length };
  const entities = [];
  const edges = [];
  const refs = [];
  const ui = [];
  const chunks = [];
  const ids = new Map();
  let imports = [];
  const base = { file: path, lang, origin_file: path };
  const fileEntity = { id: fileId, kind: cls.kind === 'markup' ? 'file' : cls.kind, name: posix.basename(path), qname: path, start_line: 1, end_line: lines.length, signature: '', doc: '', parent_id: `dir:${posix.dirname(path)}`, content_hash: sha(text), roles: cls.kind === 'test' ? { test: 'extracted' } : {}, provenance: 'extracted', ...base, data: {} };
  entities.push(fileEntity);
  edges.push({ src: `dir:${posix.dirname(path)}`, dst: fileId, type: 'CONTAINS', provenance: 'extracted', line: null });
  const chunk = (c) => chunks.push({ file: path, lang, origin_file: path, ...c });

  // ---------- documentation ----------
  if (cls.kind === 'documentation') {
    const adr = /(^|\/)(adr|adrs|decisions?|rfcs?)(\/|$)|(^|\/)\d{3,4}-[\w-]+\.md$/i.test(path);
    fileEntity.data = { adr };
    const sections = chunkMarkdown(text);
    sections.forEach((s, i) => {
      const end = (sections[i + 1]?.line || lines.length + 1) - 1;
      const id = dedupeId(ids, `doc:${path}#${i}`);
      entities.push({ id, kind: 'doc', name: s.heading || posix.basename(path), qname: `${path}#${s.heading}`, start_line: s.line, end_line: end, signature: s.heading, doc: '', parent_id: fileId, content_hash: sha(s.text), roles: {}, provenance: 'extracted', ...base, data: { adr } });
      edges.push({ src: fileId, dst: id, type: 'CONTAINS', provenance: 'extracted', line: s.line });
      chunk({ id: `${id}::0`, entity_id: id, start_line: s.line, end_line: end, kind: adr ? 'adr' : 'doc', name: s.heading || path, text: s.text });
      const seen = new Set();
      for (const m of s.text.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`/g)) {
        const name = m[1].split('.').pop();
        if (name.length < 4 || seen.has(name)) continue;
        seen.add(name);
        refs.push({ src: id, type: 'DOCUMENTS', target_name: name, line: s.line, data: { mention: 'symbol' } });
      }
      for (const m of s.text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|java|kt|rb|php|rs|cs|swift|dart|vue|svelte|ex|scala|c|cpp|h|sql))\b/g)) {
        if (seen.has(m[1])) continue;
        seen.add(m[1]);
        refs.push({ src: id, type: 'DOCUMENTS', target_name: m[1], line: s.line, data: { mention: 'path' } });
      }
    });
    return finish();
  }

  // ---------- configuration (and dependency manifests) ----------
  if (cls.kind === 'config') {
    if (raw.length <= MAX_CONFIG_BYTES) chunk({ id: `${fileId}::0`, entity_id: fileId, start_line: 1, end_line: Math.min(lines.length, 200), kind: 'config', name: path, text: lines.slice(0, 200).join('\n') });
    const manifest = DEP_MANIFESTS[posix.basename(path)] || (/^requirements[\w.-]*\.txt$/.test(posix.basename(path)) ? DEP_MANIFESTS['requirements.txt'] : null);
    if (manifest) {
      for (const d of manifest(raw)) {
        const id = dedupeId(ids, `dep:${path}#${d.name}`);
        const roles = {};
        if (EXTERNAL_SDKS.test(d.name)) roles.external_integration = 'heuristic';
        if (DB_DRIVERS.test(d.name)) roles.database_driver = 'heuristic';
        entities.push({ id, kind: 'dependency', name: d.name, qname: d.name, start_line: null, end_line: null, signature: `${d.name} ${d.version}`.trim(), doc: '', parent_id: fileId, content_hash: sha(`${d.name}@${d.version}`), roles, provenance: 'extracted', ...base, data: { version: d.version, ecosystem: d.ecosystem, dev: !!d.dev } });
        edges.push({ src: fileId, dst: id, type: 'CONTAINS', provenance: 'extracted', line: null });
      }
    }
    // Prisma schema: each model is a table.
    if (/\.prisma$/.test(path)) {
      for (const m of text.matchAll(/^model\s+(\w+)\s*\{/gm)) {
        const line = text.slice(0, m.index).split('\n').length;
        const id = dedupeId(ids, `table:${m[1].toLowerCase()}@${path}`);
        entities.push({ id, kind: 'db_table', name: m[1].toLowerCase(), qname: m[1], start_line: line, end_line: line, signature: m[0], doc: '', parent_id: fileId, content_hash: sha(m[0]), roles: {}, provenance: 'extracted', ...base, data: { declared: true, via: 'prisma' } });
      }
    }
    return finish();
  }

  // ---------- code and markup ----------
  const langDef = cls.info.lang;
  const fileRoles = rolesFor('file', '', path, cls.kind);
  fileEntity.roles = { ...fileEntity.roles, ...fileRoles };

  // Symbols
  const raws = langDef ? repairAllman(extractSymbols(lines, langDef), lines, langDef.name) : [];
  const symByRaw = new Map();
  const qnameOf = (s) => (s.parent ? `${s.parent}.${s.name}` : s.name);
  for (const s of raws) {
    const kind = symbolKind(s, path);
    const qname = qnameOf(s);
    const id = dedupeId(ids, `sym:${path}#${qname}`);
    const body = lines.slice(s.line - 1, s.end).join('\n');
    const roles = rolesFor(kind, qname, path, cls.kind);
    const e = { id, kind, name: s.name, qname, start_line: s.line, end_line: s.end, signature: s.signature, doc: s.doc || '', parent_id: fileId, content_hash: sha(body), roles, provenance: 'extracted', ...base, data: {} };
    symByRaw.set(s, e);
    entities.push(e);
  }
  // Parent links: a method belongs to the closest enclosing class entity.
  for (const s of raws) {
    const e = symByRaw.get(s);
    if (!s.parent) continue;
    const parent = raws.filter((p) => p !== s && p.name === s.parent && p.line < s.line && p.end >= s.end).at(-1);
    if (parent) e.parent_id = symByRaw.get(parent).id;
  }
  const symbols = raws.map((s) => symByRaw.get(s));
  for (const e of symbols) edges.push({ src: e.parent_id, dst: e.id, type: 'CONTAINS', provenance: 'extracted', line: e.start_line });
  const callable = symbols.filter((e) => !['class', 'interface', 'type'].includes(e.kind));
  /** Innermost function/method containing a line. */
  const enclosing = (line) => callable.filter((e) => e.start_line <= line && e.end_line >= line).sort((a, b) => (a.end_line - a.start_line) - (b.end_line - b.start_line))[0] || null;

  // Inheritance
  for (const e of symbols) {
    if (!['class', 'interface'].includes(e.kind)) continue;
    for (const h of inheritance(e.signature, lang)) refs.push({ src: e.id, type: h.type, target_name: h.name, line: e.start_line, provenance: h.provenance });
  }

  // Imports
  const specs = langDef ? extractImports(text, langDef) : [];
  if (cls.kind === 'markup' || /\.(html?|vue|svelte|astro|erb|ejs|hbs|njk|php|cshtml|razor)$/i.test(path)) {
    for (const m of text.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"'?#]+)/gi)) specs.push(m[1]);
  }
  const bindings = importBindings(text, langDef?.name);
  const lineOfSpec = (spec) => { const i = text.indexOf(spec); return i < 0 ? null : text.slice(0, i).split('\n').length; };
  for (const spec of new Set(specs)) refs.push({ src: fileId, type: 'IMPORTS', target_name: spec, line: lineOfSpec(spec), data: { spec } });
  imports = [...bindings].map(([local, b]) => ({ local, ...b }));

  // Calls / tests / data access / env, per callable symbol
  const isTest = cls.kind === 'test';
  for (const e of callable) {
    if (e.end_line - e.start_line > 2000) continue;
    // From the signature line on: one-line definitions (`function run() { return go(); }`) call things there too.
    // The definition's own name on that line is not a call (filtered below).
    const bodyLines = lines.slice(e.start_line - 1, Math.min(e.end_line, e.start_line + 1500));
    const body = bodyLines.join('\n');
    let n = 0;
    for (const c of callSites(body, e.start_line)) {
      if (c.name === e.name && !c.receiver) continue;
      if (++n > MAX_REFS_PER_SYMBOL) break;
      refs.push({ src: e.id, type: isTest ? 'TESTS' : 'CALLS', target_name: c.name, line: c.line, data: { receiver: c.receiver } });
    }
    for (const d of dataAccess(body, e.start_line)) {
      refs.push({ src: e.id, type: d.type, target_name: d.table, line: d.line, provenance: d.provenance, data: { via: d.via } });
      e.roles.data_access = d.provenance === 'extracted' ? 'extracted' : e.roles.data_access || 'heuristic';
    }
    for (const m of body.matchAll(ENV_RE)) {
      const key = m.slice(1).find(Boolean);
      refs.push({ src: e.id, type: 'USES', target_name: `env:${key}`, line: e.start_line + body.slice(0, m.index).split('\n').length - 1, provenance: 'extracted', data: { config: key } });
    }
    if (RESPONSE_RE.test(body)) e.data.sendsResponse = true;
    if (CONSUMES_RE.test(body)) e.data.consumesResponse = true;
  }

  // Bare-specifier imports: dependencies and external integrations.
  for (const spec of new Set(specs)) {
    if (/^(\.|\/|@\/|~\/)/.test(spec) || /\.(js|mjs|cjs|ts|css|html?)$/i.test(spec)) continue; // a project file, not a package
    if (/^(node:|[a-z]+:)/.test(spec)) continue;
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    if (pkg) refs.push({ src: fileId, type: 'USES', target_name: `pkg:${pkg}`, line: lineOfSpec(spec), provenance: 'extracted', data: { package: pkg } });
  }

  // Global middleware: app.use(fn) / router.use('/x', fn)
  for (const m of text.matchAll(/\b(?:app|router|server|api)\.use\(\s*(?:['"`][^'"`]*['"`]\s*,\s*)?([A-Za-z_$][\w$.]*)\s*(?:\(|[,)])/g)) {
    const name = m[1].split('.').pop();
    if (['express', 'json', 'urlencoded', 'static', 'cors'].includes(name)) continue;
    refs.push({ src: fileId, type: 'USES', target_name: name, line: text.slice(0, m.index).split('\n').length, data: { role: 'middleware' } });
  }

  // Routes
  const fileRoutes = extractRoutes(text);
  const routeLines = new Set(fileRoutes.map((r) => r.line));
  const fr = fileRoute(path);
  const allRoutes = [...fileRoutes.map((r) => ({ ...r, fileBased: false })), ...(fr ? [{ ...fr, line: 1, fileBased: true }] : [])];
  for (const r of allRoutes) {
    const id = dedupeId(ids, `route:${path}#${r.method} ${r.path}`);
    const lineText = lines[r.line - 1] || '';
    const route = { id, kind: 'route', name: `${r.method} ${r.path}`, qname: `${r.method} ${r.path}`, start_line: r.line, end_line: r.line, signature: lineText.trim().slice(0, 200), doc: '', parent_id: fileId, content_hash: sha(lineText), roles: { controller: 'extracted' }, provenance: 'extracted', ...base, data: { method: r.method, path: r.path, fileBased: r.fileBased } };
    entities.push(route);
    edges.push({ src: fileId, dst: id, type: 'CONTAINS', provenance: 'extracted', line: r.line });
    if (r.method === 'PAGE') route.data.page = true;
    if (r.fileBased) {
      const h = symbols.find((s) => /^(default|GET|POST|PUT|PATCH|DELETE|handler|load|loader|action|Page)$/.test(s.name));
      if (h) edges.push({ src: id, dst: h.id, type: 'ROUTES_TO', provenance: 'framework-rule', line: h.start_line, data: { role: 'handler' } });
      else if (symbols[0]) edges.push({ src: id, dst: symbols[0].id, type: 'ROUTES_TO', provenance: 'heuristic', line: symbols[0].start_line, data: { role: 'handler', note: 'first function in a file-based route' } });
      continue;
    }
    if (/^\s*(@|#\[|\[)/.test(lineText)) {
      // Decorator / annotation route: the next function within a few lines handles it.
      const h = symbols.find((s) => s.start_line > r.line && s.start_line <= r.line + 6 && !['class', 'interface', 'type'].includes(s.kind));
      if (h) {
        edges.push({ src: id, dst: h.id, type: 'ROUTES_TO', provenance: 'framework-rule', line: h.start_line, data: { role: 'handler' } });
        // Other decorators on the same function are middleware (auth checks, guards, rate limits).
        for (let l = h.start_line - 1; l >= Math.max(1, r.line - 4); l--) {
          if (l === r.line) continue;
          const d = (lines[l - 1] || '').match(/^\s*@([A-Za-z_][\w.]*)/);
          if (!d) continue;
          const name = d[1].split('.').pop();
          if (/^(app|router|api|bp|blueprint)$/i.test(d[1].split('.')[0]) || /^(Get|Post|Put|Patch|Delete|RequestMapping|\w+Mapping|staticmethod|classmethod|property|override)$/i.test(name)) continue;
          const guard = (lines[l - 1] || '').match(/@UseGuards\(\s*([\w.]+)/);
          refs.push({ src: null, dst: id, direction: 'in', type: 'HANDLES', target_name: guard ? guard[1].split('.').pop() : name, line: l, data: { role: 'middleware', decorator: true } });
        }
      }
      continue;
    }
    const { names, inline } = registrationArgs(lineText);
    if (inline) {
      // The handler is written inline: the route itself carries the handler code.
      const endIdx = inlineEnd(lines, r.line - 1);
      route.end_line = endIdx + 1;
      route.content_hash = sha(lines.slice(r.line - 1, endIdx + 1).join('\n'));
      route.data.inlineHandler = true;
      const body = lines.slice(r.line - 1, endIdx + 1).join('\n');
      for (const c of callSites(body, r.line)) {
        if (/^(get|post|put|patch|delete|all|route|use)$/.test(c.name) && c.line === r.line) continue;
        refs.push({ src: id, type: 'CALLS', target_name: c.name, line: c.line, data: { receiver: c.receiver } });
      }
      for (const d of dataAccess(body, r.line)) refs.push({ src: id, type: d.type, target_name: d.table, line: d.line, provenance: d.provenance, data: { via: d.via } });
      if (RESPONSE_RE.test(body)) route.data.sendsResponse = true;
      for (const n of names) refs.push({ src: null, dst: id, direction: 'in', type: 'HANDLES', target_name: n.name, line: r.line, data: { role: 'middleware', receiver: n.receiver } });
    } else if (names.length) {
      const handler = names.at(-1);
      refs.push({ src: id, type: 'ROUTES_TO', target_name: handler.name, line: r.line, data: { role: 'handler', receiver: handler.receiver } });
      for (const n of names.slice(0, -1)) refs.push({ src: null, dst: id, direction: 'in', type: 'HANDLES', target_name: n.name, line: r.line, data: { role: 'middleware', receiver: n.receiver } });
    } else {
      const enc = enclosing(r.line);
      if (enc) edges.push({ src: id, dst: enc.id, type: 'ROUTES_TO', provenance: 'heuristic', line: r.line, data: { role: 'handler', note: 'registered inside this function; handler not named on the line' } });
    }
  }

  // Client-side HTTP calls
  for (const c of langDef ? extractClientCalls(text) : []) {
    if (routeLines.has(c.line)) continue; // a route definition, not a call
    const enc = enclosing(c.line);
    const lineText = lines[c.line - 1] || '';
    const host = lineText.match(/['"`]https?:\/\/([^/'"`:]+)/)?.[1];
    const external = host && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(host);
    refs.push({ src: enc?.id || fileId, type: 'REQUESTS', target_name: external ? `ext:${host}` : `${c.method || 'ANY'} ${c.path}`, line: c.line, provenance: external ? 'extracted' : undefined, data: { method: c.method, path: c.path, partial: !!c.partial, external: !!external, host: host || null } });
  }

  // UI: strings and wired handlers
  const u = extractUi(text);
  for (const s of u.strings) ui.push({ line: s.line, text: s.text });
  const uiEvents = new Map();
  for (const h of u.handlers) {
    const key = `${h.line}:${h.handler}`;
    if (uiEvents.has(key)) continue;
    const lineText = lines[h.line - 1] || '';
    const event = (lineText.match(/addEventListener\(\s*['"](\w+)|\bon([A-Za-z]+)\s*=|(?:@|v-on:)(\w+)|\((\w+)\)\s*=|on:(\w+)|\.(click|submit|change)\(/) || []).slice(1).find(Boolean)?.toLowerCase() || 'event';
    const label = u.strings.find((s) => s.line === h.line)?.text || h.handler;
    const id = dedupeId(ids, `ui:${path}:${h.line}:${h.handler}`);
    const e = { id, kind: 'ui_event', name: `${event} ${label}`, qname: `${event}:${label}`, start_line: h.line, end_line: h.line, signature: lineText.trim().slice(0, 200), doc: '', parent_id: fileId, content_hash: sha(lineText), roles: {}, provenance: 'extracted', ...base, data: { event, label, handler: h.handler, selectors: u.strings.filter((s) => s.line === h.line).map((s) => s.text) } };
    uiEvents.set(key, e);
    entities.push(e);
    const owner = enclosing(h.line);
    edges.push({ src: owner?.id || fileId, dst: id, type: owner ? 'RENDERS' : 'CONTAINS', provenance: 'extracted', line: h.line });
    refs.push({ src: id, type: 'TRIGGERS', target_name: h.handler, line: h.line, data: {} });
  }
  // JSX: <Checkout ... /> renders the Checkout component.
  if (COMPONENT_EXT.test(path)) {
    const seen = new Set();
    for (const m of text.matchAll(/<([A-Z][\w]*)(?=[\s/>])/g)) {
      const line = text.slice(0, m.index).split('\n').length;
      const owner = enclosing(line);
      const key = `${owner?.id}:${m[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ src: owner?.id || fileId, type: 'RENDERS', target_name: m[1], line, data: {} });
    }
  }

  // Comments that point at docs ("See docs/adr/0001-...md"): the doc documents this file.
  for (const m of text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:md|mdx|rst|adoc))\b/g)) {
    refs.push({ src: null, dst: fileId, direction: 'in', type: 'DOCUMENTS', target_name: m[1], line: text.slice(0, m.index).split('\n').length, data: { mention: 'path' } });
  }

  // SQL files: tables and procedures are entities.
  if (/\.sql$/i.test(path)) {
    for (const m of text.matchAll(/\bcreate\s+(?:or\s+replace\s+)?(?:temporary\s+|temp\s+)?(table|view|procedure|function)\s+(?:if\s+not\s+exists\s+)?[`"[]?(?:\w+\.)?(\w+)/gi)) {
      const line = text.slice(0, m.index).split('\n').length;
      const kind = /table|view/i.test(m[1]) ? 'db_table' : 'db_procedure';
      const name = m[2].toLowerCase();
      const end = Math.min(lines.length, (lines.slice(line - 1).findIndex((l) => /;\s*$/.test(l)) + line) || line);
      const id = dedupeId(ids, `${kind === 'db_table' ? 'table' : 'proc'}:${name}@${path}`);
      entities.push({ id, kind, name, qname: name, start_line: line, end_line: end, signature: lines[line - 1].trim().slice(0, 200), doc: '', parent_id: fileId, content_hash: sha(lines.slice(line - 1, end).join('\n')), roles: {}, provenance: 'extracted', ...base, data: { declared: true, via: 'sql' } });
      chunk({ id: `${id}::0`, entity_id: id, start_line: line, end_line: end, kind: kind, name, text: lines.slice(line - 1, end).join('\n') });
    }
  }
  // Model classes declaring their table: SQLAlchemy __tablename__, Django Meta.db_table.
  for (const m of text.matchAll(/(?:__tablename__|db_table)\s*=\s*['"](\w+)['"]/g)) {
    const line = text.slice(0, m.index).split('\n').length;
    const owner = symbols.filter((s) => s.kind === 'class' && s.start_line <= line && s.end_line >= line).at(-1);
    const id = dedupeId(ids, `table:${m[1].toLowerCase()}@${path}`);
    entities.push({ id, kind: 'db_table', name: m[1].toLowerCase(), qname: m[1], start_line: line, end_line: line, signature: (lines[line - 1] || '').trim(), doc: '', parent_id: owner?.id || fileId, content_hash: sha(lines[line - 1] || ''), roles: {}, provenance: 'extracted', ...base, data: { declared: true, via: 'model', model: owner?.name || null } });
    if (owner) edges.push({ src: owner.id, dst: id, type: 'USES', provenance: 'extracted', line, data: { role: 'model_table' } });
  }

  // ---------- chunks ----------
  const covered = new Array(lines.length + 2).fill(false);
  for (const e of symbols) {
    if (e.kind === 'class' || e.kind === 'interface') {
      const members = symbols.filter((m) => m.parent_id === e.id).map((m) => `${m.name} (line ${m.start_line})`);
      const head = lines.slice(e.start_line - 1, Math.min(e.end_line, e.start_line + 3)).join('\n');
      chunk({ id: `${e.id}::0`, entity_id: e.id, start_line: e.start_line, end_line: e.end_line, kind: e.kind, name: e.qname, text: members.length ? `${head}\n  members: ${members.join(', ')}` : lines.slice(e.start_line - 1, Math.min(e.end_line, e.start_line - 1 + MAX_BODY)).join('\n') });
      if (!members.length) for (let l = e.start_line; l <= e.end_line; l++) covered[l] = true;
      continue;
    }
    for (let l = e.start_line; l <= e.end_line; l++) covered[l] = true;
    const total = e.end_line - e.start_line + 1;
    const size = MAX_BODY;
    for (let part = 0, start = e.start_line; start <= e.end_line; part++, start += size - 10) {
      const end = Math.min(e.end_line, start + size - 1);
      chunk({ id: `${e.id}::${part}`, entity_id: e.id, start_line: start, end_line: end, kind: e.kind, name: e.qname, text: lines.slice(start - 1, end).join('\n'), part, parts: Math.ceil(total / (size - 10)) });
      if (end >= e.end_line) break;
    }
  }
  for (const r of entities.filter((x) => x.kind === 'route')) {
    for (let l = r.start_line; l <= r.end_line; l++) covered[l] = true;
    chunk({ id: `${r.id}::0`, entity_id: r.id, start_line: r.start_line, end_line: r.end_line, kind: 'route', name: r.name, text: lines.slice(r.start_line - 1, r.end_line).join('\n') });
  }
  // Module-level code no symbol covers (top-level wiring, scripts, markup): windows.
  let start = null;
  const flush = (end) => {
    if (start == null) return;
    const body = lines.slice(start - 1, end).join('\n');
    if (body.trim().replace(/^\s*(\/\/|#|\*|\/\*).*$/gm, '').trim()) chunk({ id: `${fileId}::m${start}`, entity_id: fileId, start_line: start, end_line: end, kind: cls.kind === 'markup' ? 'markup' : 'module', name: path, text: body });
    start = null;
  };
  for (let l = 1; l <= lines.length; l++) {
    if (covered[l]) { flush(l - 1); continue; }
    if (start == null) start = l;
    if (l - start + 1 >= WINDOW) flush(l);
  }
  flush(lines.length);

  return finish();

  function finish() {
    // Entities a reference may point to need their file's import table for resolution.
    return { file, entities, edges, refs, ui, chunks: chunks.map((c) => ({ ...c, content_hash: sha(c.text) })), imports };
  }
}
