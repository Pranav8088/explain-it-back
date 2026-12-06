// Builds the code knowledge index: `explain index` writes it to .explain/index.json.
// Language-agnostic: any repo, any mix of languages. See languages.js to add one.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { languageFor } from './languages.js';
import { MAX_BODY, calledNames, chunkMarkdown, extractClientCalls, extractImports, extractRoutes, extractSymbols, extractUi, fileRoute, redact } from './extract.js';

export const INDEX_VERSION = 1;
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', 'bin', 'obj', 'vendor', '.next', '.nuxt', '.svelte-kit', '.output', 'coverage', '__pycache__', '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', '.idea', '.vscode', 'Pods', 'DerivedData', '.dart_tool', '.explain', 'bower_components', 'jspm_packages', '.terraform', '.cache', 'tmp', 'logs', 'graphify-out', '.graphify']);
const SECRET_FILES = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|crt|cer)|id_[rd]sa.*|.*credentials.*|.*secrets?\.(json|ya?ml|toml|ini)|\.npmrc|\.pypirc|\.netrc)$/i;
const LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;
const MAX_FILE_BYTES = 400_000;

const toPosix = (p) => p.replace(/\\/g, '/');
const noExt = (p) => p.replace(/(\.blade)?\.[^./]+$/, '');

function listFiles(root) {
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

function gitHistory(root, maxCommits = 1500) {
  const byFile = new Map();
  try {
    const out = execFileSync('git', ['-C', root, 'log', '--no-merges', `-n${maxCommits}`, '--date=short', '--format=%x1e%h%x1f%ad%x1f%s', '--name-only'], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const block of out.split('\x1e').slice(1)) {
      const [head, ...names] = block.split('\n');
      const [hash, date, subject] = head.split('\x1f');
      for (const n of names.map((x) => x.trim()).filter(Boolean)) {
        const list = byFile.get(n) || [];
        if (list.length < 6) list.push({ hash, date, subject: subject.slice(0, 160) });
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

export function buildIndex(root, { includeSource = true, maxFiles = 5000, git = true, log = () => {} } = {}) {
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

  for (const path of paths) {
    let text;
    try {
      if (statSync(join(root, path)).size > MAX_FILE_BYTES) continue;
      text = readFileSync(join(root, path), 'utf8');
    } catch { continue; }
    if (text.slice(0, 8000).includes('\0')) continue; // binary
    const info = languageFor(path);
    const lines = text.split(/\r?\n/);
    if (lines.length > 3 && text.length / lines.length > 300) continue; // minified / generated
    text = redact(text);
    const safeLines = text.split(/\r?\n/);

    if (info.doc) {
      for (const c of chunkMarkdown(text)) docs.push({ file: path, ...c, adr: /(^|\/)(adr|adrs|decisions?|rfcs?)(\/|$)|(^|\/)\d{3,4}-[\w-]+\.md$/i.test(path) });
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
  /** Picks the definition of `name` that `fromFile` most likely means: same file, then imports, then a unique global. */
  const lookup = (name, fromFile) => {
    const c = symsByName.get(name);
    if (!c) return null;
    return c.find((s) => s.file === fromFile) || c.find((s) => fileByPath.get(fromFile)?.imports.includes(s.file)) || (c.length <= 2 ? c[0] : null);
  };

  const calls = [];
  for (const s of symbols) {
    if (s.kind === 'class' || s.kind === 'type') continue; // their bodies are their methods; methods carry the calls
    const seen = new Set();
    for (const name of calledNames(bodies.get(s.id).split('\n').slice(1).join('\n'))) {
      if (name === s.name) continue;
      const t = lookup(name, s.file);
      if (t && t.id !== s.id && !seen.has(t.id)) { seen.add(t.id); calls.push([s.id, t.id]); }
    }
  }

  for (const r of routes) {
    const fileText = r.fileBased ? null : bodiesLine(root, r.file, r.line);
    let h = null;
    if (r.fileBased) h = (symsByFile.get(r.file) || []).find((s) => /^(default|GET|POST|PUT|PATCH|DELETE|handler|load|loader|action|Page)$/.test(s.name)) || (symsByFile.get(r.file) || [])[0];
    if (!h && fileText && /^\s*(@|#\[|\[)/.test(fileText)) h = (symsByFile.get(r.file) || []).find((s) => s.line > r.line && s.line <= r.line + 4);
    if (!h && fileText) {
      const args = fileText.split(/['"`]\s*,/).slice(1).join(',');
      for (const m of args.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?=[,)])/g)) {
        const t = lookup(m[1].split('.').at(-1), r.file);
        if (t) h = t;
      }
    }
    if (!h) h = enclosing(r.file, r.line);
    r.handler = h?.id || null;
  }

  for (const c of clientCalls) {
    c.from = enclosing(c.file, c.line)?.id || null;
    let best = null;
    let bestScore = 0;
    routes.forEach((r, i) => {
      if (r.method === 'PAGE') return;
      const m = routeMatch(c.partial ? c.path + '*' : c.path, r.path);
      // c.method is '' when the call's HTTP method couldn't be read (e.g. fetch options built elsewhere).
      // More literal segments = more specific route (/items/{id} beats /items for /api/v1/items/{id}).
      const score = m * (r.method === c.method ? 2 : r.method === 'ANY' || !c.method ? 1 : 0.25) + (m ? r.path.split('/').length * 0.01 : 0);
      if (score > bestScore) { bestScore = score; best = i; }
    });
    c.route = best;
  }

  const readme = docs.find((d) => /^readme\./i.test(basename(d.file)) && !d.file.includes('/'));
  return {
    version: INDEX_VERSION,
    name: basename(root),
    createdAt: new Date().toISOString(),
    gitHead: git ? gitHead(root) : null, // lets `explain doctor` tell when the index is out of date
    includeSource,
    stats: { files: files.length, symbols: symbols.length, routes: routes.length, docs: docs.length, languages: langCount },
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
