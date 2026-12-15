// Consent to send repository content to an EXTERNAL AI provider.
//
// What counts as sending: source code, docs, git history, recorded traces, stack traces, error messages, variable
// shapes, the conversation, page text: anything in a model request. A model request is only ever made after the
// developer has said yes, to THIS provider, with a scope they chose. Opening a project, installing the package or
// having a key configured is never consent.
//
// Scopes:  once     this one question only (a one-time ticket, spent by the request that carries it)
//          session  until the server stops (kept in memory)
//          project  until revoked (kept in .explain/consent.json, per provider and host)
// A provider on this machine (localhost / private network) is not external: no consent is needed and the data does not leave.
// Revocation is immediate: the next model call, including a second call inside a running request, is refused.
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isLocalBaseUrl } from './provider.js';

export const SCOPES = ['once', 'session', 'project'];
const TICKET_TTL_MS = 5 * 60_000;

/** Who would receive the data. Two configurations with the same provider and host share one consent. */
export function providerIdentity(llm) {
  if (!llm) return { id: 'custom|custom', provider: 'custom', name: 'a custom model gateway', host: 'unknown', local: false, model: null };
  let host = null;
  try { host = llm.baseUrl ? new URL(llm.baseUrl).host : null; } catch { host = null; }
  const defaults = { anthropic: 'api.anthropic.com', openai: 'api.openai.com', gemini: 'generativelanguage.googleapis.com' };
  host = host || defaults[llm.provider] || 'the provider\'s servers';
  const local = !!llm.baseUrl && isLocalBaseUrl(llm.baseUrl);
  return { id: `${llm.provider}|${host}`, provider: llm.provider, name: llm.providerName || llm.provider, host, local, model: llm.model || null };
}

export class ConsentRequired extends Error {
  constructor(identity) {
    super(`Sending to ${identity.name} (${identity.host}) needs your consent first. Nothing has been sent.`);
    this.name = 'ConsentRequired';
    this.status = 428;
    this.kind = 'consent_required';
    this.identity = identity;
  }
}

/**
 * Project-scope consent is the developer's decision, so it is kept in the developer's own home folder, keyed by the project's
 * path, and never in the project. A repository that ships its own `.explain/consent.json` therefore grants nothing.
 * (EXPLAIN_HOME moves the folder; the tests use it.)
 */
export function consentFileFor(projectDir, env = process.env) {
  const home = env.EXPLAIN_HOME || join(homedir(), '.explain-it-back');
  return join(home, 'consent', `${createHash('sha256').update(resolve(projectDir).toLowerCase()).digest('hex').slice(0, 32)}.json`);
}

/** @param {{dir?: string|null, clock?: () => number}} [o]  dir: the project's .explain folder (project scope persists only with one) */
export function createConsentStore({ dir = null, clock = Date.now } = {}) {
  const file = dir ? consentFileFor(dir) : null;
  const session = new Map(); // id -> {grantedAt}
  const tickets = new Map(); // ticket -> {id, expires}
  let revokedAt = 0;

  const readProject = () => {
    if (!file || !existsSync(file)) return [];
    try { const j = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(j.grants) ? j.grants.filter((g) => g && typeof g.id === 'string') : []; } catch { return []; }
  };
  const writeProject = (grants) => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, grants }, null, 2)}\n`);
    try { chmodSync(tmp, 0o600); } catch { /* not supported everywhere */ }
    renameSync(tmp, file);
  };

  const find = (id) => {
    const p = readProject().find((g) => g.id === id);
    if (p) return { scope: 'project', grantedAt: p.grantedAt };
    const s = session.get(id);
    return s ? { scope: 'session', grantedAt: s.grantedAt } : null;
  };

  return {
    /** What the UI needs: is consent required, and is it given. */
    status(identity) {
      if (identity.local) return { required: false, granted: true, scope: 'local', reason: 'This provider runs on your machine: nothing leaves it.' };
      const g = find(identity.id);
      return { required: true, granted: !!g, scope: g?.scope || null, grantedAt: g?.grantedAt || null };
    },

    /** Records consent. `once` returns a ticket that the next request must carry. */
    grant(identity, scope) {
      if (!SCOPES.includes(scope)) throw Object.assign(new Error(`scope must be one of: ${SCOPES.join(', ')}`), { status: 400 });
      if (identity.local) return { scope: 'local' };
      const grantedAt = clock();
      if (scope === 'once') {
        const ticket = randomBytes(16).toString('hex');
        tickets.set(ticket, { id: identity.id, expires: grantedAt + TICKET_TTL_MS, granted: grantedAt });
        return { scope, ticket, expiresInMs: TICKET_TTL_MS };
      }
      if (scope === 'session') session.set(identity.id, { grantedAt });
      else writeProject([...readProject().filter((g) => g.id !== identity.id), { id: identity.id, provider: identity.provider, host: identity.host, grantedAt }]);
      return { scope, grantedAt };
    },

    /** Withdraws consent for one provider (or everything). Tickets for it die too. Returns how many grants were removed. */
    revoke(identity = null) {
      let n = 0;
      const match = (id) => !identity || id === identity.id;
      for (const id of [...session.keys()]) if (match(id)) { session.delete(id); n++; }
      for (const [t, v] of [...tickets]) if (match(v.id)) { tickets.delete(t); n++; }
      const keep = readProject();
      const left = keep.filter((g) => !match(g.id));
      if (left.length !== keep.length) { n += keep.length - left.length; writeProject(left); }
      revokedAt = clock();
      return { revoked: n, revokedAt };
    },

    /**
     * Called before EVERY model request. Throws ConsentRequired unless consent covers it.
     * @param {object} identity
     * @param {{ticket?: string}} [o]  a `once` ticket carried by the request; it stays valid for the whole request (a repair call is part of it) but not for another
     */
    authorize(identity, { ticket } = {}) {
      if (identity.local) return { via: 'local' };
      const g = find(identity.id);
      if (g) return { via: g.scope };
      const t = ticket && tickets.get(ticket);
      if (t && t.id === identity.id && t.expires > clock()) return { via: 'once' };
      throw new ConsentRequired(identity);
    },

    /** A `once` ticket is spent when its request finishes (success or failure), so it cannot be reused for another question. */
    spend(ticket) { if (ticket) tickets.delete(ticket); },

    list() {
      return [...readProject().map((g) => ({ ...g, scope: 'project' })), ...[...session].map(([id, v]) => ({ id, scope: 'session', grantedAt: v.grantedAt }))];
    },
  };
}

/** The plain-language disclosure shown with every consent request (server UI, widget and CLI use the same words). */
export function disclosure(identity) {
  const where = identity.local ? 'a model on this machine, so nothing leaves it' : `${identity.name} at ${identity.host}`;
  return [
    `Your question and the evidence the assistant selected for it will be sent to ${where}.`,
    'That can include: source code and comments, documentation sections, git history lines, recorded execution steps (function names, file and line, timings), error messages and stack locations, and the conversation so far.',
    'It never includes: your API keys or the developer token, request or response bodies, or cookie and authorization headers. Secret-looking text (keys, tokens, passwords, connection strings) is replaced with [REDACTED] before sending; this is pattern-based and can miss an unusual format.',
    identity.local ? '' : 'The provider\'s own terms decide how it stores and uses what it receives. This tool does not control that.',
  ].filter(Boolean).join(' ');
}

/** What a model request contains, in numbers and file names, for the "what will be sent" panel. `payload` is already redacted. */
export function summarizePayload(payload, redactions = 0) {
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const text = `${payload.system || ''}\n${msgs.map((m) => m.content || '').join('\n')}`;
  const files = new Set();
  for (const m of text.matchAll(/\bfile="([^"\n]{1,200})"/g)) files.add(m[1]);
  for (const m of text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,6}):\d+/g)) files.add(m[1]);
  const count = (re) => (text.match(re) || []).length;
  return {
    characters: text.length,
    approxTokens: Math.ceil(text.length / 4),
    sourceBlocks: count(/<code\b/g),
    docSections: count(/<doc\b|<help_doc\b/g),
    recordedSteps: count(/^\[R\d+\]/gm),
    failedSteps: count(/\bFAILED\b/g),
    conversationMessages: msgs.length,
    files: [...files].slice(0, 40),
    secretsReplaced: redactions,
  };
}
