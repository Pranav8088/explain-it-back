// Builds the code knowledge index: `explain index` writes it to .explain/index.json.
// Language-agnostic: any repo, any mix of languages. See languages.js to add one.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { languageFor } from './languages.js';
import { MAX_BODY, callSites, chunkMarkdown, extractClientCalls, extractImports, extractRoutes, extractSymbols, extractUi, fileRoute, redact } from './extract.js';

// 2: docs carry `help` (user-mode allowlist). Older indexes give user mode no docs until rebuilt.
// 3: calls are [from, to, via]; routes carry handlerVia; client calls carry match/methodMatch.
export const INDEX_VERSION = 3;

/**
 * How a relationship was established. The index is built with patterns, not a compiler, so it says how sure it is.
 * Confirmed: read from the source and resolved through the file itself or its imports (or graphify's parser).
 * Unconfirmed: the names match but nothing in the code ties the two places together.
 */
export const PROVENANCE = {
  'same-file': { confirmed: true, label: 'called and defined in the same file' },
  import: { confirmed: true, label: 'defined in a file this file imports' },
  decorator: { confirmed: true, label: 'the function under the route decorator' },
  'file-convention': { confirmed: true, label: 'framework file-routing convention' },
  'graphify-extracted': { confirmed: true, label: 'read from the source by graphify (tree-sitter)' },
  'unique-name': { confirmed: false, label: 'name match only: the only definition with that name, but no import links the files' },
  guess: { confirmed: false, label: 'heuristic guess (several candidates, a method on an object of unknown type, or an inline handler)' },
  'graphify-inferred': { confirmed: false, label: 'inferred by graphify, not read from the source' },
};
export const isConfirmed = (via) => via === undefined || !!PROVENANCE[via]?.confirmed; // undefined: an index from before provenance

/** A short fingerprint of a file's content (line endings normalised, so a CRLF checkout matches). */
export const contentHash = (text) => createHash('sha1').update(String(text).replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

/**
 * Which indexed files changed or disappeared since the index was built (their line numbers may be wrong now).
 * @returns {{changed:string[], missing:string[], unknown:boolean}} unknown: the index predates fingerprints
 */
export function staleFiles(root, index) {
  if (!index.hashes) return { changed: [], missing: [], unknown: true };
  const changed = [];
  const missing = [];
  for (const [path, hash] of Object.entries(index.hashes)) {
    let text;
    try { text = readFileSync(join(root, path), 'utf8'); } catch { missing.push(path); continue; }
    if (contentHash(text) !== hash) changed.push(path);
  }
  return { changed, missing, unknown: false };
}

// Too common to link across files by name alone (`x.save()` could be anything's save).
const COMMON_NAMES = new Set(('get set has put add run call apply bind push pop map filter reduce find foreach some every join split '
  + 'save load init start stop open close send emit on off once then catch finally log error warn info debug trace update delete '
  + 'create remove insert render handle handler process parse format tostring valueof main test describe it expect next done '
  + 'resolve reject query exec execute fetch request read write print len str int list dict append extend items keys values sort '
  + 'reverse copy clone clear reset size count length index slice splice concat includes indexof match replace test trim lower '
  + 'upper encode decode serialize deserialize validate check use connect disconnect listen dispatch subscribe unsubscribe '
  + 'setstate usestate useeffect usememo usecallback useref json text status sleep wait require import export default new super').split(' '));

// ---------- user-mode help docs: an explicit allowlist ----------
// User mode answers end users, so it may only quote docs written for them. Everything else (ADRs, runbooks,
// CONTRIBUTING, internal notes) stays developer-only unless the repo explicitly lists it as help.
export const DEFAULT_HELP_DOCS = ['README', 'README.*', 'docs/help/**', 'help/**'];
export const CONFIG_FILE = 'explain.config.json';

/** Minimal glob: `**` any folders, `*` within one path segment, `?` one character. Case-insensitive. */
export function globToRegExp(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/').replace(/^\.?\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Repo settings from explain.config.json (committed, so the whole team shares them). */
export function loadConfig(root) {
  let text;
  try { text = readFileSync(join(root, CONFIG_FILE), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${CONFIG_FILE}: ${e.message}`);
  }
  let config;
  try { config = JSON.parse(text); } catch (e) { throw new Error(`${CONFIG_FILE} is not valid JSON: ${e.message}`); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${CONFIG_FILE} must contain a JSON object.`);
  if (config.helpDocs !== undefined && (!Array.isArray(config.helpDocs) || !config.helpDocs.every((p) => typeof p === 'string' && p.trim()))) {
    throw new Error(`${CONFIG_FILE}: "helpDocs" must be a list of path patterns, e.g. ["docs/help/**", "README.md"].`);
  }
  return config;
}
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', 'bin', 'obj', 'vendor', '.next', '.nuxt', '.svelte-kit', '.output', 'coverage', '__pycache__', '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', '.idea', '.vscode', 'Pods', 'DerivedData', '.dart_tool', '.explain', 'bower_components', 'jspm_packages', '.terraform', '.cache', 'tmp', 'logs', 'graphify-out', '.graphify']);
export const SECRET_FILES = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|crt|cer)|id_[rd]sa.*|.*credentials.*|.*secrets?\.(json|ya?ml|toml|ini)|\.npmrc|\.pypirc|\.netrc)$/i;
export const LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;
export const MAX_FILE_BYTES = 400_000;

const toPosix = (p) => p.replace(/\\/g, '/');
const noExt = (p) => p.replace(/(\.blade)?\.[^./]+$/, '');

export function listFiles(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = out.split('\0').filter(Boolean).map(toPosix);
    if (files.length) return files;
    throw new Error('empty'); // not a repo, or a git-ignored folder: walk it instead
  } catch {
    const files = [];
    const walk = (dir, rel) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.') && e.name !== '.github') { if (e.isDirectory()) continue; }
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), r); }
        else if (e.isFile()) files.push(r);
      }
    };
    walk(root, '');
    return files;
  }
}

export function gitHistory(root, maxCommits = 1500) {
  const byFile = new Map();
  try {
    // core.quotepath=off: history for "café.js" is listed as café.js, so it matches the indexed path.
    const out = execFileSync('git', ['-c', 'core.quotepath=off', '-C', root, 'log', '--no-merges', `-n${maxCommits}`, '--date=short', '--format=%x1e%h%x1f%ad%x1f%s', '--name-only'], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const block of out.split('\x1e').slice(1)) {
      const [head, ...names] = block.split('\n');
      const [hash, date, subject] = head.split('\x1f');
      for (const n of names.map((x) => x.trim()).filter(Boolean)) {
        const list = byFile.get(n) || [];
        if (list.length < 6) list.push({ hash, date, subject: redact(subject.slice(0, 160)) });
        byFile.set(n, list);
      }
    }
  } catch {}
  return byFile;
}

export const skipPath = (p) => p.split('/').some((seg) => SKIP_DIRS.has(seg)) || SECRET_FILES.test(p) || LOCKFILES.test(p) || /\.min\.(js|css)$|\.map$|\.d\.ts$/.test(p);

/** Resolves an import string to a file in the repo, for any language. */
export function makeResolver(paths) {
  const set = new Set(paths);
  const byStem = new Map();
  for (const p of paths) {
    for (const stem of [noExt(p), noExt(p).replace(/\/(index|__init__|mod|main)$/, '')]) {
      const list = byStem.get(stem) || [];
      list.push(p);
      byStem.set(stem, list);
    }
  }
  const suffixLookup = (stem) => {
    if (byStem.has(stem)) return byStem.get(stem)[0];
    for (const [k, v] of byStem) if (k.endsWith('/' + stem)) return v[0];
    return null;
  };
  return (spec, from) => {
    const dir = posix.dirname(from);
    if (/^\.\.?\//.test(spec)) {
      const base = posix.normalize(posix.join(dir, spec));
      if (set.has(base)) return base;
      return byStem.get(noExt(base))?.[0] || byStem.get(base)?.[0] || null;
    }
    if (from.endsWith('.py') && spec.startsWith('.')) {
      const up = spec.match(/^\.+/)[0].length - 1;
      let d = dir;
      for (let i = 0; i < up; i++) d = posix.dirname(d);
      const rest = spec.replace(/^\.+/, '').replaceAll('.', '/');
      const base = posix.normalize(posix.join(d, rest));
      return byStem.get(base)?.[0] || null;
    }
    if (/^[a-z]+:|^node:/.test(spec)) return null;
    let s = spec.replace(/^@\//, 'src/').replace(/^~\//, '').replace(/^crate::/, 'src::').replace(/::/g, '/').replace(/\\/g, '/');
    if (!s.includes('/') && !/\.\w+$/.test(s)) s = s.replaceAll('.', '/');
    else if (/^[\w.]+$/.test(s) && !/\.(js|ts|h|hpp|php|rb|py|dart|go)$/.test(s)) s = s.replaceAll('.', '/');
    s = s.replace(/^\/+/, '');
    if (set.has(s)) return s;
    // Java-style imports may name a class member: try dropping trailing segments.
    const parts = noExt(s).split('/');
    for (let n = parts.length; n >= Math.max(1, parts.length - 2); n--) {
      const hit = suffixLookup(parts.slice(0, n).join('/'));
      if (hit && hit !== from) return hit;
    }
    return null;
  };
}

const routeKey = (p) => p.replace(/\/+$/, '').split('/').map((seg) => (/^(:\w+|\{[^}]+\}|<[^>]+>|\[[^\]]+\]|\*.*|\$.*)$/.test(seg) ? '*' : seg.toLowerCase()));

/** How well a client URL matches a server route path: 0 none, 1 suffix match (mounted router), 2 exact. */
export function routeMatch(clientPath, routePath) {
  // clientPath ends with '*' when the URL was a template cut at ${...} (e.g. `/api/cart/${sku}`).
  const c = routeKey(clientPath);
  const r = routeKey(routePath);
  const eq = (a, b) => a.length === b.length && a.every((s, i) => s === b[i] || s === '*' || b[i] === '*');
  if (eq(c, r)) return 2;
  // '/subscribe' may be mounted under '/api': match the end of the client path, starting on a real word.
  const rTail = r.slice(1);
  const cTail = c.slice(c.length - rTail.length);
  if (rTail.length && c.length - 1 > rTail.length && rTail[0] !== '*' && rTail[0] === cTail[0] && eq(cTail, rTail)) return 1;
  return 0;
}

/**
 * @param {string[]} [o.helpDocs]  path patterns of docs written for end users (user mode). Default: explain.config.json
 *                                 "helpDocs", else DEFAULT_HELP_DOCS. Listing them replaces the defaults.
 */
export function buildIndex(root, { includeSource = true, maxFiles = 5000, git = true, log = () => {}, helpDocs } = {}) {
  const helpPatterns = helpDocs ?? loadConfig(root).helpDocs ?? DEFAULT_HELP_DOCS;
  const helpRes = helpPatterns.map(globToRegExp);
  const isHelpDoc = (p) => helpRes.some((re) => re.test(p));
  const all = listFiles(root).filter((p) => !skipPath(p) && languageFor(p));
  if (all.length > maxFiles) log(`Indexing the first ${maxFiles} of ${all.length} files (raise --max-files to index more).`);
  const paths = all.slice(0, maxFiles);
  const resolve = makeResolver(paths);
  const history = git ? gitHistory(root) : new Map();

  const files = [];
  const symbols = [];
  const routes = [];
  const clientCalls = [];
  const docs = [];
  const bodies = new Map(); // symbol id -> code, used for call edges even when source isn't stored
  const langCount = {};

  // Files that were found but not indexed, with why: an index must not look complete when it is not.
  const skipped = [];
  const skip = (path, reason) => { skipped.push({ path, reason }); };
  const hashes = {}; // path -> content fingerprint: lets doctor tell which files changed since indexing
  for (const path of paths) {
    let text;
    try {
      if (statSync(join(root, path)).size > MAX_FILE_BYTES) { skip(path, `larger than ${MAX_FILE_BYTES / 1000} kB`); continue; }
      text = readFileSync(join(root, path), 'utf8');
    } catch (e) { skip(path, `unreadable (${e.code || e.message})`); continue; }
    if (text.slice(0, 8000).includes('\0')) { skip(path, 'binary'); continue; }
    const info = languageFor(path);
    const lines = text.split(/\r?\n/);
    if (lines.length > 3 && text.length / lines.length > 300) { skip(path, 'minified or generated (very long lines)'); continue; }
    hashes[path] = contentHash(text);
    text = redact(text);
    const safeLines = text.split(/\r?\n/);

    if (info.doc) {
      const help = isHelpDoc(path);
      for (const c of chunkMarkdown(text)) docs.push({ file: path, ...c, adr: /(^|\/)(adr|adrs|decisions?|rfcs?)(\/|$)|(^|\/)\d{3,4}-[\w-]+\.md$/i.test(path), help });
      continue;
    }
    const lang = info.lang;
    const langName = lang?.name || 'markup';
    langCount[langName] = (langCount[langName] || 0) + 1;

    const fileSymbols = lang ? extractSymbols(safeLines, lang) : [];
    for (const s of fileSymbols) {
      const id = `${path}#${s.name}:${s.line}`;
      const body = safeLines.slice(s.line - 1, Math.min(s.end, s.line - 1 + MAX_BODY)).join('\n');
      bodies.set(id, body);
      symbols.push({ id, name: s.name, kind: s.kind, file: path, line: s.line, end: s.end, signature: s.signature, doc: s.doc, parent: s.parent, ...(includeSource ? { body } : {}) });
    }
    const fileRoutes = extractRoutes(text);
    for (const r of fileRoutes) routes.push({ ...r, file: path });
    const fr = fileRoute(path);
    if (fr) routes.push({ ...fr, file: path, line: 1, fileBased: true });
    // A line that defines a route (app.get('/x', h)) is not also a call to it.
    const routeLines = new Set(fileRoutes.map((r) => r.line));
    if (lang) for (const c of extractClientCalls(text)) if (!routeLines.has(c.line)) clientCalls.push({ ...c, file: path });
    const imports = extractImports(text, lang).map((spec) => resolve(spec, path)).filter((p) => p && p !== path);
    files.push({
      path,
      lang: langName,
      lines: lines.length,
      imports: [...new Set(imports)],
      ui: extractUi(text),
      commits: history.get(path) || [],
      ...(includeSource && fileSymbols.length === 0 ? { head: safeLines.slice(0, 60).join('\n') } : {}),
    });
  }

  // ----- linking -----
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const symsByFile = new Map();
  const symsByName = new Map();
  for (const s of symbols) {
    (symsByFile.get(s.file) || symsByFile.set(s.file, []).get(s.file)).push(s);
    (symsByName.get(s.name) || symsByName.set(s.name, []).get(s.name)).push(s);
  }
  const enclosing = (file, line) => (symsByFile.get(file) || []).filter((s) => s.line <= line && s.end >= line && s.kind !== 'class').sort((a, b) => (a.end - a.line) - (b.end - b.line))[0] || null;

  // ----- linking. Every relationship records how it was established (see PROVENANCE) -----
  /** Which definition does a call to `name` in `fromFile` reach? Returns {t, via} or null (no edge beats a wrong edge). */
  const resolveName = (name, fromFile, member) => {
    const c = symsByName.get(name);
    if (!c) return null;
    const same = c.filter((s) => s.file === fromFile);
    if (same.length) return { t: same[0], via: same.length === 1 ? 'same-file' : 'guess' }; // several = overloads: which one is unknown
    const imports = fileByPath.get(fromFile)?.imports || [];
    const imported = c.filter((s) => imports.includes(s.file));
    if (imported.length === 1) return { t: imported[0], via: 'import' };
    if (imported.length > 1) return { t: imported[0], via: 'guess' };
    // Nothing ties the two files together: only the name matches. Common or short names are never linked that way.
    if (name.length < 3 || COMMON_NAMES.has(name.toLowerCase())) return null;
    if (c.length === 1) return { t: c[0], via: member ? 'guess' : 'unique-name' }; // x.name(): x's type is unknown
    return null; // several unrelated definitions: no edge rather than a coin toss
  };

  const calls = []; // [fromId, toId, via]
  for (const s of symbols) {
    if (s.kind === 'class' || s.kind === 'type') continue; // their bodies are their methods; methods carry the calls
    const lang = languageFor(s.file)?.lang;
    const seen = new Set();
    for (const [name, { member }] of callSites(bodies.get(s.id).split('\n').slice(1).join('\n'), lang)) {
      if (name === s.name) continue;
      const r = resolveName(name, s.file, member);
      if (r && r.t.id !== s.id && !seen.has(r.t.id)) { seen.add(r.t.id); calls.push([s.id, r.t.id, r.via]); }
    }
  }

  // Route -> handler, with how the handler was found (r.handlerVia).
  const REQUEST_ARGS = new Set(['req', 'res', 'request', 'response', 'reply', 'ctx', 'context', 'next', 'c', 'h', 'event']);
  for (const r of routes) {
    const fileText = r.fileBased ? null : bodiesLine(root, r.file, r.line);
    const inFile = symsByFile.get(r.file) || [];
    let h = null;
    let via = null;
    if (r.fileBased) {
      h = inFile.find((s) => /^(default|GET|POST|PUT|PATCH|DELETE|handler|load|loader|action|Page)$/.test(s.name)) || null;
      via = h ? 'file-convention' : null;
    }
    if (!h && r.handlerName) {
      const x = resolveName(r.handlerName, r.file, false);
      if (x) { h = x.t; via = x.via; }
    }
    if (!h && fileText && /^\s*(@|#\[|\[)/.test(fileText)) {
      h = inFile.find((s) => s.line > r.line && s.line <= r.line + 4) || null;
      via = h ? 'decorator' : null;
    }
    if (!h && fileText) {
      // app.post('/x', auth, validate, handler): the last argument that names a known function.
      const args = fileText.split(/['"`]\s*,/).slice(1).join(',');
      for (const m of args.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?=[,)])/g)) {
        const name = m[1].split('.').at(-1);
        if (REQUEST_ARGS.has(name)) continue; // (req, res) => ... : an inline handler, not a name
        const x = resolveName(name, r.file, false);
        if (x) { h = x.t; via = x.via; }
      }
    }
    if (!h && inFile.length) {
      // Inline handler or unreadable route: the function that contains the route line is only a guess.
      h = enclosing(r.file, r.line) || (r.fileBased ? inFile[0] : null);
      via = h ? 'guess' : null;
    }
    r.handler = h?.id || null;
    r.handlerVia = via;
  }

  // Frontend call -> server route, with how well they match (c.match, c.methodMatch). Unmatched calls keep route: null.
  for (const c of clientCalls) {
    c.from = enclosing(c.file, c.line)?.id || null;
    let best = null;
    let bestScore = 0;
    let bestMatch = 0;
    routes.forEach((r, i) => {
      if (r.method === 'PAGE') return;
      const m = routeMatch(c.partial ? c.path + '*' : c.path, r.path);
      // c.method is '' when the call's HTTP method couldn't be read (e.g. fetch options built elsewhere).
      // More literal segments = more specific route (/items/{id} beats /items for /api/v1/items/{id}).
      const score = m * (r.method === c.method ? 2 : r.method === 'ANY' || !c.method ? 1 : 0.25) + (m ? r.path.split('/').length * 0.01 : 0);
      if (score > bestScore) { bestScore = score; best = i; bestMatch = m; }
    });
    c.route = best;
    c.match = best == null ? null : bestMatch === 2 ? 'exact' : 'suffix';
    c.methodMatch = best == null ? null : !c.method ? 'unknown' : routes[best].method === c.method || routes[best].method === 'ANY';
  }

  const readme = docs.find((d) => /^readme\./i.test(basename(d.file)) && !d.file.includes('/'));
  return {
    version: INDEX_VERSION,
    name: basename(root),
    createdAt: new Date().toISOString(),
    gitHead: git ? gitHead(root) : null, // lets `explain doctor` tell when the index is out of date
    includeSource,
    helpDocs: helpPatterns,
    stats: { files: files.length, symbols: symbols.length, routes: routes.length, docs: docs.length, helpDocs: new Set(docs.filter((d) => d.help).map((d) => d.file)).size, skipped: skipped.length, notIndexed: Math.max(0, all.length - paths.length), languages: langCount },
    skipped: skipped.slice(0, 500),
    hashes,
    summary: readme ? readme.text.slice(0, 1200) : '',
    files,
    symbols,
    calls,
    routes,
    clientCalls,
    docs,
  };
}

export function gitHead(root) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

function bodiesLine(root, file, line) {
  try {
    return readFileSync(join(root, file), 'utf8').split(/\r?\n/)[line - 1] || '';
  } catch { return ''; }
}
