// Repo-level CLI commands: index, serve, ask, overview.
import http from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createStaticHandler } from '../server/static-files.js';
import { INDEX_VERSION, buildIndex, isConfirmed, listFiles, skipPath, staleFiles } from '../src/indexer/build.js';
import { findGraph, mergeGraphFile, runGraphify } from '../src/indexer/graphify.js';
import { retrieveForDev, overviewContext, unconfirmedLabel } from '../src/retrieve.js';
import { LENSES, devSystemPrompt, overviewSystemPrompt } from '../src/prompts.js';
import { ask, probeProvider } from '../src/llm.js';
import { createExplainHandler, llmFromEnv, llmProblem } from '../server/explain-server.js';
import { recoveryHintFor } from '../src/provider.js';
import { execFileSync as run } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { languageFor } from '../src/indexer/languages.js';
import { extractSymbols } from '../src/indexer/extract.js';
import { redact, redactDiff, redactPrompt } from '../src/redact.js';
import { checkCitations } from '../src/citations.js';
import { escapeAttr, escapeTags } from '../src/escape.js';
import { formatSignals, scanSignals } from '../src/signals.js';
import { KnowledgeEngine, contextProfile, hasKnowledge, openKnowledge } from '../src/knowledge/index.js';
import { engineStatus, getEngineClient, stopEngine } from '../src/engine/index.js';
import { LEVELS } from '../src/trace/redact.js';
import { defaultTracePath, openTraceStore } from '../src/trace/open.js';
import { DEFAULT_SECONDS, MAX_SECONDS, dataflowFor, parseWatchSpec, watchProcess } from '../src/investigate/debug-session.js';
import { parseRoute } from '../src/engine/plan.js';
import { buildDebugEvidence, explainDebugPrompt } from '../src/investigate/debug-report.js';
import { runGate, renderNotes } from '../src/harness/index.js';
import { createConsentStore, disclosure, providerIdentity } from '../src/consent.js';
import { withoutProviderSecrets } from '../src/safe-env.js';
import { createHarness } from '../src/harness/index.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

export const DEFAULT_INDEX = '.explain/index.json';

/**
 * @param {boolean|'auto'} [graphify]  true: build the graphify graph first; 'auto': use one if the repo has it; false: never
 * @param {string} [graph]             explicit path to a graphify graph.json
 */
export function cmdIndex({ dir = '.', out, maxFiles = 5000, graphify = 'auto', graph, log = console.log, verbose = false }) {
  const root = resolve(dir);
  const outPath = resolve(out || join(root, DEFAULT_INDEX));
  const t = Date.now();
  const index = buildIndex(root, { maxFiles, log: verbose ? log : () => {} });
  let graphPath = graph ? resolve(graph) : null;
  if (!graphPath && graphify === true) graphPath = runGraphify(root, { log });
  // A graph found lying in the repo is optional: if it is broken, say so and index without it.
  // One you asked for (--graph <path>, --graphify) must work, so its errors stay errors.
  const optionalGraph = !graphPath && graphify !== false;
  if (optionalGraph) graphPath = findGraph(root);
  let merged = '';
  if (graphPath) {
    try {
      mergeGraphFile(index, graphPath, root);
      index.stats.symbols = index.symbols.length;
      const g = index.graph.stats;
      merged = (`  merged graphify graph (${g.nodes} nodes, ${g.edges} edges): ${g.matched} symbols confirmed, ${g.added} added, ${g.calls} new call links, ${g.rationale} rationale notes, ${index.graph.communities.length} modules`);
    } catch (e) {
      if (!optionalGraph) throw new Error(`Cannot use the graphify graph ${graphPath}: ${e.message}`);
      delete index.graph;
      merged = `  ignored the graphify graph at ${relative(root, graphPath)}: it could not be read (${e.message.split('\n')[0]}). Rebuild it with: mikiwame index --graphify`;
    }
  }
  mkdirSync(dirname(outPath), { recursive: true });
  // Write a temporary file, then rename it over the index: a crash or Ctrl+C never leaves a half-written index
  // (the server reloads the file whenever it changes).
  const tmp = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(index));
  renameSync(tmp, outPath);
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  if (verbose) {
    const langs = Object.entries(index.stats.languages).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    log(`Indexed ${index.stats.files} files (${langs}) in ${secs}s`);
    log(`  ${index.stats.symbols} functions/classes, ${index.calls.length} call links, ${index.routes.length} routes, ${index.clientCalls.length} frontend->API calls, ${index.docs.length} doc sections`);
    if (merged) log(merged);
    log(`  wrote ${outPath}`);
  } else {
    log(`Read ${index.stats.files} files in ${secs}s`);
    if (merged.includes('ignored the graphify graph')) log(merged.trim());
  }
  if (index.stats.skipped) log(`  ${index.stats.skipped} file${index.stats.skipped === 1 ? '' : 's'} skipped (${summarizeSkipped(index.skipped)}), so mikiwame cannot see ${index.stats.skipped === 1 ? 'it' : 'them'}`);
  return { index, outPath };
}

/** "3 larger than 400 kB, 1 binary" */
function summarizeSkipped(skipped = []) {
  const by = new Map();
  for (const s of skipped) { const k = s.reason.replace(/ \(.*\)$/, ''); by.set(k, (by.get(k) || 0) + 1); }
  return [...by].map(([k, n]) => `${n} ${k}`).join(', ');
}

export function loadIndex(path = DEFAULT_INDEX) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`No code index at ${path}. Run "mikiwame index" in your repo first.`);
  }
}

// Consent for this CLI run: set by explain.js from --yes-send (this command only) before any command runs.
let cliSendOnce = false;
export const setCliSendOnce = (v) => { cliSendOnce = !!v; };

/**
 * Refuses to contact an external provider without consent. A model on this machine needs none. Consent is either stored
 * for this project (`mikiwame consent grant`) or given for this one command (`--yes-send`). Having a key is not consent.
 */
export function assertCliConsent(llm, { dir = '.explain' } = {}) {
  const identity = providerIdentity(llm);
  if (identity.local) return identity;
  const store = createConsentStore({ dir: resolve(dir) });
  if (cliSendOnce || store.status(identity).granted) return identity;
  throw new Error(`Nothing was sent. This command would send your code and question to ${identity.name} (${identity.host}).\n${disclosure(identity)}\nTo allow it: run with --yes-send (this command only), or \`mikiwame consent grant\` (this project). See what would be sent first with --dry-run.`);
}

/** `mikiwame consent status|grant|revoke` */
export function cmdConsent({ sub = 'status', indexPath, scope = 'project', log = console.log }) {
  const llm = llmFromEnv();
  const dir = dirname(resolve(indexPath || DEFAULT_INDEX));
  const identity = providerIdentity(llm);
  const store = createConsentStore({ dir });
  if (sub === 'grant') {
    if (!llm) throw new Error('No AI provider is configured, so there is nothing to consent to.');
    if (scope !== 'project') throw new Error('From the command line only project consent can be stored (it lasts until you revoke it). Use --yes-send for a single command.');
    store.grant(identity, 'project');
    log(`Consent stored for ${identity.name} (${identity.host}) in your home folder (not in this project). Revoke any time with: mikiwame consent revoke`);
  } else if (sub === 'revoke') {
    const r = store.revoke(null);
    log(`Consent revoked (${r.revoked} grant${r.revoked === 1 ? '' : 's'} removed). Nothing will be sent until you consent again.`);
  } else if (sub === 'status') {
    const st = store.status(identity);
    log(llm ? `Provider: ${identity.name} (${identity.host})${identity.local ? ' — on this machine, nothing leaves it' : ''}\nConsent: ${st.granted ? (st.scope === 'local' ? 'not needed' : `granted (${st.scope}) ${st.grantedAt ? new Date(st.grantedAt).toISOString() : ''}`) : 'NOT granted: no command sends anything to it'}` : 'No AI provider is configured: nothing is sent anywhere.');
    log(disclosure(identity));
  } else throw new Error('Usage: mikiwame consent status|grant|revoke');
}

function llmOrThrow() {
  const llm = llmFromEnv();
  if (!llm || (!llm.apiKey && !llm.baseUrl)) throw new Error('Set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL (or use --dry-run to see the prompt).');
  const problem = llmProblem(llm);
  if (problem) throw new Error(problem);
  return llm;
}

export async function cmdAsk({ question, indexPath, lens = 'explain', dryRun, model, knowledge = true, fresh = false, log = () => {} }) {
  if (!question) throw new Error('Usage: mikiwame ask "how does checkout work?"');
  if (!LENSES[lens] || lens === 'quiz') throw new Error(`--lens must be one of: ${Object.keys(LENSES).filter((l) => l !== 'quiz').join(', ')}`);
  // With a knowledge graph next to the index (mikiwame index builds one on Node >= 22.5), answer from it.
  const kdir = dirname(resolve(indexPath || DEFAULT_INDEX));
  if (knowledge && lens !== 'bugs' && KnowledgeEngine.available() && hasKnowledge(kdir)) {
    const engine = openKnowledge({ dir: kdir, root: dirname(kdir) });
    try {
      const llm = dryRun ? llmFromEnv() : llmOrThrow();
      if (!dryRun) assertCliConsent(llm, { dir: kdir });
      const profile = contextProfile(llm || {});
      const systemFor = (context) => devSystemPrompt({ context, lens });
      if (dryRun) {
        const pkg = engine.retrieve({ question, lens, budgetTokens: profile.budgetTokens });
        const { context, rules } = engine.prompt(pkg, { style: profile.style });
        return redact(`SYSTEM:\n${systemFor(context)}\n\n${rules}\n\nUSER:\n${question}`);
      }
      const askFn = ({ system, messages, maxTokens }) => ask(redactPrompt({ ...llm, model: model || llm.model, system, messages, maxTokens }));
      const traces = openTraceStore({ path: join(kdir, 'traces.db'), hashes: () => { try { return JSON.parse(readFileSync(resolve(indexPath || DEFAULT_INDEX), 'utf8')).hashes; } catch { return undefined; } } });
      try {
        const r = await engine.answer({ question, lens, askFn, systemFor, profile, fresh, model: model || llm.model, harness: createHarness({ traces }) });
        return formatAnswer(r);
      } finally { traces.close(); }
    } finally { engine.close(); }
  }
  const index = loadIndex(indexPath);
  const r = retrieveForDev(index, { question });
  const system = devSystemPrompt({ context: r.context, lens });
  if (dryRun) return redact(`SYSTEM:\n${system}\n\nUSER:\n${question}`); // exactly what ask() would send
  const llm = llmOrThrow();
  assertCliConsent(llm, { dir: kdir });
  // The same harness as every other path: controlled language, and the gate that removes what the evidence does not support.
  const harness = createHarness({ traces: null });
  const prepared = harness.prepare({ question, items: [], lens });
  const fullSystem = `${system}\n\n${prepared.rules}`;
  const callModel = ({ system: s, messages, maxTokens }) => ask({ ...llm, model: model || llm.model, system: s, messages, maxTokens });
  const msgs = [{ role: 'user', content: question }];
  const first = await callModel({ system: fullSystem, messages: msgs, maxTokens: 1800 });
  const f = await harness.finish({ text: first, runtime: prepared.runtime, askFn: callModel, system: fullSystem, messages: msgs, maxTokens: 1800, citations: (t) => checkCitations(index, r.shown, t).list, evidenceText: `${r.context}\n${question}` });
  return f.text + formatChecked(r.sources, checkCitations(index, r.shown, f.text));
}

/** What the answer was built from, then what it cites, checked: never print an unchecked location as a source. */
function formatChecked(sources, checked) {
  let out = sources.length ? '\n\nSources (the code the answer was built from):\n' + sources.map((s) => `  ${s.file}:${s.line}  ${s.name || ''}`).join('\n') : '';
  if (checked.total) {
    out += `\n\nCitations in the answer: ${checked.valid} of ${checked.total} point at the code shown.`;
    const bad = checked.list.filter((c) => c.status !== 'valid');
    if (bad.length) out += '\n' + bad.map((c) => `  ! ${c.text}  ${c.status === 'invalid' ? 'does not exist in the repo' : 'real code, but not what the answer was based on'}`).join('\n');
  }
  return out;
}

export async function cmdOverview({ indexPath, dryRun, model }) {
  const index = loadIndex(indexPath);
  const { context } = overviewContext(index);
  const system = overviewSystemPrompt({ context });
  if (dryRun) return redact(`SYSTEM:\n${system}`);
  const llm = llmOrThrow();
  assertCliConsent(llm, { dir: dirname(resolve(indexPath || DEFAULT_INDEX)) });
  return ask({ ...llm, model: model || llm.model, system, messages: [{ role: 'user', content: 'Give me the architecture overview.' }], maxTokens: 2000 });
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** Standalone server: the mikiwame API + widget, and optionally a static folder (your built frontend). */
export function cmdServe({ indexPath, port = 4500, host = '127.0.0.1', dev, devToken, cors, staticDir, log = console.log, verbose = false }) {
  // The token `mikiwame init` saved next to the index, unless one was given.
  const tokenFile = join(dirname(resolve(indexPath)), 'dev-token');
  if (!devToken) {
    try { devToken = readFileSync(tokenFile, 'utf8').trim() || undefined; } catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read the developer token at ${tokenFile}: ${e.message}`); }
  }
  const mode = dev || (devToken ? 'token' : LOOPBACK_HOSTS.includes(host) ? 'open' : 'off');
  if (mode === 'open' && !LOOPBACK_HOSTS.includes(host)) throw new Error('--dev open is only allowed on localhost. Use --dev-token on a shared server.');
  const handler = createExplainHandler({ indexPath, dev: mode, devToken, cors });
  // The index (all your source code) and the token are never served, even if they sit in the static folder.
  const serveStatic = staticDir && createStaticHandler(staticDir, { deny: [resolve(indexPath), tokenFile] });
  const fromStatic = staticDir && relative(resolve(staticDir), resolve(indexPath));
  if (serveStatic && !fromStatic.startsWith('..') && !isAbsolute(fromStatic)) {
    log(`  note: the index is inside --static ${staticDir}; it is blocked from download, but keep it outside the folder you publish.`);
  }
  const server = http.createServer(async (req, res) => {
    if (await handler(req, res)) return;
    if (!serveStatic) return res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found. The mikiwame API is under /explain.');
    await serveStatic(req, res);
  });
  server.on('close', () => handler.close()); // flush and release the trace database
  return new Promise((ok, fail) => {
    // Only failures to start are turned into a rejection; once listening, server errors are not swallowed.
    const startFailed = (e) => fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} on ${host} is already in use. Pick another with --port.`) : e);
    server.once('error', startFailed);
    server.listen(port, host, () => {
      server.off('error', startFailed);
      const llm = llmFromEnv();
      const where = `http://${host}:${server.address().port}`;
      const aiLine = !llm ? 'not set. Everything except AI answers works. Add a key with: npx mikiwame provider' : llmProblem(llm) ? `cannot be used: ${llmProblem(llm)}` : `${llm.providerName || llm.provider} (${llm.model})${llm.baseUrl ? ` @ ${llm.baseUrl}` : ''}`;
      log(`mikiwame running at ${where}`);
      log(`  AI      ${aiLine}`);
      if (mode === 'token') log('  Access  needs the developer token in .explain/dev-token (enter it in the chat settings)');
      if (verbose) {
        log(`  Widget  <script type="module" src="${where}/explain/widget/explain-widget.js"></script>`);
        log(`          <explain-widget server="${where}/explain"></explain-widget>`);
        log(`  Index   ${indexPath}`);
        log(`  Access  ${mode}${mode === 'open' ? ' (only requests from this computer)' : ''}`);
      }
      log('  Stop    Ctrl+C        Help  npx mikiwame help');
      ok(server);
    });
  });
}

// ---------------- bug hunting ----------------

// core.quotepath=off: non-ASCII file names come through as they are ("café.js", not "caf\303\251.js").
const git = (root, args) => run('git', ['-c', 'core.quotepath=off', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'] });

/** A path as git prints it in a diff header: C-quoted ("a\tb", "\303\251") when it has special characters. */
export function unquoteGitPath(s) {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes = [];
  const body = s.slice(1, -1);
  const ESC = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const n = body[i + 1];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 3; } else { bytes.push(ESC[n] ?? n.charCodeAt(0)); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}
/** The new-side path of a "+++ b/path" diff line, or null for /dev/null. */
const diffPath = (line) => {
  const m = line.match(/^\+\+\+ (.*?)\t?$/);
  if (!m) return undefined;
  if (m[1] === '/dev/null') return null;
  return unquoteGitPath(m[1]).replace(/^b\//, '');
};
const DIFF_ARGS = ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];
const numberedFrom = (lines, start) => lines.map((l, i) => `${String(start + i).padStart(4)}  ${l}`).join('\n');
const TEST_OR_DEMO = /(^|\/)(tests?|__tests__|spec|e2e|demo|examples?|fixtures?)\/|[._-](test|spec)\.[a-z]+$/i;
/** [2,3,4,9] -> "2-4,9" */
const lineRanges = (nums) => nums.sort((a, b) => a - b)
  .reduce((out, n) => { const last = out.at(-1); if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]); return out; }, [])
  .map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',');

/** Changed lines per file: working tree vs HEAD, or vs the merge-base with `base` (whole branch). New files count fully. */
export function changedLines(root, base) {
  let from = 'HEAD';
  try {
    if (base) from = git(root, ['merge-base', base, 'HEAD']).trim();
    else git(root, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw new Error(base ? `Cannot compare with "${base}". Is it a branch or commit in this repo?` : 'This folder is not a git repo with at least one commit. Use: mikiwame bugs <file>');
  }
  // Fixed prefixes: a user's diff.noprefix / diff.mnemonicPrefix setting must not change how paths are read.
  const diff = git(root, [...DIFF_ARGS, from]);
  const changed = new Map();
  let file = null;
  for (const line of diff.split('\n')) {
    const f = diffPath(line);
    if (f !== undefined) { file = f; continue; }
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (h && file) {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      const set = changed.get(file) || new Set();
      for (let i = 0; i < Math.max(count, 1); i++) set.add(start + i); // count 0 = deletion: mark where it was
      changed.set(file, set);
    }
  }
  // New files count fully, but never dependencies, build output, secrets or lockfiles (same rules as the indexer),
  // even when the repo's .gitignore forgot them.
  for (const f of git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter((p) => p && !skipPath(p)).slice(0, 300)) {
    try { changed.set(f, new Set(readFileSync(join(root, f), 'utf8').split('\n').map((_, i) => i + 1))); } catch {}
  }
  for (const f of [...changed.keys()]) if (skipPath(f)) changed.delete(f);
  return { changed, diff };
}

/** Code context for a set of files: the symbols touching `lines` (or all), with current source from disk. */
function fileContext(root, files, { budget = 26000 } = {}) {
  const parts = [];
  const chunks = [];
  const sources = [];
  const names = [];
  const skipped = [];
  const partial = [];
  const unreadable = [];
  const shown = []; // line ranges put in the prompt: findings' file:line are checked against these
  const lineCounts = []; // {path, lines}: a minimal index for citation checks when there is no code index
  let used = 0;
  // Product code first, tests and demos last, so a tight budget is spent where bugs hurt most.
  const ordered = [...files].sort(([a], [b]) => Number(TEST_OR_DEMO.test(a)) - Number(TEST_OR_DEMO.test(b)));
  for (const [file, lines] of ordered) {
    const info = languageFor(file);
    if (!info || info.doc) continue;
    let text;
    try { text = redact(readFileSync(join(root, file), 'utf8')); } catch (e) { unreadable.push(`${file} (${e.code || e.message})`); continue; }
    const all = text.split(/\r?\n/);
    lineCounts.push({ path: file, lines: all.length });
    const syms = info.lang ? extractSymbols(all, info.lang).filter((s) => s.kind !== 'class') : [];
    const touched = lines ? syms.filter((s) => [...lines].some((l) => l >= s.line && l <= s.end)) : syms;
    const ranges = touched.map((s) => [s.line, Math.min(s.end, s.line + 150), s.name]);
    // Changes outside any function (top-level code, config): show a window around them.
    if (lines) for (const l of lines) if (!ranges.some(([a, b]) => l >= a && l <= b)) ranges.push([Math.max(1, l - 6), Math.min(all.length, l + 6), null]);
    if (!lines && !ranges.length) ranges.push([1, Math.min(all.length, 200), null]);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) { const last = merged.at(-1); if (last && r[0] <= last[1] + 1) { last[1] = Math.max(last[1], r[1]); last[2] = last[2] || r[2]; } else merged.push([...r]); }
    const blocks = merged.map(([a, b, name]) => {
      const code = all.slice(a - 1, b);
      return { a, name, code, text: `<code file="${escapeAttr(file)}" lines="${a}-${b}"${name ? ` symbol="${escapeAttr(name)}"` : ''}${lines ? ` changed_lines="${lineRanges([...lines].filter((l) => l >= a && l <= b))}"` : ''}>\n${escapeTags(numberedFrom(code, a))}\n</code>` };
    });
    const size = blocks.reduce((n, b) => n + b.text.length, 0);
    // A file goes whole into a pass, or waits for the next one. Only a file bigger than a whole pass is cut.
    if (parts.length && used + size > budget) { skipped.push(file); continue; }
    for (const blk of blocks) {
      if (used + blk.text.length > budget) { partial.push(file); break; }
      used += blk.text.length;
      parts.push(blk.text);
      chunks.push({ file, line: blk.a, code: blk.code.join('\n') });
      sources.push({ file, line: blk.a, name: blk.name || undefined });
      shown.push({ file, start: blk.a, end: blk.a + blk.code.length - 1, kind: 'code' });
      if (blk.name) names.push(blk.name);
    }
  }
  return { parts, chunks, sources, names, skipped, partial, unreadable, shown, lineIndex: { files: lineCounts } };
}

/** Splits a unified diff into per-file sections. */
function diffByFile(diff) {
  const out = new Map();
  for (const sec of diff.split(/\n(?=diff --git )/)) {
    const line = sec.split('\n').find((l) => l.startsWith('+++ '));
    const f = line && diffPath(line);
    if (f) out.set(f, sec);
  }
  return out;
}

/** Builds one bug-hunting prompt for some files; returns what did not fit, for the next pass. */
function bugPass(root, files, { index, only, diffSections, budget }) {
  const fc = fileContext(root, files, { budget });
  if (!fc.parts.length) return null;
  const parts = [...fc.parts];
  const shownFiles = new Set(fc.sources.map((s) => s.file));
  // The raw diff carries the same secrets as the code (often the very key that was just added): redact it too.
  const diff = redactDiff([...shownFiles].map((f) => diffSections?.get(f)).filter(Boolean).join('\n'));
  if (diff) parts.push(`<diff>\n${escapeTags(diff.length > 15000 ? diff.slice(0, 15000) + '\n…[truncated]' : diff)}\n</diff>`);
  // Who calls the changed code (from the index): what else could break.
  if (index && fc.names.length) {
    const byId = new Map(index.symbols.map((s) => [s.id, s]));
    const wanted = new Set(index.symbols.filter((s) => fc.names.includes(s.name)).map((s) => s.id));
    const callers = index.calls.filter(([, b]) => wanted.has(b)).map(([a, b, via]) => `${byId.get(a)?.name} (${byId.get(a)?.file}:${byId.get(a)?.line}) ${isConfirmed(via) ? 'calls' : 'may call'} ${byId.get(b)?.name}${isConfirmed(via) ? '' : ` [unconfirmed: ${unconfirmedLabel(via)}]`}`);
    if (callers.length) parts.push(`<callers_of_changed_code>\n${escapeTags([...new Set(callers)].slice(0, 30).join('\n'))}\n</callers_of_changed_code>`);
  }
  const sig = formatSignals(scanSignals(fc.chunks, { onlyLines: only }));
  if (sig) parts.push(sig);
  return { context: parts.join('\n\n'), sources: fc.sources, skipped: fc.skipped, partial: fc.partial, unreadable: fc.unreadable, shown: fc.shown, lineIndex: fc.lineIndex };
}

/**
 * @param {object} o
 * @param {string} [o.target]   a file path or folder, or a feature/question (needs the index); omit for your current changes
 * @param {string} [o.base]     compare the branch with this base (e.g. main) instead of uncommitted changes
 * @param {'critical'|'high'|'medium'|'low'} [o.failOn]  exit code 1 if a finding at or above this severity is reported
 * @param {number} [o.passes]   big change sets are checked in up to this many AI calls (default 3)
 * @param {(o:{system:string,messages:object[]})=>Promise<string>} [o.askFn]  replace the AI call (tests)
 */
export async function cmdBugs({ target, base, indexPath, dryRun, failOn, passes = 3, root = '.', model, askFn, budget = 26000 }) {
  root = resolve(root);
  const ixPath = indexPath || join(root, DEFAULT_INDEX);
  const index = existsSync(ixPath) ? loadIndex(ixPath) : null;
  const jobs = []; // {question, context, sources}
  let notChecked = [];
  const partial = [];
  const unreadable = [];

  if (target && !existsSync(resolve(root, target))) {
    if (!index) throw new Error(`"${target}" is not a file, and there is no code index to search. Run "mikiwame index" first, or pass a file path.`);
    const r = retrieveForDev(index, { question: target, signals: true });
    jobs.push({ question: `Find bugs in: ${target}`, context: r.context, sources: r.sources, shown: r.shown });
  } else {
    let files;
    let only;
    let diffSections;
    let question;
    if (target) {
      const abs = resolve(root, target);
      const rel = relative(root, abs).split(sep).join('/');
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`"${target}" is outside ${root}. Run mikiwame bugs from that project (or pass --root).`);
      let list;
      if (statSync(abs).isDirectory()) {
        try {
          list = git(root, ['ls-files', '-z', '--', rel || '.']).split('\0').filter(Boolean);
        } catch {
          list = listFiles(root).filter((p) => !rel || p === rel || p.startsWith(rel + '/')); // not a git repo: walk it
        }
        list = list.filter((p) => !skipPath(p));
        if (list.length > 200) notChecked = list.slice(200);
      } else list = [rel];
      files = new Map(list.slice(0, 200).map((f) => [f, null]));
      question = `Find bugs in ${target}.`;
    } else {
      const { changed, diff } = changedLines(root, base);
      if (!changed.size) return 'No changes to check. (Use "mikiwame bugs <file>" for a file, or --base main for your whole branch.)';
      files = changed;
      only = changed;
      diffSections = diffByFile(diff);
      question = base
        ? `Find bugs introduced on this branch (compared with ${base}). Focus on the changed lines, but report anything they break.`
        : 'Find bugs in my current changes. Focus on the changed lines, but report anything they break.';
    }
    let remaining = files;
    for (let i = 0; i < Math.max(1, passes) && remaining.size; i++) {
      const pass = bugPass(root, remaining, { index, only, diffSections, budget });
      if (!pass) break;
      jobs.push({ question, context: pass.context, sources: pass.sources, shown: pass.shown, lineIndex: pass.lineIndex });
      partial.push(...pass.partial);
      unreadable.push(...pass.unreadable);
      remaining = new Map([...remaining].filter(([f]) => pass.skipped.includes(f)));
    }
    notChecked = [...notChecked, ...remaining.keys()].filter((f) => languageFor(f) && !languageFor(f).doc);
    if (!jobs.length) return 'Nothing to check: no source files in the selection.';
  }

  const tail = notChecked.length
    ? `\n\nNot checked (still too much after ${jobs.length} passes; use --passes <n> or "mikiwame bugs <file>"):\n${notChecked.map((f) => `  ${f}`).join('\n')}`
    : '';
  const cut = (partial.length ? `\n\nOnly partly checked (file too big for one pass): ${partial.join(', ')}` : '')
    + (unreadable.length ? `\n\nCould not read, so not checked: ${unreadable.join(', ')}` : '');
  if (dryRun) {
    return jobs
      .map((j, i) => `${jobs.length > 1 ? `===== pass ${i + 1} of ${jobs.length} =====\n` : ''}${redact(`SYSTEM:\n${devSystemPrompt({ context: j.context, lens: 'bugs' })}\n\nUSER:\n${j.question}`)}`)
      .join('\n\n') + tail + cut;
  }
  let call = askFn;
  if (!call) {
    const llm = llmOrThrow();
    assertCliConsent(llm, { dir: dirname(resolve(indexPath || DEFAULT_INDEX)) });
    call = ({ system, messages }) => ask({ ...llm, model: model || llm.model, system, messages, maxTokens: 2500 });
  }
  const answers = [];
  const findings = [];
  let unparsed = 0;
  for (const [i, j] of jobs.entries()) {
    // Redacted here as well as in ask(), so a replacement askFn never sees secrets either.
    const text = await call(redactPrompt({ system: devSystemPrompt({ context: j.context, lens: 'bugs' }), messages: [{ role: 'user', content: j.question }] }));
    const read = readFindings(text);
    findings.push(...read.severities);
    if (!read.severities.length && !read.noBugs) unparsed++;
    const checked = j.sources.length ? '\n\nChecked:\n' + j.sources.slice(0, 15).map((s) => `  ${s.file}:${s.line}  ${s.name || ''}`).join('\n') : '';
    // The file:line of each finding is checked against the code that was actually reviewed.
    const cites = checkCitations(j.lineIndex || index || { files: [] }, j.shown || [], text);
    const bad = cites.list.filter((c) => c.status !== 'valid');
    const citeNote = bad.length ? `\n\nLocations that do not check out (verify before acting on them):\n${bad.map((c) => `  ! ${c.text}  ${c.status === 'invalid' ? 'no such file or line' : 'not in the code that was checked'}`).join('\n')}` : '';
    answers.push((jobs.length > 1 ? `## Part ${i + 1} of ${jobs.length}\n\n` : '') + text + citeNote + checked);
  }
  let all = answers.join('\n\n');
  if (failOn) {
    const levels = { critical: 0, high: 1, medium: 2, low: 3 };
    const worst = Math.min(...findings.map((s) => levels[s]), 9);
    if (worst <= levels[failOn]) process.exitCode = 1;
    // A CI gate must not pass because the answer could not be read.
    if (unparsed) {
      process.exitCode = 1;
      all += `\n\n--fail-on ${failOn}: ${unparsed === 1 ? 'one answer' : `${unparsed} answers`} had neither findings in the expected "**[severity] title**" form nor "No bugs found", so the result cannot be trusted: failing.`;
    }
  }
  return all + tail + cut;
}

/**
 * Severities of the findings in a bug-hunting answer: only finding headings ("**[high] Title** — path:line"),
 * never severities mentioned in the "Checked and OK" list of dismissed leads or inside the text.
 */
export function readFindings(text) {
  const body = String(text).split(/^\s*(?:#{1,6}\s*|[-*]\s*)?\**\s*Checked and OK\b/im)[0];
  const severities = [...body.matchAll(/^\s*(?:#{1,6}\s+|[-*]\s+|\d+[.)]\s+)?\*\*\s*\[(critical|high|medium|low)\]/gim)].map((m) => m[1].toLowerCase());
  return { severities, noBugs: /\bno bugs found\b/i.test(body) };
}

// ---------------- one-command setup: init + doctor ----------------
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { graphifyCommand } from '../src/indexer/graphify.js';

export const TOKEN_FILE = '.explain/dev-token';

/** Where to paste the widget, by framework. Returns {file, hint} or null. */
export function detectFrontend(root) {
  const has = (p) => existsSync(join(root, p));
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch {}
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const first = (...c) => c.find(has);
  if (deps.next) {
    const f = first('app/layout.tsx', 'app/layout.jsx', 'src/app/layout.tsx', 'src/app/layout.jsx', 'pages/_document.tsx', 'pages/_document.jsx', 'pages/_app.tsx', 'pages/_app.jsx');
    return { framework: 'Next.js', file: f, hint: 'inside <body>, using next/script: <Script type="module" src="..."/> plus the <explain-widget> tag' };
  }
  if (deps.nuxt) return { framework: 'Nuxt', file: first('app.vue', 'layouts/default.vue'), hint: 'in the root layout template' };
  if (deps['@sveltejs/kit']) return { framework: 'SvelteKit', file: first('src/app.html'), hint: 'before </body>' };
  if (deps['@angular/core']) return { framework: 'Angular', file: first('src/index.html'), hint: 'before </body>' };
  if (deps.vite || deps.react || deps.vue || deps.svelte || deps['solid-js']) return { framework: 'Vite / SPA', file: first('index.html', 'public/index.html', 'src/index.html'), hint: 'before </body>' };
  if (has('manage.py')) return { framework: 'Django', file: first('templates/base.html', 'templates/layout.html'), hint: 'in your base template, before </body>' };
  if (has('Gemfile')) return { framework: 'Rails', file: first('app/views/layouts/application.html.erb'), hint: 'before </body>' };
  if (has('composer.json')) return { framework: 'PHP / Laravel', file: first('resources/views/layouts/app.blade.php', 'resources/views/welcome.blade.php'), hint: 'before </body>' };
  const html = first('index.html', 'public/index.html', 'static/index.html', 'templates/base.html', 'templates/index.html', 'src/main/resources/templates/index.html', 'wwwroot/index.html');
  return html ? { framework: 'HTML', file: html, hint: 'before </body>' } : null;
}

export function ensureGitignore(root, entries) {
  const path = join(root, '.gitignore');
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch {}
  const missing = entries.filter((e) => !text.split(/\r?\n/).some((l) => l.trim() === e || l.trim() === e.replace(/\/$/, '')));
  if (missing.length) appendFileSync(path, `${text && !text.endsWith('\n') ? '\n' : ''}# mikiwame\n${missing.join('\n')}\n`);
  return missing;
}

export function readDevToken(root) {
  try { return readFileSync(join(root, TOKEN_FILE), 'utf8').trim() || null; } catch { return null; }
}

/** `mikiwame init`: everything a repo needs, in one command. */
export function cmdInit({ dir = '.', graphify, log = console.log, port = 4500, verbose = false, manual = false }) {
  const root = resolve(dir);
  const detail = verbose ? log : () => {};
  const canGraphify = graphify !== false && !!graphifyCommand();
  detail(`Setting up mikiwame in ${root}`);
  let result;
  const quiet = (m) => { if (verbose || / skipped \(|ignored the graphify/.test(m)) log('  ' + m.trim()); else if (/^Read \d+ files/.test(m)) log('\u2713 ' + m.trim()); };
  try {
    result = cmdIndex({ dir: root, graphify: canGraphify ? true : 'auto', log: quiet, verbose });
  } catch (e) {
    if (!canGraphify) throw e;
    detail(`  graphify failed (${e.message.split('\n')[0]}); indexing without it.`);
    result = cmdIndex({ dir: root, graphify: false, log: quiet, verbose });
  }

  let token = process.env.EXPLAIN_DEV_TOKEN || readDevToken(root);
  if (!token) {
    token = randomBytes(18).toString('base64url');
    mkdirSync(join(root, '.explain'), { recursive: true });
    writeFileSync(join(root, TOKEN_FILE), token + '\n');
  }
  const added = ensureGitignore(root, ['.explain/', ...(existsSync(join(root, 'graphify-out')) ? ['graphify-out/'] : [])]);
  if (verbose) log(`  Developer token: ${token} (saved in ${TOKEN_FILE}${added.length ? `; added ${added.join(', ')} to .gitignore` : ''}). Keep it private.`);

  const fe = detectFrontend(root);
  if (manual) {
    log('\nTo add the chat icon yourself instead of using `mikiwame start`' + (fe ? ` (${fe.framework}: ${fe.file || 'your main HTML page'}, ${fe.hint}):` : ' (your main HTML page, before </body>):'));
    log(`  <script type="module" src="http://localhost:${port}/explain/widget/explain-widget.js"></script>`);
    log(`  <explain-widget server="http://localhost:${port}/explain"></explain-widget>`);
    log('then run: npx mikiwame serve --cors <your app URL>');
  }
  log('\u2713 Ready. Next: npx mikiwame start');
  return { token, outPath: result.outPath, frontend: fe };
}

/** `mikiwame doctor`: checks the setup and says exactly how to fix each problem. */
export async function cmdDoctor({ dir = '.', indexPath, ping = false, log = console.log }) {
  const root = resolve(dir);
  const ixPath = resolve(indexPath || join(root, DEFAULT_INDEX));
  let problems = 0;
  const ok = (m) => log(`✓ ${m}`);
  const bad = (m, fix) => { problems++; log(`✗ ${m}${fix ? `\n    Fix: ${fix}` : ''}`); };
  const warn = (m, fix) => log(`! ${m}${fix ? `\n    Tip: ${fix}` : ''}`);

  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) ok(`Node ${process.versions.node}`); else bad(`Node ${process.versions.node} is too old`, 'install Node 20 or newer');

  let index = null;
  try { index = JSON.parse(readFileSync(ixPath, 'utf8')); } catch {}
  if (!index) bad('Your code has not been read yet', 'run: npx mikiwame start');
  else {
    const langs = Object.entries(index.stats.languages).map(([k, v]) => `${k} ${v}`).join(', ');
    ok(`Code index: ${index.stats.files} files (${langs}), ${index.stats.symbols} functions/classes, ${index.routes.length} routes`);
    const days = (Date.now() - Date.parse(index.createdAt)) / 864e5;
    let behind = null;
    if (index.gitHead) { try { behind = Number(git(root, ['rev-list', '--count', `${index.gitHead}..HEAD`]).trim()); } catch {} }
    if (behind) warn(`Index is ${behind} commit${behind === 1 ? '' : 's'} behind HEAD`, 'run: mikiwame index   (or add it to a git hook / CI)');
    else if (days > 14) warn(`Index is ${Math.round(days)} days old`, 'run: mikiwame index');
    // Commits are not the whole story: uncommitted edits move code too, and then cited line numbers are wrong.
    const stale = staleFiles(root, index);
    if (stale.unknown) warn('Index has no file fingerprints, so changed files cannot be detected', 'run: mikiwame index');
    else if (stale.changed.length || stale.missing.length) {
      const list = [...stale.changed, ...stale.missing.map((p) => `${p} (deleted)`)];
      warn(`${list.length} indexed file${list.length === 1 ? ' has' : 's have'} changed since indexing, so line numbers in answers may be off: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}`, 'run: mikiwame index');
    }
    if (index.stats.skipped) warn(`${index.stats.skipped} file${index.stats.skipped === 1 ? ' was' : 's were'} found but not indexed (${summarizeSkipped(index.skipped)})`, 'mikiwame cannot see them; see "skipped" in the index');
    if (index.stats.notIndexed) warn(`${index.stats.notIndexed} files were left out by --max-files`, 'raise --max-files to index them');
    if ((index.version || 1) < INDEX_VERSION) warn('Index was built by an older version of mikiwame', 'run: mikiwame index');
    if (index.graph) ok(`graphify graph merged: ${index.graph.stats.added} extra symbols, ${index.graph.stats.calls} extra calls, ${index.graph.communities.length} modules`);
  }
  const g = graphifyCommand();
  if (g) ok('graphify installed' + (index && !index.graph ? ' (not used yet: run mikiwame index --graphify)' : ''));
  else if (!process.env.EXPLAIN_QUIET_DOCTOR) log('  (optional) pip install graphifyy gives a more precise code map');

  const llm = llmFromEnv();
  if (!llm) bad('No AI provider configured', 'set ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, or OPENAI_BASE_URL (or run: mikiwame provider)');
  else if (llmProblem(llm)) bad(`AI provider settings do not work: ${llmProblem(llm)}`, 'set the matching key/baseUrl, or remove EXPLAIN_PROVIDER to pick from the keys you have');
  else {
    ok(`AI provider: ${llm.providerName || llm.provider} ${llm.model}${llm.baseUrl ? ` @ ${llm.baseUrl}` : ''}`);
    if (ping) {
      const check = await probeProvider(llm);
      if (check.ok) ok(`AI answered (${check.providerName} / ${check.model}): ${check.reply} (${check.latencyMs} ms)`);
      else bad(`AI call failed [${check.kind}]: ${check.message}`, recoveryHintFor(check.kind) || 'check the key, the model name (EXPLAIN_MODEL) and network access');
    }
  }

  // The Rust engine is optional: everything has a JavaScript path. Report what is true, and test it for real.
  const eng = engineStatus();
  if (!eng.available) warn(`Rust engine not in use: ${eng.reason}`, 'optional: the JavaScript implementation handles everything; to build it, install Rust and run: npm run engine:build');
  else {
    try {
      const client = getEngineClient();
      const h = await client.health();
      ok(`Rust engine ${client.info.engine.version} (protocol ${client.info.protocol}, ${eng.source}) is healthy, pid ${h.pid}`);
    } catch (e) {
      warn(`Rust engine found but not usable: ${e.message}`, 'the JavaScript implementation is used instead; rebuild with: npm run engine:build');
    } finally { await stopEngine(); }
  }

  if (process.env.EXPLAIN_DEV_TOKEN || readDevToken(root)) ok('Developer token configured');

  let gi = '';
  try { gi = readFileSync(join(root, '.gitignore'), 'utf8'); } catch {}
  if (!/^\.explain\/?\s*$/m.test(gi)) warn('.explain/ is not in .gitignore (the index contains source code and the dev token)', 'add ".explain/" to .gitignore');

  log(problems ? `\n${problems} thing${problems === 1 ? '' : 's'} to fix.` : '\nAll good.');
  if (problems) process.exitCode = 1;
  return problems;
}

// ---------------- knowledge engine: persistent graph + question memory ----------------

/** Terminal rendering of an engine answer: text, sources, coverage, confidence, citation check, how to verify. */
export function formatAnswer(r) {
  const out = [r.text];
  const ev = r.evidence || {};
  if (ev.deterministic) return r.text;
  if (ev.reused) out.push('', `(${ev.reused.note} Verified ${ev.reused.verifiedAt}.)`);
  if (r.sources?.length) out.push('', 'Sources:', ...r.sources.slice(0, 15).map((s) => `  ${s.file}:${s.line}  ${s.name || ''}`));
  if (ev.coverage) {
    const mark = { verified: 'verified', inferred: 'inferred', missing: 'MISSING', unresolved: 'UNRESOLVED', not_detected: 'not detected', not_applicable: 'n/a' };
    out.push('', 'Coverage: ' + ev.coverage.stages.filter((s) => s.status !== 'not_applicable').map((s) => `${s.label} ${mark[s.status] || s.status}`).join(' · '));
  }
  const gaps = (ev.gaps || []).filter((g) => g.type !== 'note');
  if (gaps.length) out.push('', 'Not found / uncertain:', ...gaps.slice(0, 8).map((g) => `  - ${g.text}`));
  if (ev.citations) {
    const c = ev.citations;
    const bad = (c.list || []).filter((x) => x.status !== 'valid');
    out.push('', `Citations: ${c.valid}/${c.valid + c.outside + c.invalid} point at the evidence${bad.length ? ` — NOT verified: ${bad.map((x) => `${x.text} (${x.status.replace('_', ' ')})`).join(', ')}` : ''}`);
  }
  if (ev.confidence) out.push(`Confidence: ${ev.confidence.level} (${ev.confidence.reasons?.join('; ') || ev.confidence.score})`);
  if (r.answerId && !ev.reused) out.push(`Answer #${r.answerId} is unverified. If it is right: mikiwame knowledge verify ${r.answerId}`);
  return out.join('\n');
}

/**
 * Builds or updates .explain/knowledge.db (incremental by default). Returns null when this Node has no node:sqlite.
 * @param {{dir?: string, indexPath?: string, full?: boolean, maxFiles?: number, graph?: string|false|null}} o
 */
export async function cmdKnowledgeBuild({ dir = '.', indexPath, full = false, maxFiles = 200_000, graph = null, log = console.log, verbose = false }) {
  if (!KnowledgeEngine.available()) { if (verbose) log(`  knowledge graph: skipped. ${KnowledgeEngine.unavailableReason()}`); return null; }
  const say = verbose ? log : () => {};
  const root = resolve(dir);
  const kdir = dirname(resolve(indexPath || join(root, DEFAULT_INDEX)));
  const engine = openKnowledge({ dir: kdir, root });
  try {
    const s = await engine.build({ full, maxFiles, graph, log: (m) => say(m) });
    const f = s.files;
    const prov = Object.entries(s.byProvenance || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    say(`Knowledge graph generation ${s.generation} (${s.mode}${s.noChanges ? ', no changes' : ''}) in ${(s.ms / 1000).toFixed(1)}s`);
    say(`  files: ${f.indexed} indexed (${f.added} added, ${f.changed} changed, ${f.deleted} deleted, ${f.renamed} renamed, ${f.unchanged} unchanged), ${f.skipped} not indexed`);
    say(`  ${s.entities} entities, ${s.edges} relationships (${prov || 'none'}); ${s.ambiguous} ambiguous, ${s.unresolved} unresolved`);
    say(`  embeddings (${s.embeddings.model || 'off'}): ${s.embeddings.computed} computed, ${s.embeddings.cached} reused${s.embeddings.error ? `, unavailable: ${s.embeddings.error}` : ''}`);
    if (s.staleAnswers) say(`  ${s.staleAnswers} remembered answer(s) became stale because their code changed`);
    say(`  wrote ${join(kdir, 'knowledge.db')}`);
    return s;
  } finally { engine.close(); }
}

/** Re-indexes incrementally whenever files change (debounced). Resolves when the watcher is closed. */
export function cmdKnowledgeWatch({ dir = '.', indexPath, log = console.log, debounceMs = 600 }) {
  const root = resolve(dir);
  let timer = null;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    try { await cmdKnowledgeBuild({ dir: root, indexPath, log }); } catch (e) { log(`  knowledge build failed (previous generation kept): ${e.message}`); }
    running = false;
    if (again) { again = false; run(); }
  };
  const watcher = (require_watch())(root, { recursive: true }, (_, file) => {
    const f = String(file || '').replace(/\\/g, '/');
    if (!f || /(^|\/)(\.git|\.explain|node_modules|graphify-out)(\/|$)/.test(f)) return;
    clearTimeout(timer);
    timer = setTimeout(run, debounceMs);
  });
  log(`Watching ${root} for changes (Ctrl+C to stop)…`);
  run();
  return watcher;
}
import { watch as fsWatch } from 'node:fs';
const require_watch = () => fsWatch;

/** mikiwame knowledge <status|gaps|uncertain|unindexed|unexplained|stale|questions|verify|reject|show> */
export function cmdKnowledge({ sub = 'status', arg, indexPath, answerId, log = console.log }) {
  if (!KnowledgeEngine.available()) throw new Error(KnowledgeEngine.unavailableReason());
  const kdir = dirname(resolve(indexPath || DEFAULT_INDEX));
  if (!hasKnowledge(kdir)) throw new Error(`No knowledge graph in ${kdir}. Run: mikiwame index`);
  const engine = openKnowledge({ dir: kdir, root: dirname(kdir) });
  try {
    const kind = { gaps: 'missing', missing: 'missing', uncertain: 'uncertain', unindexed: 'unindexed', unexplained: 'unexplained', stale: 'stale', status: 'status' }[sub];
    if (kind) return engine.report(kind, { answerId: answerId ?? (arg ? Number(arg) : undefined) });
    if (sub === 'verify' || sub === 'reject') {
      if (!arg) throw new Error(`Usage: mikiwame knowledge ${sub} <answer id>`);
      const r = engine.feedback(Number(arg), sub === 'verify' ? 'confirm' : 'reject', { by: 'cli' });
      return r.ok ? `Answer #${arg} is now ${r.status}.` : `Answer #${arg} not promoted: ${r.reason}`;
    }
    if (sub === 'questions') {
      const rows = engine.memory.store.questions(30);
      return rows.length ? rows.map((q) => `#${q.id}  [${q.last_status || '-'}]  x${q.times_asked}  ${q.text.slice(0, 90)}`).join('\n') : 'No questions yet.';
    }
    if (sub === 'show') {
      const a = engine.memory.store.answer(Number(arg));
      if (!a) throw new Error(`No answer #${arg}`);
      const f = engine.memory.freshness(a.id);
      return [`Answer #${a.id} — ${a.status}, citations ${a.citation_status}, confidence ${a.confidence}`, `Evidence: ${f.fresh ? 'unchanged' : 'CHANGED: ' + f.reasons.join('; ')}`, '', a.text].join('\n');
    }
    throw new Error('Usage: mikiwame knowledge status|gaps [id]|uncertain [id]|unindexed|unexplained [id]|stale|questions|show <id>|verify <id>|reject <id>');
  } finally { engine.close(); }
}


// ---------- mikiwame trace: run an app with execution recording ----------
const NODE_LIKE = /^(node|nodejs|npm|npx|pnpm|yarn|tsx|ts-node|nodemon|bun)(\.exe|\.cmd)?$/i;

/**
 * Starts `command` with the tracing preload. Nothing about the app changes: the preload instruments project source as
 * it loads and sends spans to the explain server. Returns the app's exit code.
 */
export async function cmdTrace({ command, level = 'basic', sample, server = 'http://127.0.0.1:4500', exclude, propagate, indexPath, log = console.log, env = process.env }) {
  if (!command?.length) throw new Error('Usage: mikiwame trace [--level basic|detailed|values] -- <command>   e.g.  mikiwame trace -- node server.js');
  if (!LEVELS.includes(level) || level === 'off') throw new Error(`--level must be one of: ${LEVELS.filter((l) => l !== 'off').join(', ')}`);
  if (sample !== undefined && !(Number(sample) >= 0 && Number(sample) <= 1)) throw new Error('--sample must be a number from 0 to 1.');
  const base = String(server).replace(/\/+$/, '');
  const ingest = `${base}/explain/trace/ingest`;
  const root = process.cwd();
  // The token `mikiwame init` saved next to the index, or the environment's.
  const token = env.EXPLAIN_DEV_TOKEN || readDevToken(root) || undefined;
  const exe = command[0].split(/[\\/]/).pop();
  if (!NODE_LIKE.test(exe)) log(`Warning: "${exe}" is not a Node command. Only Node.js code is instrumented today; if it starts a Node process, that process is traced.`);
  if (level === 'values') log('Capture level "values": argument and return VALUES are recorded (secret-looking keys, tokens, emails and long numbers are replaced). Use "basic" or "detailed" if unsure.');
  // Is the server there? Spans are dropped (bounded) if it is not, never blocking the app.
  try {
    const r = await fetch(`${base}/explain/config`, { headers: token ? { 'x-explain-dev-token': token } : {}, signal: AbortSignal.timeout(2000) });
    const cfg = await r.json();
    if (!cfg.unlocked) log(`Warning: ${base} did not accept this machine (${cfg.access === 'off' ? 'developer access is off' : 'it needs the developer token'}); spans will be refused.`);
    else log(`Recording to ${base} (level ${level}). Open the widget to inspect traces.`);
  } catch (e) {
    log(`Warning: no explain server at ${base} (${e.cause?.code || e.message}). Start it with: mikiwame serve. The app runs, and recorded spans are held briefly and then dropped.`);
  }
  const register = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'trace', 'register.js')).href;
  const nodeOptions = `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ''}--import=${register}`;
  const child = spawn(command[0], command.slice(1), {
    stdio: 'inherit', shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command[0]),
    env: {
      ...withoutProviderSecrets(env), NODE_OPTIONS: nodeOptions, EXPLAIN_TRACE_LEVEL: level, EXPLAIN_TRACE_ROOT: root, EXPLAIN_TRACE_SINK: ingest,
      ...(token ? { EXPLAIN_TRACE_TOKEN: token } : {}), ...(sample !== undefined ? { EXPLAIN_TRACE_SAMPLE: String(sample) } : {}),
      ...(exclude ? { EXPLAIN_TRACE_EXCLUDE: exclude } : {}), ...(propagate ? { EXPLAIN_TRACE_PROPAGATE: propagate } : {}),
    },
  });
  const forward = (sig) => () => { try { child.kill(sig); } catch { /* already gone */ } };
  process.once('SIGINT', forward('SIGINT'));
  process.once('SIGTERM', forward('SIGTERM'));
  return new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`Could not start "${command[0]}": ${e.message}`)));
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** `mikiwame debug --attach <port> [--watch file:line,...] [--seconds N] [--ask]`: pulls its own options out of argv (`--watch` takes a value here). */
export function parseDebugArgs(argv) {
  const out = { attach: undefined, watch: undefined, route: undefined, seconds: undefined, ask: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (name) => { const eq = a.startsWith(`${name}=`); const v = eq ? a.slice(name.length + 1) : argv[++i]; if (v === undefined || (!eq && v.startsWith('--'))) throw new Error(`${name} needs a value.`); return v; };
    if (a === '--attach' || a.startsWith('--attach=')) { const v = val('--attach'); const n = Number(v); if (!/^\d+$/.test(v) || n < 1 || n > 65535) throw new Error('--attach needs the inspector port (1 to 65535), e.g. a process started with node --inspect=9229.'); out.attach = n; }
    else if (a === '--watch' || a.startsWith('--watch=')) out.watch = val('--watch');
    else if (a === '--route' || a.startsWith('--route=')) { out.route = val('--route'); parseRoute(out.route); }
    else if (a === '--seconds' || a.startsWith('--seconds=')) { const v = val('--seconds'); const n = Number(v); if (!Number.isFinite(n) || n < 0.1 || n > MAX_SECONDS) throw new Error(`--seconds must be between 0.1 and ${MAX_SECONDS}.`); out.seconds = n; }
    else if (a === '--ask') out.ask = true;
    else out.rest.push(a);
  }
  if (out.attach === undefined) throw new Error('Usage: mikiwame debug --attach <port> [--route "POST /api/login"] [--watch file:line[,file:line]] [--seconds N] [--ask]\nWithout --watch, the points are planned from the code of the route (or taken from the newest failing recording). Start your app with `node --inspect=<port> server.js` first. Nothing is paused and nothing in your code changes.');
  return out;
}

/** The project index and root a route plan needs; absent when there is no index (the plan then says so). */
function planContext(indexPath) {
  try { const index = loadIndex(indexPath); return { index, root: process.cwd(), paths: index.files.map((f) => f.path) }; } catch { return {}; }
}

const compact = (v) => { const j = JSON.stringify(v); return j && j.length > 120 ? `${j.slice(0, 117)}...` : j; };

/** Watch a running Node process, print hits live, then the data-flow summary; with `ask`, a layered AI explanation (consent applies). */
export async function cmdDebug({ attach, watch, route, seconds = DEFAULT_SECONDS, ask: wantAsk = false, indexPath = DEFAULT_INDEX, client, store, askFn, log = console.log, signal } = {}) {
  const ownStore = !store;
  store ||= openTraceStore({ path: defaultTracePath(indexPath) });
  try {
    client ||= getEngineClient();
    if (!client) throw new Error(`The engine is not available (${engineStatus().reason || 'not installed'}), so a process cannot be watched. Run: mikiwame doctor`);
    let llm = null;
    if (wantAsk && !askFn) { // check the provider and consent BEFORE watching: nothing should be collected for a question that cannot be asked
      llm = llmFromEnv();
      if (!llm || (!llm.apiKey && !llm.baseUrl)) throw new Error('--ask needs an AI provider: set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL. Without --ask the summary needs no AI.');
      if (llmProblem(llm)) throw new Error(llmProblem(llm));
      assertCliConsent(llm, { dir: dirname(resolve(indexPath)) });
    }
    log(`Watching 127.0.0.1:${attach} for ${seconds} s (nothing is paused; shapes only, no values).`);
    const r = await watchProcess({
      client, store, port: attach, points: parseWatchSpec(watch), route, ...(route ? planContext(indexPath) : {}), durationMs: Math.round(seconds * 1000), signal,
      onHit: (h) => log(`  ${h.fn || '(anonymous)'} ${h.file}:${h.line}  ${Object.entries(h.captures || {}).map(([k, v]) => `${k}: ${compact(v)}`).join('  ')}`),
    });
    if (r.pointsSource === 'plan') log(`Planned from the code (${r.plan.via}): ${r.plan.points.map((p) => `${p.name} ${p.file}:${p.line} [${(p.capture || []).join(', ') || 'no variables'}] ${p.reason}`).join('; ')}`);
    for (const n of r.planNotes || []) log(`Note: ${n}`);
    log(`${r.hits} hit(s)${r.dropped ? `, ${r.dropped} dropped (too fast)` : ''}${r.unresolved.length ? `, could not place: ${r.unresolved.map((u) => `${u.file}:${u.line}`).join(', ')}` : ''}.`);
    if (!r.hits) return { ...r, dataflow: null };
    const df = await dataflowFor(r.spans, { client });
    const first = df.dataflow?.first || df.dataflow?.divergences?.[0];
    log(first
      ? `First divergence: ${first.path} in ${first.key}: ${compact(first.before)} -> ${compact(first.after)}${first.reason ? ` (${first.reason})` : ''}.`
      : df.dataflow ? 'No divergence found in the watched data.' : 'The data-flow analysis is not available in this build; the hits above are still recorded.');
    log(`Recorded as trace ${r.traceId}.`);
    if (!wantAsk) return { ...r, dataflow: df.dataflow };
    const evidence = buildDebugEvidence({ spans: r.spans, dataflow: df.dataflow });
    const prompt = explainDebugPrompt({ evidence });
    const system = 'You explain what went wrong in a running program from runtime evidence. Use only the evidence given.';
    const messages = [{ role: 'user', content: prompt }];
    const call = askFn || ((a) => ask({ ...llm, ...redactPrompt(a), maxTokens: 1800 }));
    const first1 = await call({ system, messages, maxTokens: 1800 });
    const g = await runGate({ text: first1, askFn: call, system, messages, maxTokens: 1800, runtime: evidence, evidenceText: evidence.context });
    log(`\n${redact(g.text)}${renderNotes(g.gate)}`);
    return { ...r, dataflow: df.dataflow, answer: g.text };
  } finally { if (ownStore) store.close?.(); }
}
