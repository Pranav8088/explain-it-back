// Fix proposals: preview, apply, roll back. A fix is a list of exact text replacements; nothing is written until the
// developer confirms, every write is checked against the file as it was previewed, and every applied fix can be undone.
//
//   edit = { file, find, replace }   `find` must occur EXACTLY once in the file (ambiguous or missing: refused).
// Safety rules, all enforced here and not in the callers:
//   - paths are relative, inside the project (symlinks resolved), never .git / node_modules / .explain, never secret files;
//   - a region that contains a secret is never copied into a proposal or a diff: edit it by hand;
//   - the file must be unchanged between preview and apply (hash check), so a fix never overwrites newer work;
//   - all files or none: if one write fails, the ones already written are restored;
//   - before any write the original is saved under .explain/backups/<fix-id>/, and rollback refuses to overwrite a file
//     that was edited after the fix (unless force: true).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, sep } from 'node:path';
import { SECRET_FILES, skipPath } from '../indexer/build.js';
import { containsSecret, redact } from '../redact.js';

export const MAX_EDITS = 20;
export const MAX_EDIT_CHARS = 20_000;
const MAX_FILE = 1_000_000;
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const fail = (code, message) => Object.assign(new Error(message), { code, status: code === 'conflict' ? 409 : code === 'forbidden' ? 403 : code === 'not_found' ? 404 : 400 });

/** @returns {string} the validated relative posix path */
export function safeRelPath(file) {
  const f = posix.normalize(String(file ?? '').replace(/\\/g, '/'));
  if (!f || f === '.' || f.length > 300 || f.includes('\0') || f.startsWith('/') || f.startsWith('..') || /^[A-Za-z]:/.test(f) || isAbsolute(f)) throw fail('bad_path', 'A fix may only change files by a relative path inside the project.');
  if (f.split('/').some((s) => s === '.git' || s === '.explain' || s === 'node_modules') || skipPath(f) || SECRET_FILES.test(f)) throw fail('forbidden', `${f} is never changed by a fix.`);
  return f;
}

function resolveInside(root, rel) {
  const real = realpathSync(root);
  let abs;
  try { abs = realpathSync(join(root, rel)); } catch { throw fail('not_found', `${rel} does not exist.`); }
  if (abs !== real && !abs.startsWith(real + sep)) throw fail('forbidden', `${rel} leaves the project.`);
  if (!statSync(abs).isFile()) throw fail('bad_path', `${rel} is not a file.`);
  if (statSync(abs).size > MAX_FILE) throw fail('too_large', `${rel} is too large for a fix.`);
  return abs;
}

const withEol = (text, crlf) => (crlf ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n'));

/** Line-level diff of one replacement: trims the common head and tail, so it is exact and small. */
function hunk(oldText, newText, startLine) {
  const a = oldText.split('\n'); const b = newText.split('\n');
  let h = 0; while (h < a.length && h < b.length && a[h] === b[h]) h++;
  let t = 0; while (t < a.length - h && t < b.length - h && a[a.length - 1 - t] === b[b.length - 1 - t]) t++;
  return { line: startLine + h, removed: a.slice(h, a.length - t).map((x) => x.replace(/\r$/, '')), added: b.slice(h, b.length - t).map((x) => x.replace(/\r$/, '')) };
}

/** Checks every edit against the real files and returns what applying would do. Writes nothing. */
export function previewEdits(root, edits) {
  if (!Array.isArray(edits) || !edits.length) throw fail('bad_edit', 'A fix needs at least one edit.');
  if (edits.length > MAX_EDITS) throw fail('bad_edit', `A fix may have at most ${MAX_EDITS} edits.`);
  const files = new Map(); // rel -> {abs, original, crlf, text, hunks}
  for (const [i, e] of edits.entries()) {
    if (!e || typeof e.find !== 'string' || typeof e.replace !== 'string' || !e.find) throw fail('bad_edit', `Edit ${i + 1}: "find" must be the exact existing text and "replace" the new text.`);
    if (e.find.length > MAX_EDIT_CHARS || e.replace.length > MAX_EDIT_CHARS) throw fail('bad_edit', `Edit ${i + 1} is too large.`);
    if (e.find === e.replace) throw fail('bad_edit', `Edit ${i + 1} changes nothing.`);
    if (containsSecret(e.find) || containsSecret(e.replace)) throw fail('secret', `Edit ${i + 1} touches text that looks like a secret. Change it by hand.`);
    const rel = safeRelPath(e.file);
    let f = files.get(rel);
    if (!f) {
      const abs = resolveInside(root, rel);
      const original = readFileSync(abs, 'utf8');
      f = { abs, original, crlf: original.includes('\r\n'), text: original, hunks: [] };
      files.set(rel, f);
    }
    const find = withEol(e.find, f.crlf); const replace = withEol(e.replace, f.crlf);
    const at = f.text.indexOf(find);
    if (at < 0) throw fail('conflict', `Edit ${i + 1}: the text to replace was not found in ${rel}. The file may have changed.`);
    if (f.text.indexOf(find, at + 1) >= 0) throw fail('conflict', `Edit ${i + 1}: the text to replace occurs more than once in ${rel}. Include more surrounding lines.`);
    const startLine = f.text.slice(0, at).split('\n').length;
    f.hunks.push(hunk(find, replace, startLine));
    f.text = f.text.slice(0, at) + replace + f.text.slice(at + find.length);
  }
  return [...files].map(([file, f]) => ({ file, abs: f.abs, before: sha(f.original), after: sha(f.text), original: f.original, text: f.text, hunks: f.hunks }));
}

export function renderDiff(preview) {
  return preview.map((p) => [`--- ${p.file}`, ...p.hunks.flatMap((h) => [`@@ line ${h.line} @@`, ...h.removed.map((l) => `- ${redact(l)}`), ...h.added.map((l) => `+ ${redact(l)}`)])].join('\n')).join('\n\n');
}

/** A window of an existing project file for a model prompt (same path rules as a fix). Redacted by the caller's prompt filter too. */
export function readWindow(root, file, line, context = 30) {
  const rel = safeRelPath(file);
  const all = readFileSync(resolveInside(root, rel), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const at = Math.min(Math.max(1, Math.floor(line) || 1), all.length);
  const start = Math.max(1, at - context);
  return { file: rel, startLine: start, text: redact(all.slice(start - 1, Math.min(all.length, at + context)).join('\n')) };
}

const dirs = (root) => ({ fixes: join(root, '.explain', 'fixes'), backups: join(root, '.explain', 'backups') });
const idOk = (id) => typeof id === 'string' && /^fix-[0-9a-f]{12}$/.test(id);

function writeJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  try { chmodSync(tmp, 0o600); } catch { /* not supported everywhere */ }
  renameSync(tmp, file);
}
function atomicWrite(abs, text) {
  const tmp = `${abs}.explain-${process.pid}-${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, abs);
}

export function createFixStore(root) {
  const d = dirs(root);
  const recordPath = (id) => join(d.fixes, `${id}.json`);
  const load = (id) => {
    if (!idOk(id)) throw fail('bad_id', 'Unknown fix id.');
    if (!existsSync(recordPath(id))) throw fail('not_found', 'No such fix.');
    return JSON.parse(readFileSync(recordPath(id), 'utf8'));
  };
  const toPublic = (r) => ({ id: r.id, status: r.status, createdAt: r.createdAt, source: r.source, rationale: r.rationale, traceId: r.traceId, files: r.files, diff: r.diff, appliedAt: r.appliedAt, rolledBackAt: r.rolledBackAt, verification: r.verification });

  return {
    /** Saves a proposal (after validating it against the files) and returns it. Changes no project file. */
    propose({ edits, rationale = '', source = 'manual', traceId }) {
      const preview = previewEdits(root, edits);
      const id = `fix-${randomBytes(6).toString('hex')}`;
      const record = {
        id, status: 'proposed', createdAt: new Date().toISOString(), source: source === 'ai' ? 'ai' : 'manual', traceId: traceId || undefined,
        rationale: redact(String(rationale)).slice(0, 2000),
        edits: edits.map((e) => ({ file: safeRelPath(e.file), find: e.find, replace: e.replace })),
        files: preview.map((p) => ({ file: p.file, before: p.before, after: p.after })),
        diff: renderDiff(preview),
      };
      writeJson(recordPath(id), record);
      return toPublic(record);
    },
    get: (id) => toPublic(load(id)),
    list() {
      if (!existsSync(d.fixes)) return [];
      return readdirSync(d.fixes).filter((n) => /^fix-[0-9a-f]{12}\.json$/.test(n)).map((n) => { try { return toPublic(JSON.parse(readFileSync(join(d.fixes, n), 'utf8'))); } catch { return null; } }).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    /** Writes the fix. Needs confirm: true; refuses if any file differs from what was previewed. */
    apply(id, { confirm } = {}) {
      if (confirm !== true) throw fail('confirm', 'Applying a fix needs explicit confirmation (confirm: true). Nothing was changed.');
      const r = load(id);
      if (r.status === 'applied') throw fail('conflict', 'This fix is already applied.');
      const preview = previewEdits(root, r.edits);
      for (const p of preview) {
        const want = r.files.find((f) => f.file === p.file);
        if (!want || want.before !== p.before) throw fail('conflict', `${p.file} changed after the fix was proposed. Nothing was changed; propose the fix again.`);
      }
      const bdir = join(d.backups, id);
      const written = [];
      try {
        for (const p of preview) {
          const b = join(bdir, ...p.file.split('/'));
          mkdirSync(dirname(b), { recursive: true });
          writeFileSync(b, p.original, { mode: 0o600 });
        }
        for (const p of preview) { atomicWrite(p.abs, p.text); written.push(p); }
      } catch (e) {
        for (const p of written) { try { atomicWrite(p.abs, p.original); } catch { /* best effort: the backup remains */ } }
        throw fail('write_failed', `The fix could not be written (${redact(String(e.message))}). Files already written were restored.`);
      }
      r.status = 'applied'; r.appliedAt = new Date().toISOString();
      writeJson(recordPath(id), r);
      return toPublic(r);
    },
    /** Puts the original files back. Refuses a file edited after the fix unless force is true. */
    rollback(id, { force = false } = {}) {
      const r = load(id);
      if (r.status !== 'applied') throw fail('conflict', 'This fix is not applied, so there is nothing to roll back.');
      const jobs = r.files.map((f) => {
        const abs = resolveInside(root, safeRelPath(f.file));
        const current = readFileSync(abs, 'utf8');
        if (!force && sha(current) !== f.after) throw fail('conflict', `${f.file} was edited after the fix was applied. Nothing was rolled back. Review it, or roll back with force.`);
        const b = join(d.backups, id, ...f.file.split('/'));
        if (!existsSync(b)) throw fail('not_found', `The backup of ${f.file} is missing.`);
        return { abs, text: readFileSync(b, 'utf8') };
      });
      for (const j of jobs) atomicWrite(j.abs, j.text);
      r.status = 'rolled_back'; r.rolledBackAt = new Date().toISOString();
      writeJson(recordPath(id), r);
      return toPublic(r);
    },
    /** Stores the before/after test result on the record. */
    attachVerification(id, verification) {
      const r = load(id); r.verification = verification; writeJson(recordPath(id), r); return toPublic(r);
    },
    remove(id) { load(id); rmSync(recordPath(id), { force: true }); rmSync(join(d.backups, id), { recursive: true, force: true }); },
  };
}

/** Reads the JSON a model produced for a fix: {"rationale": "...", "edits": [{file, find, replace}]}. Never trusts its shape. */
export function parseFixProposal(text) {
  const s = String(text ?? '');
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/) || s.match(/(\{[\s\S]*\})/);
  if (!m) throw fail('bad_proposal', 'The model did not return a fix in the expected format. Nothing was changed.');
  let j;
  try { j = JSON.parse(m[1]); } catch { throw fail('bad_proposal', 'The model returned a fix that is not valid JSON. Nothing was changed.'); }
  if (!j || !Array.isArray(j.edits) || !j.edits.length) throw fail('bad_proposal', 'The model did not propose any edit. Nothing was changed.');
  return { rationale: typeof j.rationale === 'string' ? j.rationale : '', edits: j.edits.map((e) => ({ file: e?.file, find: e?.find, replace: e?.replace })) };
}
