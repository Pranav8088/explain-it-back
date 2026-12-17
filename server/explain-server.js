// The mikiwame server: holds the AI key, searches the code index, answers the widget.
// Use it standalone (`mikiwame serve`) or mount the handler in your own Node server:
//
//   import { createExplainHandler } from 'mikiwame/server';
//   const explain = createExplainHandler({ indexPath: '.explain/index.json', devToken: process.env.EXPLAIN_DEV_TOKEN });
//   http.createServer(async (req, res) => { if (await explain(req, res)) return; /* your app */ });
import { readFile } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { dirname, isAbsolute, join, posix, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, askTurn, classifyLLMError, supportsTools } from '../src/llm.js';
import { retrieveForDev, overviewContext } from '../src/retrieve.js';
import { LENSES, devSystemPrompt, overviewSystemPrompt } from '../src/prompts.js';
import { redact, redactPrompt, redactSecrets, registerSensitiveNames } from '../src/redact.js';
import { redactPromptViaEngine } from '../src/engine/redact.js';
import { ConsentRequired, createConsentStore, disclosure, providerIdentity, summarizePayload } from '../src/consent.js';
import { checkCitations } from '../src/citations.js';
import { KnowledgeEngine, contextProfile, hasKnowledge, openKnowledge } from '../src/knowledge/index.js';
import { engineStatus, getEngineClient } from '../src/engine/index.js';
import { dataflowFor, watchProcess } from '../src/investigate/debug-session.js';
import { defaultTracePath, openTraceStore } from '../src/trace/open.js';
import { agentFromEnv, createHarness } from '../src/harness/index.js';
import { isTraceId } from '../src/trace/ids.js';
import { rankSuspects } from '../src/investigate/suspects.js';
import { buildFlow } from '../src/investigate/flow.js';
import { buildCase, caseToMarkdown } from '../src/investigate/case.js';
import { controlForBatch } from '../src/investigate/runtime-ai.js';
import { analyzeSpans, diffSpans } from '../src/engine/runtime.js';
import { createFixStore, parseFixProposal } from '../src/investigate/fix.js';
import { detectTestCommand, verifyFix } from '../src/investigate/verify.js';
import { buildReport, dataInventory, deleteData } from '../src/investigate/data.js';
import { PROPOSE_SYSTEM, buildProposalMessages } from '../src/investigate/propose.js';
import { MAX_FILE_BYTES, SECRET_FILES, contentHash, skipPath } from '../src/indexer/build.js';
import { configProblemKind, llmFromEnv, llmProblem, providerReadiness, recoveryHintFor } from '../src/provider.js';

export { llmFromEnv, llmProblem };

const PKG = fileURLToPath(new URL('../', import.meta.url));
// Only these files are served to browsers: the widget and the browser-safe modules it imports.
const STATIC = {
  'widget/explain-widget.js': 'widget/explain-widget.js',
  'src/llm.js': 'src/llm.js',
  'src/nav.js': 'src/nav.js',
  'src/context.js': 'src/context.js',
  'src/quiz.js': 'src/quiz.js',
  'src/markdown.js': 'src/markdown.js',
  'src/redact.js': 'src/redact.js',
  'src/escape.js': 'src/escape.js',
  'src/sanitize-path.js': 'src/sanitize-path.js',
  'widget/runtime.js': 'widget/runtime.js',
  'widget/trace.js': 'widget/trace.js',
  'widget/workspace.js': 'widget/workspace.js',
  'widget/debugger.js': 'widget/debugger.js',
  'widget/investigation.js': 'widget/investigation.js',
  'widget/case.js': 'widget/case.js',
  'src/trace/recorder.js': 'src/trace/recorder.js',
  'src/trace/ids.js': 'src/trace/ids.js',
  'src/trace/ring.js': 'src/trace/ring.js',
  'src/trace/redact.js': 'src/trace/redact.js',
  'src/trace/net.js': 'src/trace/net.js',
  'widget/explain-widget.css': 'widget/explain-widget.css',
  'widget/app/app.js': 'widget/app/app.js',
  'widget/app/shell.js': 'widget/app/shell.js',
  'widget/app/ai-panel.js': 'widget/app/ai-panel.js',
  'widget/app/state.js': 'widget/app/state.js',
  'widget/app/app.css': 'widget/app/app.css',
  'widget/app/panels.js': 'widget/app/panels.js',
  'widget/app/panels.css': 'widget/app/panels.css',
  'widget/app/dom.js': 'widget/app/dom.js',
  'widget/app/flow-panel.js': 'widget/app/flow-panel.js',
  'widget/app/requests-panel.js': 'widget/app/requests-panel.js',
  'widget/app/source-panel.js': 'widget/app/source-panel.js',
  'widget/app/timeline-panel.js': 'widget/app/timeline-panel.js',
  'widget/app/evidence-panel.js': 'widget/app/evidence-panel.js',
  'widget/app/highlight.js': 'widget/app/highlight.js',
};
// The full-page dashboard (GET /explain/app): a static shell with no data in it; its script fetches every number.
const appShell = (base) => '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light"><title>mikiwame</title><link rel="stylesheet" href="' + base + '/widget/app/app.css"><link rel="stylesheet" href="' + base + '/widget/app/panels.css"></head><body><div id="app"></div><script type="module" src="' + base + '/widget/app/app.js"></script></body></html>\n';
const APP_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const STATIC_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const MAX_BODY = 200_000;
// A recorder batch (up to 500 spans) is bigger than a question.
const MAX_INGEST_BODY = 2_000_000;
const INGEST_PER_MINUTE = 1200;
// Oversized bodies are read and discarded up to this size so the client gets a clean 413; beyond it, cut off.
const MAX_DRAIN = 8_000_000;
const MAX_TRACKED_CLIENTS = 10_000;
const ROUTE_METHODS = { config: ['GET', 'HEAD'], app: ['GET', 'HEAD'], 'app/': ['GET', 'HEAD'], ask: ['POST'], overview: ['POST'], feedback: ['POST'], knowledge: ['POST'], observe: ['POST'], screen: ['POST'], 'trace/ingest': ['POST'], 'trace/list': ['GET'], 'trace/get': ['GET'], 'trace/coverage': ['GET'], 'trace/clear': ['POST'], source: ['GET'], consent: ['GET'], 'consent/preview': ['POST'], 'consent/grant': ['POST'], 'consent/revoke': ['POST'], 'investigate/flow': ['GET'], 'investigate/case': ['GET'], 'investigate/analyze': ['GET'], 'investigate/autopilot': ['GET'], 'investigate/autopilot/replay': ['POST'], 'investigate/watch': ['POST'], 'investigate/dataflow': ['GET'], 'investigate/suspects': ['GET'], 'investigate/report': ['GET'], 'fix/list': ['GET'], 'fix/propose': ['POST'], 'fix/apply': ['POST'], 'fix/rollback': ['POST'], 'fix/verify': ['POST'], 'tests/detect': ['GET'], data: ['GET'], 'data/delete': ['POST'] };
// Developer-only routes that read or write the knowledge graph and need no AI provider.
const KNOWLEDGE_ROUTES = new Set(['feedback', 'knowledge', 'observe', 'screen']);
// Lenses answered by the knowledge engine when there is one. Quiz and bug hunting keep their own context.
const ENGINE_LENSES = new Set(['explain', 'what', 'how', 'why', 'design', 'improve', 'flow']);
const REPORTS = new Set(['status', 'missing', 'uncertain', 'unindexed', 'unexplained', 'stale']);

/** Thrown by the model caller in preview mode: the request that WOULD have been sent, captured instead of sent. */
class PreviewCaptured extends Error { constructor(payload, redactions) { super('preview'); this.payload = payload; this.redactions = redactions; } }

const httpError = (status, message) => Object.assign(new Error(message), { status });
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// ---------- "open" access: only for requests that are provably local ----------
// DNS rebinding lets a web page reach 127.0.0.1 under its own host name, so the socket address alone proves
// nothing. Every part of the request must say "this machine", and nothing is resolved through DNS.
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'];
const isLoopbackName = (h) => h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h);
const isLoopbackAddress = (a) => typeof a === 'string' && (a === '::1' || /^(::ffff:)?127(\.\d{1,3}){3}$/i.test(a));
/** The host of a Host header ("name:port", "[v6]:port"), lower-cased, or null when malformed. */
function hostOf(header) {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]/\s]+)(?::\d{1,5})?$/i.exec(String(header ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}
export function isLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  if (PROXY_HEADERS.some((h) => h in req.headers)) return false; // a proxy on this machine forwards remote users
  if (!isLoopbackName(hostOf(req.headers.host))) return false;
  if (req.headers.origin !== undefined) {
    let u;
    try { u = new URL(req.headers.origin); } catch { return false; } // includes the opaque origin "null"
    if (!/^https?:$/.test(u.protocol) || !isLoopbackName(u.hostname.toLowerCase())) return false;
  }
  return true;
}

/**
 * Sliding one-minute window per client. A client that is still active is never forgotten, so flooding the table
 * with new clients cannot reset anyone's count. If the table is full of active clients, new ones are refused
 * (fail closed) until entries expire.
 */
function createLimiter(maxClients, limit) {
  const keep = Math.max(1, limit) + 1; // enough to tell "over the limit"; bounds memory to maxClients * keep
  const hits = new Map(); // key -> timestamps; Map order = least recently active first
  const recent = (key, now) => (hits.get(key) || []).filter((t) => now - t < 60_000);
  const roomFor = (key, now) => {
    if (hits.has(key) || hits.size < maxClients) return true;
    for (const [k, list] of hits) { // oldest activity first: drop the expired ones
      if (now - list.at(-1) < 60_000) break;
      hits.delete(k);
    }
    return hits.size < maxClients;
  };
  return {
    /** Requests in the last minute (Infinity when an unknown client cannot be tracked). */
    count(key) {
      const now = Date.now();
      return roomFor(key, now) ? recent(key, now).length : Infinity;
    },
    /** Records a request and returns the count including it. */
    hit(key) {
      const now = Date.now();
      if (!roomFor(key, now)) return Infinity;
      const list = recent(key, now);
      list.push(now);
      while (list.length > keep) list.shift();
      hits.delete(key);
      hits.set(key, list);
      return list.length;
    },
  };
}

const sameSecret = (a, b) => {
  const h = (s) => createHash('sha256').update(String(s)).digest();
  return timingSafeEqual(h(a), h(b));
};

const STREAM = Symbol('explain.stream');
function send(res, status, data, headers = {}) {
  // An answer that is already streaming (newline-delimited JSON): the outcome is its last line.
  if (res[STREAM]?.started) {
    if (!res.destroyed && !res.writableEnded) res.end(`${JSON.stringify(status >= 400 ? { t: 'error', status, ...data } : { t: 'done', data })}\n`);
    return;
  }
  if (res.headersSent || res.destroyed || res.writableEnded) return; // the client went away: nothing to answer
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBody = MAX_BODY) {
  // JSON only: browsers cannot send it cross-site without a CORS preflight, so other sites cannot drive the API.
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw httpError(415, 'Send the request as JSON (content-type: application/json).');
  let size = 0;
  const chunks = [];
  try {
    for await (const c of req) {
      size += c.length;
      // Too large: stop keeping it but keep reading (and discarding) up to a hard cap, so the client receives
      // the 413. Throwing here would destroy the stream mid-upload, and the client would see a connection reset.
      if (size > MAX_DRAIN) throw httpError(413, 'Request too large.');
      if (size <= maxBody) chunks.push(c);
    }
  } catch (e) {
    throw e.status ? e : httpError(400, 'The request body was not received completely.');
  }
  if (size > maxBody) throw httpError(413, 'Request too large.');
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw httpError(400, 'Body must be JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Body must be a JSON object.');
  return body;
}

/**
 * A window of lines from an INDEXED file, for the source inspector. Never a path the index does not list, never a secret
 * file, never outside the repository (symlinks included); text is redacted; `stale` says the file changed since indexing.
 */
function readSource(root, index, q) {
  if (!root) throw httpError(503, 'This server does not know the repository root, so it cannot show source.');
  const file = posix.normalize(String(q.get('file') || '').replace(/\\/g, '/'));
  if (!file || file === '.' || file.length > 300 || file.includes('\0') || file.startsWith('/') || file.startsWith('..') || /^[A-Za-z]:/.test(file) || isAbsolute(file)) throw httpError(400, 'file must be a relative path inside the repository.');
  if (skipPath(file) || SECRET_FILES.test(file)) throw httpError(403, 'That file is never shown.');
  const known = index?.hashes ? Object.hasOwn(index.hashes, file) : (index?.files || []).some((f) => f.path === file);
  if (!known) throw httpError(404, 'That file is not in the code index. Run: mikiwame index');
  let abs;
  try {
    abs = realpathSync(join(root, file));
    const real = realpathSync(root);
    if (abs !== real && !abs.startsWith(real + sep)) throw httpError(403, 'That path leaves the repository.');
  } catch (e) {
    if (e.status) throw e;
    throw httpError(404, 'The file no longer exists. The index is stale: run mikiwame index.');
  }
  if (statSync(abs).size > MAX_FILE_BYTES) throw httpError(413, 'That file is too large to show.');
  const text = readFileSync(abs, 'utf8');
  const all = text.replace(/\r\n/g, '\n').split('\n');
  const line = Math.min(Math.max(1, Math.floor(Number(q.get('line')) || 1)), all.length);
  const ctx = Math.min(Math.max(0, Math.floor(Number(q.get('context') ?? 10))), 40);
  const startLine = Math.max(1, line - ctx);
  const endLine = Math.min(all.length, line + ctx);
  const indexed = index?.hashes?.[file];
  // The innermost indexed function that contains the line: the STATIC side of "where did this span run".
  const inside = (index?.symbols || []).filter((s) => s.file === file && s.line <= line && (s.end ?? s.line) >= line).sort((a, b) => (b.line - a.line) || ((a.end ?? a.line) - (b.end ?? b.line)))[0];
  return {
    file, line, startLine, endLine, total: all.length,
    symbol: inside ? { name: inside.name, kind: inside.kind, line: inside.line, end: inside.end ?? inside.line } : null,
    lines: all.slice(startLine - 1, endLine).map((t, i) => ({ n: startLine + i, text: redact(t) })),
    stale: indexed ? contentHash(text) !== indexed : null,
  };
}

function cleanMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw httpError(400, 'messages must be a non-empty array.');
  const out = messages.slice(-24).map((m) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content ?? '').slice(0, 8000) }));
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out.at(-1).role !== 'user') throw httpError(400, 'The last message must be from the user.');
  return out;
}

function str(v, n) { return typeof v === 'string' ? v.slice(0, n) : undefined; }
function strList(a, maxItems, maxLen) {
  return Array.isArray(a) ? a.slice(0, maxItems).map((x) => String(x).slice(0, maxLen)).filter(Boolean) : undefined;
}
function cleanElement(e) {
  if (!e || typeof e !== 'object') return undefined;
  const form = e.form && typeof e.form === 'object'
    ? { id: str(e.form.id, 100), ariaLabel: str(e.form.ariaLabel, 200), name: str(e.form.name, 100) }
    : undefined;
  return {
    near: strList(e.near, 6, 80),
    tag: str(e.tag, 20),
    text: str(e.text, 200),
    id: str(e.id, 100),
    testId: str(e.testId, 100),
    ariaLabel: str(e.ariaLabel, 200),
    name: str(e.name, 100),
    placeholder: str(e.placeholder, 100),
    href: str(e.href, 300),
    role: str(e.role, 30),
    type: str(e.type, 20),
    classes: strList(e.classes, 8, 40),
    path: strList(e.path, 6, 60),
    events: strList(e.events, 4, 80),
    ...(form ? { form } : {}),
    ...(e.detached ? { detached: true } : {}),
  };
}
function cleanPage(p) {
  if (!p || typeof p !== 'object') return undefined;
  const list = (a, n) => (Array.isArray(a) ? a.slice(0, n).map((x) => String(x).slice(0, 120)) : []);
  return { url: str(p.url, 500), title: str(p.title, 200), headings: list(p.headings, 25), controls: list(p.controls, 40), text: str(p.text, 6000), selected: p.selected && { tag: str(p.selected.tag, 20), text: str(p.selected.text, 1500) } };
}

/**
 * @param {object} o
 * @param {object} [o.index]        a loaded index, or
 * @param {string} [o.indexPath]    path to .explain/index.json (reloaded automatically when it changes)
 * @param {'token'|'open'|'off'} [o.dev]  access: needs a token (default if devToken is set), open to anyone (local use only), or off
 * @param {string} [o.devToken]     secret developers enter in the widget to get access
 * @param {string} [o.basePath]     URL prefix, default /explain
 * @param {string} [o.cors]         allowed browser origin when the widget runs on another domain
 * @param {object} [o.llm]          {provider, apiKey, model, baseUrl}; defaults to llmFromEnv()
 * @param {(o:{system:string,messages:object[]})=>Promise<string>} [o.askFn]  replace the LLM call (tests, custom gateways)
 * @param {number} [o.perMinute]    requests per minute per client (default 30; 0 = no limit)
 * @param {number} [o.authFailuresPerMinute]  wrong developer tokens allowed per client per minute (default 10)
 * @param {boolean} [o.trustProxy]  behind ONE reverse proxy: identify clients by the last X-Forwarded-For entry
 *                                  (the address the proxy saw) instead of the socket address
 * @param {(msg:string, err:Error)=>void} [o.onError]  logs unexpected server errors (default console.error)
 * @param {object|false} [o.knowledge]  a KnowledgeEngine (src/knowledge), or false to never use one. By default the
 *                                  knowledge.db next to indexPath is used when it exists (Node >= 22.5).
 * @param {string} [o.root]         repository root for the knowledge engine (default: the folder above .explain)
 * @returns {(req, res) => Promise<boolean>} resolves true if it handled the request; never rejects
 */
export function createExplainHandler(o = {}) {
  const base = (o.basePath || '/explain').replace(/\/+$/, '');
  const dev = o.dev || (o.devToken ? 'token' : 'off');
  const llm = 'llm' in o ? o.llm : llmFromEnv(); // pass llm: null to run with no AI
  // A half-configured provider (e.g. EXPLAIN_PROVIDER=anthropic with only an OpenAI key) is "no AI", with the reason.
  const aiProblem = !o.askFn && llm ? llmProblem(llm) : null;
  const askFn = o.askFn || (llm && !aiProblem && (({ system, messages, maxTokens, signal, onDelta }) => ask({ ...llm, system, messages, maxTokens, signal, onDelta })));
  let lastLiveCheck = o.liveCheck || null;
  const perMinute = o.perMinute ?? 30;
  const authLimit = o.authFailuresPerMinute ?? 10;
  const maxClients = o.maxTrackedClients ?? MAX_TRACKED_CLIENTS;
  const requests = createLimiter(maxClients, perMinute);
  const authFailures = createLimiter(maxClients, authLimit);
  const logError = o.onError || ((msg, err) => console.error(msg, err));

  let index = o.index || null;
  let mtime = 0;
  const getIndex = () => {
    if (o.indexPath) {
      try {
        const m = statSync(o.indexPath).mtimeMs;
        if (m !== mtime) { index = JSON.parse(readFileSync(o.indexPath, 'utf8')); mtime = m; }
      } catch (e) {
        // A half-written or broken index keeps the last good one; with none loaded yet, say what is wrong.
        if (!index) throw httpError(503, e.code === 'ENOENT' ? `No code index at ${o.indexPath}. Run: mikiwame index` : `The code index at ${o.indexPath} could not be read (${e.message}). Run: mikiwame index`);
      }
    }
    return index;
  };

  // The knowledge engine (persistent graph + question memory), opened once, lazily. Absent = the JSON index path.
  let engine = o.knowledge || null;
  let engineTried = !!engine || o.knowledge === false;
  const getEngine = () => {
    if (engineTried) return engine;
    engineTried = true;
    try {
      const dir = o.indexPath ? dirname(o.indexPath) : null;
      if (dir && KnowledgeEngine.available() && hasKnowledge(dir)) engine = openKnowledge({ dir, root: o.root || dirname(dir) });
    } catch (e) {
      try { logError('mikiwame: the knowledge graph could not be opened; using the JSON index', e); } catch { /* ignore */ }
    }
    return engine;
  };
  const profile = o.profile || contextProfile(llm || {});
  // Recorded execution (spans from the instrumented app and from the browser). Bounded, validated on ingest.
  // With an index on disk, traces are durable (.explain/traces.db). traceDb: false keeps them in memory only.
  const traces = o.traceStore || openTraceStore({
    path: o.traceDb === false ? null : o.traceDb || defaultTracePath(o.indexPath),
    hashes: () => { try { return getIndex()?.hashes; } catch { return undefined; } },
    warn: (m, e) => logError(m, e),
  });
  const ingestLimiter = createLimiter(maxClients, INGEST_PER_MINUTE);
  // EXPLAIN_AGENT=tools|verdict|full switches on the bounded read-only tool loop and the structured verdict (default: off).
  const harness = createHarness({ traces, index: () => { try { return getIndex(); } catch { return null; } }, root: () => repoRoot, agent: o.agent === undefined ? agentFromEnv() : o.agent });
  // Consent: nothing goes to an external AI provider until the developer has said yes to THAT provider.
  // A host that supplies its own askFn (a gateway, a test double) and no provider is in charge of its own destination, unless it asks for enforcement.
  const consent = o.consent === false ? null : (o.consent && typeof o.consent === 'object' ? o.consent : createConsentStore({ dir: o.indexPath ? dirname(resolvePath(o.indexPath)) : null }));
  const identity = providerIdentity(llm);
  const enforceConsent = !!consent && (o.consentRequired === true || (o.consentRequired !== false && (typeof o.consent === 'object' || !(o.askFn && !llm))));
  if (Array.isArray(o.sensitiveFields)) registerSensitiveNames(o.sensitiveFields);
  const repoRoot = o.root || (o.indexPath ? dirname(dirname(resolvePath(o.indexPath))) : null);

  const corsHeaders = o.cors ? { 'access-control-allow-origin': o.cors, 'access-control-allow-headers': 'content-type, x-explain-dev-token', 'access-control-allow-methods': 'GET, POST, OPTIONS', vary: 'origin' } : {};
  const clientKey = (req) => {
    if (o.trustProxy) {
      const last = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).at(-1);
      if (last) return last;
    }
    return req.socket?.remoteAddress || 'unknown';
  };
  /** Is this request allowed in? Wrong tokens are counted, so tokens cannot be guessed. */
  const checkDev = (req, key) => {
    if (dev === 'open') return isLocalRequest(req);
    const token = req.headers['x-explain-dev-token'];
    if (dev !== 'token' || !o.devToken || typeof token !== 'string' || !token) return false;
    if (authFailures.count(key) >= authLimit) throw httpError(429, 'Too many wrong developer tokens. Wait a minute and try again.');
    if (sameSecret(token, o.devToken)) return true;
    authFailures.hit(key);
    return false;
  };
  const devRefusal = () => (dev === 'off'
    ? 'Developer access is turned off on this server (start it with --dev open on localhost, or set a developer token).'
    : dev === 'open'
      ? 'This server only answers requests from this computer, addressed to localhost (no proxies, no other sites).'
      : 'This server needs a valid developer token (enter it in the widget Settings).');
  // Every model call goes through here, so a custom askFn (gateway, test double) also only ever sees redacted text.
  // One caller per request: if the browser goes away, its model call is cancelled instead of running (and billing)
  // to the end for nobody.
  const modelCaller = (res, ctx = {}) => {
    const ctrl = new AbortController();
    res.once('close', () => { if (!res.writableEnded) ctrl.abort(); });
    const model = async (args, turn = false) => {
      if (ctx.preview) {
        // Preview: capture what would be sent, after redaction, and send nothing.
        const { request, count } = await redactPromptViaEngine(args);
        throw new PreviewCaptured(request, count);
      }
      // Checked before EVERY model call (a repair call is a second call): revocation takes effect immediately.
      if (enforceConsent) consent.authorize(identity, { ticket: ctx.ticket });
      try {
        ctx.onReset?.(); // a second call (a repair) starts the answer over
        const result = turn
          ? await askTurn({ ...llm, ...args, signal: ctrl.signal }) // a tool-calling step; askTurn redacts the whole conversation itself
          : await askFn({ ...(await redactPromptViaEngine(args)).request, signal: ctrl.signal, ...(ctx.onDelta ? { onDelta: ctx.onDelta } : {}) });
        lastLiveCheck = { ok: true, status: 'ready' };
        return result;
      } catch (e) {
        if (ctrl.signal.aborted || e?.code === 'cancelled') throw Object.assign(httpError(499, 'The request was cancelled.'), { kind: 'cancelled', cause: e });
        const kind = classifyLLMError(e);
        const safeMsg = redact(String(e?.message || e));
        if (kind !== 'cancelled' && !(turn && kind === 'unsupported_format')) {
          lastLiveCheck = {
            ok: false,
            status: kind === 'network' || kind === 'timeout' || kind === 'server_error' || kind === 'rate_limit' ? 'unavailable' : 'error',
            kind,
            message: safeMsg,
          };
        }
        if (e?.code === 'timeout' || kind === 'timeout') throw Object.assign(httpError(504, `The AI request timed out: ${safeMsg}`), { kind: 'timeout', cause: e });
        if (kind === 'rate_limit') throw Object.assign(httpError(429, `The AI provider is rate limiting: ${safeMsg}`), { kind: 'rate_limit', cause: e });
        throw Object.assign(httpError(502, `The AI request failed: ${safeMsg}`), { kind, cause: e });
      }
    };
    // The tool-calling step: the same consent check, redaction and error mapping, only for providers whose wire format has tools.
    if (llm && !o.askFn && !aiProblem && supportsTools(llm)) model.turn = (args) => model(args, true);
    return model;
  };

  const handle = async function handle(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {
      // Not parseable. Answer only if it is clearly under our prefix; anything else is the host app's to handle.
      const raw = String(req.url || '');
      if (raw !== base && !raw.startsWith(base + '/') && !raw.startsWith(base + '?')) return false;
      send(res, 400, { error: 'Malformed request URL.' }, corsHeaders);
      return true;
    }
    if (pathname !== base && !pathname.startsWith(base + '/')) return false;
    const route = pathname.slice(base.length + 1);
    const ctx = { ticket: undefined, preview: false };
    try {
      const key = clientKey(req);
      const callModel = modelCaller(res, ctx);
      const allowed = own(STATIC, route) ? ['GET', 'HEAD'] : own(ROUTE_METHODS, route) ? ROUTE_METHODS[route] : null;
      if (!allowed) { send(res, 404, { error: 'Not found.' }, corsHeaders); return true; }
      if (req.method === 'OPTIONS') { res.writeHead(204, { ...corsHeaders, allow: [...allowed, 'OPTIONS'].join(', ') }).end(); return true; }
      if (!allowed.includes(req.method)) { send(res, 405, { error: `Use ${allowed.join(' or ')} for this address.` }, { ...corsHeaders, allow: [...allowed, 'OPTIONS'].join(', ') }); return true; }

      if (route === 'app' || route === 'app/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': APP_CSP, 'referrer-policy': 'no-referrer', ...corsHeaders });
        res.end(req.method === 'HEAD' ? undefined : appShell(base));
        return true;
      }
      if (own(STATIC, route)) {
        const body = await readFile(join(PKG, STATIC[route]));
        res.writeHead(200, { 'content-type': STATIC_TYPES[STATIC[route].slice(STATIC[route].lastIndexOf('.'))] || 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...corsHeaders });
        res.end(req.method === 'HEAD' ? undefined : body);
        return true;
      }
      if (route === 'config') {
        const devUnlocked = checkDev(req, key);
        let ix = null;
        try { ix = getIndex(); } catch { /* no index yet: readiness reports it */ }
        const eng = getEngine();
        const aiReadiness = providerReadiness(llm, { problem: aiProblem, liveCheck: lastLiveCheck, customAsk: Boolean(o.askFn && !llm) });
        if (!devUnlocked) delete aiReadiness.baseUrl;
        send(res, 200, {
          name: ix?.name ?? null,
          ai: !!askFn,
          access: dev,
          unlocked: devUnlocked,
          knowledge: !!eng,
          lenses: Object.fromEntries(Object.entries(LENSES).map(([k, v]) => [k, v.label])),
          readiness: {
            server: 'ready',
            ai: aiReadiness,
            index: { ready: !!ix, ...(devUnlocked && ix?.stats ? { files: ix.stats.files, symbols: ix.stats.symbols } : {}) },
            knowledge: { ready: !!eng, available: KnowledgeEngine.available() },
            consent: devUnlocked ? { enforced: enforceConsent, provider: { id: identity.id, name: identity.name, host: identity.host, local: identity.local }, status: consent ? consent.status(identity) : { required: false, granted: true, scope: 'host' } } : undefined,
            // Where the Rust engine stands, for the status panel. The reason can name a local path: unlocked callers only.
            engine: devUnlocked ? engineStatus() : undefined,
          },
        }, corsHeaders);
        return true;
      }
      if (route === 'source') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        send(res, 200, readSource(repoRoot, getIndex(), new URL(req.url, 'http://x').searchParams), corsHeaders);
        return true;
      }
      if (route === 'consent' || route === 'consent/grant' || route === 'consent/revoke') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        const view = () => ({ provider: { id: identity.id, name: identity.name, host: identity.host, local: identity.local, model: identity.model }, status: consent ? consent.status(identity) : { required: false, granted: true, scope: 'host' }, enforced: enforceConsent, disclosure: disclosure(identity), grants: consent ? consent.list() : [] });
        if (route === 'consent') { send(res, 200, view(), corsHeaders); return true; }
        const b = await readBody(req);
        if (!consent) throw httpError(400, 'Consent is managed by the host application on this server.');
        if (b.provider !== identity.id) throw httpError(409, `Consent must name the provider it is for (${identity.id}); the server's provider may have changed. Reload and try again.`);
        if (route === 'consent/grant') {
          if (b.confirm !== true) throw httpError(400, 'Consent must be confirmed explicitly (confirm: true).');
          send(res, 200, { ...consent.grant(identity, b.scope), ...view() }, corsHeaders);
        } else send(res, 200, { ...consent.revoke(b.all === true ? null : identity), ...view() }, corsHeaders);
        return true;
      }
      if (route.startsWith('trace/')) {
        // Recorded executions can contain names of your code and request paths: same access as the code itself.
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        const q = new URL(req.url, 'http://x').searchParams;
        if (route === 'trace/ingest') {
          if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many trace batches in a minute.' }, corsHeaders); return true; }
          const body = await readBody(req, MAX_INGEST_BODY);
          const stored = traces.addBatch(body.events);
          // The traced process may be asked to look closer at suspect functions: observation only (see runtime-ai.js).
          let control = null; try { control = controlForBatch(traces, body.events); } catch { /* a hint is optional */ }
          send(res, 200, control ? { ...stored, control } : stored, corsHeaders);
        } else if (route === 'trace/list') send(res, 200, { traces: traces.list({ limit: Number(q.get('limit')) || 50 }), stats: traces.stats() }, corsHeaders);
        else if (route === 'trace/get') {
          const t = traces.get(String(q.get('id') || ''));
          if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
          send(res, 200, { trace: t }, corsHeaders);
        } else if (route === 'trace/coverage') send(res, 200, { files: traces.coverage() }, corsHeaders);
        else send(res, 200, traces.clear(), corsHeaders);
        return true;
      }

      // What happened when the developer clicked: stages, requests and their redacted details, from a recording and the code index.
      if (route === 'investigate/flow') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const id = String(new URL(req.url, 'http://x').searchParams.get('id') || '');
        if (!isTraceId(id)) throw httpError(400, 'A valid trace id is required.');
        const t = traces.get(id);
        if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
        let ix = null; try { ix = getIndex(); } catch { /* no index: observed evidence only */ }
        send(res, 200, { flow: buildFlow({ trace: t, index: ix }) }, corsHeaders);
        return true;
      }

      // The case file: one verdict with its evidence, from deterministic analysis only (no AI).
      if (route === 'investigate/case') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const q = new URL(req.url, 'http://x').searchParams;
        const get = (id) => {
          if (!isTraceId(id)) throw httpError(400, 'A valid trace id is required.');
          const t = traces.get(id);
          if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
          return t;
        };
        const t = get(String(q.get('id') || ''));
        const base = q.get('base') ? get(String(q.get('base'))) : undefined;
        let ix = null; try { ix = getIndex(); } catch { /* no index: observed evidence only */ }
        const c = buildCase({ trace: t, base, index: ix });
        send(res, 200, { case: c, markdown: caseToMarkdown(c) }, corsHeaders);
        return true;
      }

      // The autopilot (`mikiwame start`): which failure it noticed, what it is watching, and the verdict. Local, no AI.
      if (route === 'investigate/autopilot' || route === 'investigate/autopilot/replay') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const ap = o.autopilot;
        if (route === 'investigate/autopilot') { send(res, 200, ap ? ap.state() : { state: 'idle', enabled: false }, corsHeaders); return true; }
        if (!ap) throw httpError(404, 'The autopilot is not running (start mikiwame with: mikiwame start -- <your command>).');
        const r = await ap.replay();
        if (!r.ok) throw httpError(409, r.reason);
        send(res, 200, r, corsHeaders);
        return true;
      }

      // Hot methods, critical path, anomalies, and optionally the change against another recording.
      if (route === 'investigate/analyze') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const q = new URL(req.url, 'http://x').searchParams;
        const get = (id) => {
          if (!isTraceId(id)) throw httpError(400, 'A valid trace id is required.');
          const t = traces.get(id);
          if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
          return t;
        };
        const t = get(String(q.get('id') || ''));
        const a = await analyzeSpans(t.spansFlat);
        const out = { analysis: a.analysis, via: a.via };
        if (q.get('base')) out.diff = (await diffSpans(get(String(q.get('base'))).spansFlat, t.spansFlat)).diff;
        send(res, 200, out, corsHeaders);
        return true;
      }

      // Watch a running Node process (--inspect, this computer only) with non-pausing tracepoints. Local work: no AI, no consent needed.
      if (route === 'investigate/watch' || route === 'investigate/dataflow') {
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const needTrace = (id) => {
          if (!isTraceId(id)) throw httpError(400, 'A valid trace id is required.');
          const t = traces.get(id);
          if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
          return t;
        };
        if (route === 'investigate/dataflow') {
          const q = new URL(req.url, 'http://x').searchParams;
          const t = needTrace(String(q.get('id') || ''));
          const base = q.get('base') ? needTrace(String(q.get('base'))).spansFlat : undefined;
          send(res, 200, await dataflowFor(t.spansFlat, { base, client: o.engineClient || getEngineClient() }), corsHeaders);
          return true;
        }
        const b = await readBody(req);
        const ctrl = new AbortController();
        res.once('close', () => { if (!res.writableEnded) ctrl.abort(); });
        let r;
        try {
          r = await watchProcess({ client: o.engineClient || getEngineClient(), store: traces, port: b.port, host: b.host, points: b.points, durationMs: b.durationMs, values: false, signal: ctrl.signal });
        } catch (e) { throw httpError(e.status || 400, e.message); }
        const df = r.traceId ? await dataflowFor(r.spans) : { dataflow: null, via: 'unavailable' };
        send(res, 200, { traceId: r.traceId, hits: r.hits, dropped: r.dropped, unresolved: r.unresolved, dataflow: df.dataflow, first: df.dataflow?.first || null, via: df.via }, corsHeaders);
        return true;
      }

      if (route.startsWith('investigate/') || route.startsWith('fix/') || route.startsWith('tests/') || route === 'data' || route === 'data/delete') {
        // Reads recordings and source, and (fix/apply, fix/verify) writes project files and runs project tests: developer access only.
        if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
        if (!repoRoot) throw httpError(503, 'This server does not know the repository root, so it cannot investigate or change files.');
        if (ingestLimiter.hit(key) > INGEST_PER_MINUTE) { send(res, 429, { error: 'Too many requests in a minute.' }, corsHeaders); return true; }
        const q = new URL(req.url, 'http://x').searchParams;
        const fixes = createFixStore(repoRoot);
        const needTrace = (id) => {
          if (!isTraceId(id)) throw httpError(400, 'A valid trace id is required.');
          const t = traces.get(id);
          if (!t) throw httpError(404, 'No such trace (it may have been evicted; the store is bounded).');
          return t;
        };
        if (route === 'investigate/suspects') { send(res, 200, rankSuspects(needTrace(String(q.get('id') || ''))), corsHeaders); return true; }
        if (route === 'investigate/report') {
          const t = needTrace(String(q.get('id') || ''));
          const fx = q.get('fix') ? fixes.get(String(q.get('fix'))) : undefined;
          send(res, 200, { markdown: buildReport({ trace: t, analysis: rankSuspects(t), fix: fx }) }, corsHeaders);
          return true;
        }
        if (route === 'fix/list') { send(res, 200, { fixes: fixes.list() }, corsHeaders); return true; }
        if (route === 'tests/detect') { send(res, 200, { command: detectTestCommand(repoRoot) }, corsHeaders); return true; }
        if (route === 'data') { send(res, 200, dataInventory(repoRoot), corsHeaders); return true; }
        const b = await readBody(req);
        if (route === 'data/delete') { send(res, 200, deleteData(repoRoot, String(b.what || ''), { confirm: b.confirm }), corsHeaders); return true; }
        if (route === 'fix/apply') { send(res, 200, { fix: fixes.apply(String(b.id || ''), { confirm: b.confirm }) }, corsHeaders); return true; }
        if (route === 'fix/rollback') { send(res, 200, { fix: fixes.rollback(String(b.id || ''), { force: b.force === true }) }, corsHeaders); return true; }
        if (route === 'fix/verify') {
          const ctrl = new AbortController();
          res.once('close', () => { if (!res.writableEnded) ctrl.abort(); });
          const r = await verifyFix({ root: repoRoot, store: fixes, id: String(b.id || ''), confirm: b.confirm, signal: ctrl.signal, timeoutMs: Math.min(Math.max(Number(b.timeoutMs) || 120_000, 1000), 600_000), keepOnRegression: false });
          const { before, after, ...rest } = r;
          send(res, 200, { ...rest, before: { ok: before.ok, exitCode: before.exitCode, counts: before.counts, durationMs: before.durationMs, output: before.output }, after: after && { ok: after.ok, exitCode: after.exitCode, counts: after.counts, durationMs: after.durationMs, output: after.output } }, corsHeaders);
          return true;
        }
        // fix/propose: the only step here that sends anything to a model, so it needs a model and consent like a question.
        if (!askFn) throw httpError(503, 'Proposing a fix needs an AI provider. Without one you can still read the ranked suspects and edit the code yourself; a fix you write can be previewed, applied and verified here.');
        ctx.ticket = typeof b.consentTicket === 'string' ? b.consentTicket.slice(0, 64) : undefined;
        ctx.preview = b.preview === true;
        let analysis = null;
        const windows = [];
        const want = [];
        if (b.traceId !== undefined) {
          const t = needTrace(b.traceId);
          analysis = rankSuspects(t);
          for (const s of analysis.suspects.filter((x) => x.file).slice(0, 3)) want.push({ file: s.file, line: s.line || 1 });
        }
        for (const f of (Array.isArray(b.files) ? b.files : []).slice(0, 3)) if (f && typeof f.file === 'string') want.push({ file: f.file, line: Number(f.line) || 1 });
        if (!want.length) throw httpError(400, 'Name a recorded trace (traceId) or the files to look at (files: [{file, line}]).');
        const ixNow = getIndex();
        const done = new Set();
        for (const w of want) {
          if (done.has(w.file)) continue; done.add(w.file);
          const sp = new URLSearchParams({ file: w.file, line: String(w.line), context: '30' });
          const src = readSource(repoRoot, ixNow, sp);
          windows.push({ file: src.file, startLine: src.startLine, text: src.lines.map((l) => l.text).join('\n') });
        }
        const out = await callModel({ system: PROPOSE_SYSTEM, messages: buildProposalMessages({ problem: str(b.problem, 2000), analysis, windows }), maxTokens: 2500 });
        let parsed;
        try { parsed = parseFixProposal(out); } catch (e) { throw httpError(422, e.message); }
        if (!parsed.edits.length) { send(res, 200, { fix: null, rationale: redact(String(parsed.rationale)).slice(0, 2000), note: 'The model did not propose a change. Nothing was changed.' }, corsHeaders); return true; }
        try { send(res, 200, { fix: fixes.propose({ ...parsed, source: 'ai', traceId: isTraceId(b.traceId) ? b.traceId : undefined }) }, corsHeaders); } catch (e) { throw httpError(e.status || 422, `The proposed fix was rejected: ${e.message}`); }
        return true;
      }
      if (perMinute && requests.hit(key) > perMinute) { send(res, 429, { error: 'Too many questions in a minute. Wait a moment and try again.' }, corsHeaders); return true; }
      // Gap reports and verification are deterministic: they work without any AI provider.
      if (!askFn && !KNOWLEDGE_ROUTES.has(route)) {
        const kind = configProblemKind(llm, aiProblem);
        send(res, 503, {
          error: aiProblem ? `mikiwame's AI provider is misconfigured on the server: ${aiProblem}` : 'mikiwame has no AI provider configured on the server (set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL).',
          kind,
          hint: recoveryHintFor(kind),
        }, corsHeaders);
        return true;
      }

      const body = await readBody(req);
      // Every route past this point reads the repository, so every one needs developer access.
      if (!checkDev(req, key)) { send(res, 403, { error: devRefusal() }, corsHeaders); return true; }
      ctx.ticket = typeof body.consentTicket === 'string' ? body.consentTicket.slice(0, 64) : undefined;
      ctx.preview = route === 'consent/preview';
      const ix = getIndex();
      const page = cleanPage(body.page);

      // Confirm/reject an answer (promotion to verified knowledge), and deterministic gap reports.
      if (KNOWLEDGE_ROUTES.has(route)) {
        const kg = getEngine();
        if (!kg) throw httpError(404, 'This server has no knowledge graph. Run: mikiwame index');
        // Runtime Screen Intelligence. Everything from the browser is re-validated; recordings corroborate, never confirm.
        if (route === 'observe') {
          const element = cleanElement(body.element);
          if (!element) throw httpError(400, 'Send {element, requests: [{method, path, host?, status, ms}]}.');
          const r = kg.observe({ element, page: cleanPage(body.page), requests: Array.isArray(body.requests) ? body.requests.slice(0, 20) : [] });
          send(res, 200, { text: r.text, observed: r.observed }, corsHeaders);
          return true;
        }
        if (route === 'screen') {
          const elements = (Array.isArray(body.elements) ? body.elements.slice(0, 200) : []).map((e) => {
            const c = cleanElement(e);
            if (!c) return null;
            return { ...c, role: str(e.role, 30), type: str(e.type, 20), form: e.form && typeof e.form === 'object' ? { id: str(e.form.id, 100), ariaLabel: str(e.form.ariaLabel, 200), name: str(e.form.name, 100) } : undefined };
          }).filter(Boolean);
          const r = kg.screenMap({ elements, page: cleanPage(body.page) });
          send(res, 200, { text: r.text, counts: r.counts, rows: r.rows }, corsHeaders);
          return true;
        }
        if (route === 'feedback') {
          const verdict = body.verdict === 'confirm' || body.verdict === 'reject' ? body.verdict : null;
          if (!verdict || !Number.isInteger(Number(body.answerId))) throw httpError(400, 'Send {answerId, verdict: "confirm" | "reject"}.');
          send(res, 200, kg.feedback(Number(body.answerId), verdict, { by: dev === 'open' ? 'local developer' : 'developer token' }), corsHeaders);
        } else {
          const kind = REPORTS.has(body.report) ? body.report : 'status';
          send(res, 200, { text: kg.report(kind, { answerId: Number.isInteger(Number(body.answerId)) ? Number(body.answerId) : undefined }), report: kind }, corsHeaders);
        }
        return true;
      }

      // Streaming (opt-in): the answer arrives as it is written, one JSON event per line. The first bytes go out now, so
      // the browser sees progress during retrieval and a slow model; errors and the final answer end the same stream.
      if (body.stream === true && !ctx.preview) {
        const st = res[STREAM] = { started: false };
        const line = (o2) => { if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(o2)}\n`); };
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', ...corsHeaders });
        st.started = true;
        res.flushHeaders?.();
        line({ t: 'status', m: 'Reading the code' });
        const beat = setInterval(() => line({ t: 'ping' }), 8000);
        res.once('close', () => clearInterval(beat));
        res.once('finish', () => clearInterval(beat));
        ctx.onDelta = (d) => line({ t: 'delta', d });
        ctx.onReset = () => { line({ t: 'reset' }); line({ t: 'status', m: 'Writing the answer' }); };
      }

      if (route === 'overview' || (ctx.preview && body.target === 'overview')) {
        if (!ix) throw httpError(503, 'No code index. Run: mikiwame index');
        const { context, sources } = overviewContext(ix);
        const text = await callModel({ system: overviewSystemPrompt({ context }), messages: [{ role: 'user', content: 'Give me the architecture overview.' }], maxTokens: 2000 });
        send(res, 200, { text, sources }, corsHeaders);
        return true;
      }

      const messages = cleanMessages(body.messages);
      const element = cleanElement(body.element);
      const lens = typeof body.lens === 'string' && own(LENSES, body.lens) ? body.lens : 'explain';
      // Retrieval follows what the conversation is about, not just the last reply (e.g. a quiz answer).
      const question = str(body.focus, 1000) || messages.filter((m) => m.role === 'user').at(-1).content;

      const kg = ENGINE_LENSES.has(lens) ? getEngine() : null;
      // The recorded execution the developer has open in the workspace, if any (validated: it is only ever used as a key).
      const pinned = isTraceId(body.traceId) ? body.traceId : undefined;
      if (kg) {
        const r = await kg.answer({
          question, messages, element, pageUrl: page?.url, lens, askFn: callModel, profile, model: llm?.model, harness, traceId: pinned,
          lastAnswerId: Number.isInteger(Number(body.lastAnswerId)) ? Number(body.lastAnswerId) : undefined,
          systemFor: (context) => devSystemPrompt({ context, page, lens }),
        });
        // One status vocabulary everywhere: valid | outside_evidence | invalid.
        const citations = (r.evidence.citations?.list || []).map((c) => ({ ref: c.text, status: c.status, reason: c.reason }));
        send(res, 200, { text: r.text, sources: r.sources, lens, answerId: r.answerId, evidence: r.evidence, citations }, corsHeaders);
        return true;
      }

      if (!ix) throw httpError(503, 'No code index. Run: mikiwame index');
      const r = retrieveForDev(ix, { question, element, pageUrl: page?.url, signals: lens === 'bugs' });
      const { sources, shown } = r;
      // The same harness as the knowledge-engine path: runtime evidence, controlled language, and the final gate.
      const prepared = lens === 'quiz' ? null : harness.prepare({ question, items: [], element, lens, traceId: pinned });
      const system = devSystemPrompt({ context: prepared?.context ? `${r.context}\n${prepared.context}` : r.context, page, lens }) + (prepared ? `\n\n${prepared.rules}` : '');
      let text; let gate = null; let verdict = null;
      if (prepared) {
        const f = await harness.respond({ prepared, askFn: callModel, system, messages, maxTokens: 1800, citations: (t) => checkCitations(ix, shown, t).list, evidenceText: `${r.context}\n${question}` });
        text = f.text;
        gate = f.gate;
        verdict = f.verdict;
      } else text = await callModel({ system, messages, maxTokens: 1800 });
      // Developer answers cite code: every path:line is checked against the index, never taken on trust.
      const checked = checkCitations(ix, shown, text);
      const citations = checked.list.map((c) => ({ ref: c.text, file: c.file, line: c.line, status: c.status, reason: c.reason }));
      send(res, 200, { text, sources, lens, citations, evidence: { citations: checked, gate, ...(verdict ? { verdict } : {}), recording: prepared ? (prepared.runtime.used ? { used: true, trace: prepared.runtime.trace } : { used: false, reason: prepared.runtime.reason }) : undefined } }, corsHeaders);
      return true;
    } catch (e) {
      if (e instanceof PreviewCaptured) {
        send(res, 200, { preview: { provider: { name: identity.name, host: identity.host, local: identity.local, model: identity.model }, disclosure: disclosure(identity), ...summarizePayload(e.payload, e.redactions), payload: { system: String(e.payload.system || '').slice(0, 200_000), messages: (e.payload.messages || []).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 50_000) })) } } }, corsHeaders);
        return true;
      }
      if (e instanceof ConsentRequired) {
        send(res, 428, { error: redact(e.message), kind: 'consent_required', provider: { name: e.identity.name, host: e.identity.host }, hint: 'Review what will be sent (consent/preview), then approve it (consent/grant).' }, corsHeaders);
        return true;
      }
      // Expected failures carry a status and a message meant for the user. Anything else is a bug in this server:
      // log it, and do not blame the AI provider or leak internals.
      if (!e.status) {
        try { logError('mikiwame: unexpected error while handling a request', e); } catch { /* a broken logger must not take the request down */ }
      }
      send(res, e.status || 500, {
        error: e.status ? redact(String(e.message || '')) : 'Internal error in the mikiwame server. The details are in its log.',
        ...(e.status && e.kind ? { kind: e.kind } : {}),
      }, corsHeaders);
      return true;
    } finally {
      consent?.spend(ctx.ticket); // a one-time ticket covers one request
    }
  };
  /** Releases the trace database. Safe to call more than once. */
  handle.close = () => traces.close?.();
  return handle;
}
