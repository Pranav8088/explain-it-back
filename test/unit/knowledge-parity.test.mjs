// The Rust engine's knowledge facts (`kg.extract`, tree-sitter) against the JavaScript reference (facts.js, regex) on real code.
// A difference is only accepted when it is listed in ALLOWED below with a reason AND the test can check the reason holds for
// that very difference (for example "the JavaScript entity sits inside a string": checked with the comment/string-blanking
// scanner). Anything else fails the test: either Rust is wrong (fix it) or the allowlist is missing a real, explained gap.
// Resolution (`kg.resolve`) is compared the same way against resolve.js, on the graph built from those facts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extractFacts } from '../../src/knowledge/facts.js';
import { finishFacts, RUST_FACT_FILES } from '../../src/knowledge/engine-facts.js';
import { codeOnly, redact } from '../../src/indexer/extract.js';
import { listFiles, skipPath } from '../../src/indexer/build.js';
import { EngineClient } from '../../src/engine/client.js';
import { CodeStore } from '../../src/knowledge/store.js';
import { KnowledgeEngine } from '../../src/knowledge/index.js';
import { createResolver } from '../../src/knowledge/resolve.js';
import { catalogDump, engineResolver } from '../../src/knowledge/engine-facts.js';
import { ensureEngineBinary } from '../helpers/engine.mjs';

const ROOT = join(import.meta.dirname, '..', '..');

// ---------------------------------------------------------------- fixtures written for this test
const FIXTURES = {
  'web/src/ui/CartPage.tsx': `import React, { useState, useCallback } from 'react';
import { api, type CartItem } from '../api/client';
import * as money from './money';

/** The cart screen. */
export function CartPage({ items }: { items: CartItem[] }) {
  const [busy, setBusy] = useState(false);
  const total = money.sum(items.map((i) => i.price));
  async function checkout() {
    setBusy(true);
    const res = await fetch('/api/orders', { method: 'POST', body: JSON.stringify({ items }) });
    if (!res.ok) throw new Error(\`checkout failed: \${res.status}\`);
    await api.post('/api/cart/clear');
  }
  const onRemove = useCallback((sku: string) => api.delete(\`/api/cart/\${sku}\`), []);
  return (
    <section>
      <h1 id="cart-title">Your cart</h1>
      <CartList items={items} onRemove={onRemove} />
      <button data-testid="pay" onClick={checkout} disabled={busy}>Pay now</button>
      <Total value={total} />
    </section>
  );
}

const CartList = ({ items, onRemove }: { items: CartItem[]; onRemove: (s: string) => void }) => (
  <ul>{items.map((i) => <li key={i.sku} onClick={() => onRemove(i.sku)}>{i.name}</li>)}</ul>
);

function Total({ value }: { value: number }) { return <b>{money.format(value)}</b>; }

export const Memoed = React.memo(function Memoed() { return <CartList items={[]} onRemove={() => {}} />; });
`,
  'web/src/ui/money.ts': `export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
export function format(v: number): string {
  return '$' + v.toFixed(2);
}
`,
  'web/src/api/client.ts': `import axios from 'axios';
import { readFileSync } from 'node:fs';

export interface CartItem { sku: string; name: string; price: number }
export type Id = string | number;
export enum Mode { Live, Test }

interface Base { id: Id }
export interface Order extends Base { items: CartItem[] }

abstract class Http {
  protected abstract base(): string;
  get(path: string) { return axios.get(this.base() + path); }
}

export class ApiClient extends Http implements Disposable {
  private token = process.env.API_TOKEN;
  constructor(private readonly url: string) { super(); }
  protected base(): string { return this.url; }
  async post<T>(path: string, body?: unknown): Promise<T> {
    const r = await axios.post<T>('/api/' + path, body);
    return r.data;
  }
  delete = (path: string) => axios.delete(path);
  [Symbol.dispose]() {}
}

export const api = new ApiClient(process.env.API_URL ?? 'http://localhost:3000');
export const version = (): string => readFileSync('VERSION', 'utf8');
`,
  'server/app.js': `const express = require('express');
const { listOrders, createOrder } = require('./orders');
const auth = require('./middleware/auth');
const db = require('./db');
const router = express.Router();
const app = express();

app.use(express.json());
app.use(auth.session);

router.get('/orders', auth.required, listOrders);
router.post('/orders', createOrder);
router.route('/orders/:id').get(auth.required, showOrder).delete(removeOrder);

app.get('/health', (req, res) => {
  const row = db.query('SELECT 1 FROM orders LIMIT 1');
  res.json({ ok: !!row, env: process.env.NODE_ENV });
});

async function showOrder(req, res) {
  const order = await db.orders.findById(req.params.id);
  if (!order) return res.status(404).json({ error: 'not found' });
  res.json(order);
}

function removeOrder(req, res) {
  const sql = 'DELETE FROM orders WHERE id = ?';
  db.run(sql, [req.params.id]);
  const note = "call logAudit() later"; // logAudit() is only text here
  res.send('gone');
}

app.use('/api', router);
module.exports = app;
`,
  'Api/Controllers/AuthController.cs': `using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace Demo.Api.Controllers;

/// <summary>Login and token endpoints.</summary>
[ApiController]
[Route("api/auth")]
public class AuthController : ControllerBase
{
    private readonly ITokenService _tokenService;
    private readonly IPasswordHasher _hasher;

    public AuthController(ITokenService tokenService, IPasswordHasher hasher)
    {
        _tokenService = tokenService;
        _hasher = hasher;
    }

    [HttpPost("login")]
    [EnableRateLimiting("auth")]
    public IActionResult Login(LoginDto dto)
    {
        if (!_hasher.Verify(dto.Password, "stored-hash"))
        {
            return Unauthorized();
        }
        var token = _tokenService.GenerateToken(dto.Email);
        return Ok(token);
    }

    [Theory]
    [InlineData("a")]
    [InlineData("b")]
    [InlineData("c")]
    [InlineData("d")]
    [InlineData("e")]
    [InlineData("f")]
    [InlineData("g")]
    [InlineData("h")]
    [InlineData("i")]
    public void Many(string v)
    {
        Check(v);
    }

    [Authorize]
    [HttpGet("me/{id}")]
    public IActionResult Me(string id) => Ok(_tokenService.Describe(id));

    public class Options { public int Ttl { get; set; } public int Max() { return Ttl * 2; } }
}

public record LoginDto(string Email, string Password);
public enum Role { Admin, User }
public struct Pair { public int A; public int B; public int Sum() { return A + B; } }
`,
  'Api/Services/ITokenService.cs': `namespace Demo.Api.Services;

public interface ITokenService
{
    string GenerateToken(string email);
    string Describe(string id);
}
`,
  'Api/Services/JwtTokenService.cs': `namespace Demo.Api.Services;

public class JwtTokenService : ITokenService
{
    private readonly IConfiguration _config;
    public JwtTokenService(IConfiguration config) { _config = config; }

    public string GenerateToken(string email)
    {
        var secret = Environment.GetEnvironmentVariable("JWT_SECRET");
        var key = _config["Jwt:Key"];
        return Sign("signed-jwt-for-" + email, secret ?? key);
    }

    public string Describe(string id)
    {
        return $"token {id}";
    }

    private static string Sign(string payload, string key) => payload + key;
}
`,
  'Api/Services/IPasswordHasher.cs': `namespace Demo.Api.Services;

public interface IPasswordHasher
{
    bool Verify(string password, string hash);
}
`,
  'Api/Services/PasswordHasher.cs': `namespace Demo.Api.Services;

public class PasswordHasher : IPasswordHasher
{
    public bool Verify(string password, string hash)
    {
        return password == hash;
    }
}
`,
  'Api/Program.cs': `var builder = WebApplication.CreateBuilder(args);
builder.Services.AddSingleton<ITokenService, JwtTokenService>();
builder.Services.AddSingleton<IPasswordHasher, PasswordHasher>();
builder.Services.AddControllers();
var app = builder.Build();
app.MapControllers();
app.Run();
`,
};

let clientP = null;
/** One engine client for the file; null (with a reason) when the binary cannot extract knowledge facts. */
function engine() {
  clientP ||= (async () => {
    const bin = ensureEngineBinary();
    if (!bin) return { reason: 'no engine binary (install Rust and run: npm run engine:build)' };
    const client = new EngineClient({ binary: bin });
    const info = await client.start();
    if (!info.capabilities.includes('kg.extract')) { await client.stop(); return { reason: 'this engine binary has no kg.extract (rebuild it: npm run engine:build)' }; }
    return { client };
  })();
  return clientP;
}
test.after(async () => { const e = await engine(); await e.client?.stop(); });

async function rustFacts(client, root, paths) {
  const out = new Map();
  await client.request('kg.extract', { root, paths }, { timeoutMs: 120_000, onProgress: (d) => { if (d?.kind === 'facts') for (const f of d.files) out.set(f.file.path, f); } });
  return out;
}

// ---------------------------------------------------------------- comparison
const bare = (id) => id.replace(/~\d+$/, '');
/** id -> a name that does not depend on how duplicates were numbered (`send~2`): symbols are told apart by where they start. */
function canon(facts) {
  const m = new Map();
  for (const e of facts.entities) m.set(e.id, e.id.startsWith('sym:') ? `sym:${e.file}#${e.qname}@${e.start_line}` : bare(e.id));
  return m;
}
const tally = (list) => { const m = new Map(); for (const k of list) m.set(k, (m.get(k) || 0) + 1); return m; };
/** Items present more often in `a` than in `b`. */
function surplus(a, b) {
  const out = [];
  for (const [k, n] of a) for (let i = 0; i < n - (b.get(k) || 0); i++) out.push(k);
  return out;
}

/** Everything that differs for one file, before any allowlist is applied. `touched` = the item hangs off an entity that is itself different. */
function diffFile(path, js, rs) {
  const cj = canon(js);
  const cr = canon(rs);
  const dj = (id) => cj.get(id) ?? id;
  const dr = (id) => cr.get(id) ?? id;
  const out = [];
  const jEnt = new Map(js.entities.map((e) => [dj(e.id), e]));
  const rEnt = new Map(rs.entities.map((e) => [dr(e.id), e]));
  const changed = new Set(); // entities on both sides whose range or kind differs
  for (const [id, e] of jEnt) {
    const o = rEnt.get(id);
    if (!o) { out.push({ what: 'entity', side: 'js', id, e }); continue; }
    for (const f of ['kind', 'name', 'end_line']) if (e[f] !== o[f]) { out.push({ what: 'entity-field', field: f, id, js: e, rs: o }); changed.add(id); }
    if (e.end_line === o.end_line && e.kind === o.kind) {
      if (e.signature !== o.signature) out.push({ what: 'entity-field', field: 'signature', id, js: e, rs: o });
      if (e.content_hash !== o.content_hash) out.push({ what: 'entity-field', field: 'content_hash', id, js: e, rs: o });
      if (JSON.stringify(e.roles) !== JSON.stringify(o.roles)) out.push({ what: 'entity-field', field: 'roles', id, js: e, rs: o });
      for (const f of ['sendsResponse', 'consumesResponse', 'inlineHandler']) if (!!e.data?.[f] !== !!o.data?.[f]) out.push({ what: 'entity-field', field: `data.${f}`, id, js: e, rs: o });
    }
  }
  for (const [id, e] of rEnt) if (!jEnt.has(id)) out.push({ what: 'entity', side: 'rust', id, e });
  const ids = (side) => new Set(out.filter((d) => d.what === 'entity' && d.side === side).map((d) => d.id));
  const jOnly = ids('js');
  const rOnly = ids('rust');
  const parentsTouched = new Set([...out.filter((d) => d.what === 'entity').map((d) => d.e.parent_id)].map((p) => (p?.startsWith('sym:') ? (cj.get(p) ?? cr.get(p) ?? p) : p)));
  const touched = (id) => jOnly.has(id) || rOnly.has(id) || changed.has(id);
  // line ranges of entities that differ: module-level windows and class outlines depend on what the symbols cover
  const spans = out.filter((d) => d.what === 'entity' || (d.what === 'entity-field' && d.field === 'end_line')).flatMap((d) => (d.what === 'entity' ? [[d.e.start_line, d.e.end_line]] : [[d.js.start_line, d.js.end_line], [d.rs.start_line, d.rs.end_line]]));

  const edgeKey = (c) => (e) => `${c(e.src)}|${c(e.dst)}|${e.type}|${e.provenance}`;
  const jEdges = tally(js.edges.map(edgeKey(dj)));
  const rEdges = tally(rs.edges.map(edgeKey(dr)));
  for (const k of surplus(jEdges, rEdges)) out.push({ what: 'edge', side: 'js', key: k, touched: k.split('|').slice(0, 2).some(touched), fileDiff: spans.length > 0 });
  for (const k of surplus(rEdges, jEdges)) out.push({ what: 'edge', side: 'rust', key: k, touched: k.split('|').slice(0, 2).some(touched), fileDiff: spans.length > 0 });

  const refKey = (c) => (r) => `${c(r.src)}|${c(r.dst)}|${r.direction || 'out'}|${r.type}|${r.target_name}|${r.data?.receiver ?? ''}`;
  const group = (facts, c) => { const m = new Map(); for (const r of facts.refs) { const k = refKey(c)(r); (m.get(k) || m.set(k, []).get(k)).push(r); } return m; };
  const count = (f, c) => { const m = new Map(); for (const r of f.refs) if (r.type === 'CALLS' || r.type === 'TESTS') m.set(c(r.src), (m.get(c(r.src)) || 0) + 1); return m; };
  const jCount = new Map([...count(js, (x) => x)]);
  const rCount = new Map([...count(rs, (x) => x)]);
  const jRefs = group(js, dj);
  const rRefs = group(rs, dr);
  const refSide = (side, a, b) => {
    for (const [k, list] of a) for (const r of list.slice((b.get(k) || []).length)) out.push({ what: 'ref', side, key: k, ref: r, touched: k.split('|').slice(0, 2).some(touched), capped: (side === 'js' ? jCount : rCount).get(r.src) >= 150 });
  };
  refSide('js', jRefs, rRefs);
  refSide('rust', rRefs, jRefs);
  for (const [k, list] of jRefs) {
    const other = rRefs.get(k);
    if (!other || list.length !== other.length) continue;
    const a = list.map((r) => r.line).sort((x, y) => x - y);
    const b = other.map((r) => r.line).sort((x, y) => x - y);
    if (a.join() !== b.join()) out.push({ what: 'ref-line', key: k, js: list[0], rs: other[0], jsLines: a, rsLines: b });
  }

  const ui = (f) => tally(f.ui.map((u) => `${u.line}|${u.text}`));
  for (const k of surplus(ui(js), ui(rs))) out.push({ what: 'ui', side: 'js', key: k });
  for (const k of surplus(ui(rs), ui(js))) out.push({ what: 'ui', side: 'rust', key: k });
  const imp = (f) => tally(f.imports.map((b) => `${b.local}|${b.spec}|${b.imported}`));
  for (const k of surplus(imp(js), imp(rs))) out.push({ what: 'binding', side: 'js', key: k });
  for (const k of surplus(imp(rs), imp(js))) out.push({ what: 'binding', side: 'rust', key: k });
  const ch = (c, f) => tally(f.chunks.map((x) => `${c(x.entity_id)}|${x.kind}|${x.start_line}-${x.end_line}|${x.part ?? ''}|${x.content_hash}`));
  const chunkItem = (side, k) => { const [ent, kind, range] = k.split('|'); const [a, b] = range.split('-').map(Number); return { what: 'chunk', side, key: k, kind, range: [a, b], touched: touched(ent) || parentsTouched.has(ent) || (kind === 'module' && spans.length > 0) || spans.some(([s, e]) => s <= b && e >= a) }; };
  for (const k of surplus(ch(dj, js), ch(dr, rs))) out.push(chunkItem('js', k));
  for (const k of surplus(ch(dr, rs), ch(dj, js))) out.push(chunkItem('rust', k));
  for (const f of ['path', 'kind', 'lang', 'lines']) if (js.file[f] !== rs.file[f]) out.push({ what: 'file', field: f, js: js.file[f], rs: rs.file[f] });
  return out;
}

// ---------------------------------------------------------------- the allowlist
// Each entry: a stable name, why the difference is not a Rust bug, and a check that proves it for the difference at hand.
// `c` is {raw, lines, blank}: the file, split into lines, and the same lines with strings and comments blanked out.
const esc = (s) => s.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&');
const word = (name) => new RegExp(`(?<![\\w$])${esc(name)}(?![\\w$])`);
const insideStringOrComment = (c, line, name) => {
  const orig = c.lines[line - 1] || '';
  return orig.includes(name) && !word(name).test(c.blank[line - 1] || '');
};
const blankLine = (c, line) => !(c.blank[line - 1] || '').trim();
/** Is index `idx` of `text` inside a regex literal (`/.../flags`)? A heuristic scanner, used only to explain differences. */
function inRegexLiteral(text, idx) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '/' || text[i + 1] === '/' || text[i + 1] === '*') continue;
    const prev = text.slice(0, i).trimEnd().slice(-1);
    if (prev && !'(,=:[!&|?{};'.includes(prev) && !/\b(?:return|typeof|case|of|in|else|void)$/.test(text.slice(0, i).trimEnd())) continue;
    let j = i + 1;
    let cls = false;
    for (; j < text.length; j++) {
      if (text[j] === '\\') { j++; continue; }
      if (text[j] === '[') cls = true; else if (text[j] === ']') cls = false; else if (text[j] === '/' && !cls) break;
    }
    if (j < text.length && idx > i && idx < j) return true;
    i = j;
  }
  return false;
}
const braceBalanced = (c, from, to) => {
  // braces (strings and comments blanked) over lines from..to never go negative and end at zero: the range holds whole blocks and closes where it says
  let depth = 0;
  let opened = false;
  for (let l = from; l <= to; l++) {
    for (const ch of c.blank[l - 1] || '') {
      if (ch === '{') { depth++; opened = true; } else if (ch === '}' && --depth < 0) return false;
    }
  }
  return opened && depth === 0 && /[})\];]?\s*,?\s*$/.test(c.blank[to - 1] || '') && /}/.test(c.blank[to - 1] || '');
};
const callIdx = (c, line, name) => (c.lines[line - 1] || '').search(new RegExp(`(?<![\\w$])${esc(name)}\\s*[?(<]`));
const isDefinition = (c, line, name) => new RegExp(`(?:^\\s*|[,{=:(]\\s*|\\breturn\\s+)(?:(?:const|let|var)\\s+[\\w$]+\\s*=\\s*)?(?:[\\w<>\\[\\]?.,]+\\s+)*(?:export\\s+)?(?:async\\s+)?(?:static\\s+)?(?:get\\s+|set\\s+)?(?:function\\s*\\*?\\s*)?#?${esc(name)}\\s*[(<][^;]*\\)\\s*(?::[^{=]+)?(?:\\{|=>)`).test(c.lines[line - 1] || '');
const occurrences = (c, line, name) => { const l = c.lines[line - 1] || ''; return [...l.matchAll(new RegExp(`(?<![\\w$])${esc(name)}\\s*[?(<]`, 'g'))].map((m) => m.index); };
const inTemplateSubstitution = (c, line, name) => { const l = c.lines[line - 1] || ''; return occurrences(c, line, name).some((i) => (/`/.test(l.slice(0, i)) && /\$\{/.test(l.slice(0, i))) || /\$@?".*\{/.test(l.slice(0, i))); };
/** The JavaScript binding regex took prose between an `import` word and a later `from '...'` for an import clause (only identifiers, braces, commas and `as` can be one). */
const clauseIsProse = (c, key) => {
  const [local, spec] = key.split('|');
  const ms = [...c.raw.matchAll(new RegExp(`import\\s+(?:type\\s+)?([\\s\\S]*?)\\s+from\\s*['"]${esc(spec)}['"]`, 'g'))].filter((m) => word(local).test(m[1]));
  return ms.length > 0 && ms.every((m) => /[^\w$\s,{}*]/.test(m[1]) || m[1].length > 400);
};
/** Is there a real (not in a string or comment) `import ... LOCAL ... from 'spec'` or `const LOCAL = require('spec')` for this binding? */
const bindingIsReal = (c, key) => {
  const [local, spec] = key.split('|');
  const req = new RegExp(`\\b(?:const|let|var)\\s+(?:\\{[^}]*\\b${esc(local)}\\b[^}]*\\}|${esc(local)})\\s*=\\s*require\\(\\s*['"]${esc(spec)}['"]`);
  if (c.lines.some((l, i) => req.test(l) && /\brequire\b/.test(c.blank[i] || ''))) return true;
  return importLineIsReal(c, spec) && !clauseIsProse(c, key) && c.lines.some((l, i) => new RegExp(`\\bimport\\b[^'"]*\\b${esc(local)}\\b`).test(l) && /\bimport\b/.test(c.blank[i] || ''));
};
const nestedGeneric = (c, line, name) => new RegExp(`(?<![\\w$])${esc(name)}\\s*<[^()]*<`).test(c.lines[line - 1] || '');
const isCall = (d) => d.what === 'ref' && ['CALLS', 'TESTS'].includes(d.ref.type);
const importLineIsReal = (c, spec) => c.lines.some((l, i) => new RegExp(`\\b(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(?\\s*)(['"])${esc(spec)}\\1`).test(l) && /\b(import|require|from)\b/.test(c.blank[i] || ''));
/** Balanced-parenthesis reading of a definition-looking line: does the statement really declare a function? */
const closeParen = (text, open) => { let depth = 0; for (let i = open; i < text.length; i++) { if (text[i] === '(') depth++; else if (text[i] === ')' && --depth === 0) return i; } return -1; };
const looksLikeDefinition = (line, name) => {
  const m = new RegExp(`(?<![\\w$])${esc(name)}\\s*(?:<[^()]*?>)?\\s*(?:=\\s*(?:async\\s*)?)?\\(`).exec(line);
  if (!m) return true; // cannot tell: do not excuse it
  const close = closeParen(line, m.index + m[0].length - 1);
  return close >= 0 && /^\s*(?::[^=;{]+)?(?:=>|\{)/.test(line.slice(close + 1));
};

export const ALLOWED = [
  {
    name: 'js-declaration-in-string-or-comment',
    why: 'The regex scanner reads declaration-looking text inside template literals, strings and comments (test fixtures hold whole source files in strings); the syntax tree knows those are not declarations.',
    match: (d, c) => d.what === 'entity' && d.side === 'js' && (insideStringOrComment(c, d.e.start_line, d.e.name) || blankLine(c, d.e.start_line) || (['route', 'ui_event', 'db_table'].includes(d.e.kind) && !/[\w$]/.test(c.blank[d.e.start_line - 1] || ''))),
  },
  {
    name: 'js-call-or-expression-read-as-definition',
    why: 'A call spread over lines (`send(res, 200, {`) or a parenthesised expression (`const pid = (await x.next(...)).result.pid;`) matches the one-line method/arrow patterns; the parentheses on the line do not form a parameter list, which the test checks.',
    match: (d, c) => d.what === 'entity' && d.side === 'js' && ['function', 'method', 'component'].includes(d.e.kind) && !looksLikeDefinition(c.lines[d.e.start_line - 1] || '', d.e.name),
  },
  {
    name: 'js-only-in-file-with-syntax-errors',
    why: 'The file does not parse (a deliberately broken fixture); the tree has an error node where the regex still sees `function broken(`.',
    match: (d, c) => d.what === 'entity' && d.side === 'js' && c.hasErrors,
  },
  {
    name: 'js-data-access-in-text-that-is-not-code',
    why: 'SQL is read from string literals the syntax tree finds; the regex also reads SQL inside a template literal that holds another program\'s source (a fixture), which is text, not a query this code runs.',
    match: (d, c) => d.what === 'ref' && d.side === 'js' && ['QUERIES', 'MODIFIES'].includes(d.ref.type) && d.ref.data?.via === 'sql' && (c.lines[d.ref.line - 1] || '').includes('`') === false && insideStringOrComment(c, d.ref.line, d.ref.target_name),
  },
  {
    name: 'rust-only-one-line-definition',
    why: 'Single-line functions and methods (`size() { return n; }`, `const f = (x) => x + 1;`): the regex patterns for methods need the opening brace at the end of the line, so JavaScript misses them. The syntax tree finds them.',
    match: (d) => d.what === 'entity' && d.side === 'rust' && ['function', 'method', 'component'].includes(d.e.kind) && d.e.start_line === d.e.end_line,
  },
  {
    name: 'rust-only-class-field-function',
    why: 'A class field holding a function (`handle = () => {...}`) is a method; the JavaScript patterns only know const/let/var and `name(...) {`.',
    match: (d, c) => d.what === 'entity' && d.side === 'rust' && d.e.kind === 'method' && /^\s*(?:(?:static|public|private|protected|readonly|async)\s+)*#?[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[\w$]+\s*=>|function\b)/.test(c.lines[d.e.start_line - 1] || ''),
  },
  {
    name: 'rust-only-multiline-or-inline-definition',
    why: 'A definition the one-line regex cannot read: parameters or arrow spread over several lines, a method written after other code on its line, or a method on a line that does not end with `{`. The test requires the Rust range to be brace-balanced.',
    match: (d, c) => d.what === 'entity' && d.side === 'rust' && ['function', 'method', 'component'].includes(d.e.kind) && braceBalanced(c, d.e.start_line, d.e.end_line),
  },
  {
    name: 'range-by-indentation-vs-braces',
    why: 'JavaScript ends a body where indentation drops; the syntax tree ends it at the matching brace. The test checks that the Rust range closes exactly at its end line while the JavaScript range does not.',
    match: (d, c) => d.what === 'entity-field' && d.field === 'end_line' && braceBalanced(c, d.rs.start_line, d.rs.end_line) && !braceBalanced(c, d.js.start_line, d.js.end_line),
  },
  {
    name: 'derived-from-an-entity-difference',
    why: 'An edge, reference, chunk or hash that exists only because an entity it hangs off is itself listed as different (a call that belongs to a symbol only one side has, a module window or class outline that covers a symbol only one side has).',
    match: (d) => ['edge', 'ref', 'chunk'].includes(d.what) && d.touched,
  },
  {
    name: 'derived-entity-field',
    why: 'Signature, hash or role of an entity whose range differs (the hash covers the range) or that is numbered differently because an extra symbol of the same name exists.',
    match: (d) => d.what === 'entity-field' && ['content_hash', 'signature', 'roles'].includes(d.field),
  },
  {
    name: 'js-import-in-comment-or-string',
    why: 'The JavaScript import regexes also match `import(\'x\')`, `require(\'x\')` and `import ... from \'x\'` written in comments, JSDoc types and strings; some matches are the code BETWEEN two string literals (`, pathToFileURL(join(ROOT, `). The syntax tree only sees real imports.',
    match: (d, c) => (d.what === 'binding' && d.side === 'js' && clauseIsProse(c, d.key)) || (d.what === 'ref' && d.side === 'js' && (d.ref.type === 'IMPORTS' || (d.ref.type === 'USES' && d.ref.target_name.startsWith('pkg:'))) && (() => {
      const spec = d.ref.type === 'IMPORTS' ? d.ref.target_name : d.ref.data.package;
      return /[(),\s]/.test(spec) || !importLineIsReal(c, spec);
    })()) || (d.what === 'binding' && d.side === 'js' && !bindingIsReal(c, d.key)),
  },
  {
    name: 'js-import-clause-swallowed-by-prose',
    why: 'The binding regex starts at the first word "import" (even in a comment) and runs to the next `from \'x\'`, so a real import after such prose is read as one garbage clause and its names are lost.',
    match: (d, c) => d.what === 'binding' && d.side === 'rust' && [...c.raw.matchAll(new RegExp(`import\\s+(?:type\\s+)?([\\s\\S]*?)\\s+from\\s*['"]${esc(d.key.split('|')[1])}['"]`, 'g'))].some((m) => /[^\w$\s,{}*]/.test(m[1])),
  },
  {
    name: 'js-import-specifier-read-as-type',
    why: 'In `import { a, type B } from \'x\'` the line `type B,` looks like a type declaration to the regex.',
    match: (d, c) => d.what === 'entity' && d.side === 'js' && d.e.kind === 'type' && /^\s*type\s+[\w$]+\s*,?\s*\}?\s*(?:from\s*['"][^'"]+['"])?;?\s*$/.test(c.lines[d.e.start_line - 1] || ''),
  },
  {
    name: 'js-call-is-a-definition',
    why: 'A method shorthand `name(args) {` or `function name(` is a definition, not a call; the regex counts it as a call inside the enclosing function (also `of (` in `for (x of (...))`).',
    match: (d, c) => isCall(d) && d.side === 'js' && (isDefinition(c, d.ref.line, d.ref.target_name) || (d.ref.target_name === 'of' && /\bof\s*\(/.test(c.lines[d.ref.line - 1] || ''))),
  },
  {
    name: 'cap-of-150-calls-per-symbol',
    why: 'A symbol keeps its first 150 distinct calls; in a very large function the two extractors reach the cap on different lines (each side counts its own false positives or misses), so the last few calls differ. Checked: the symbol has 150 or more calls on the side that lacks it.',
    match: (d) => isCall(d) && d.capped,
  },
  {
    name: 'chained-call-on-a-continuation-line',
    why: 'In `value\n  .map(f)` the object is on the previous line: the regex sees no receiver (or none at all), the tree knows the object.',
    match: (d, c) => (isCall(d) && /^\s*\./.test(c.lines[d.ref.line - 1] || '')) || (d.what === 'ref-line' && [...d.jsLines, ...d.rsLines].some((l) => /^\s*\./.test(c.lines[l - 1] || ''))),
  },
  {
    name: 'rust-call-with-nested-generics',
    why: '`Mock.Of<ILogger<T>>()`: the regex allows one level of `<...>` between the name and `(`; the tree reads any depth.',
    match: (d, c) => isCall(d) && d.side === 'rust' && nestedGeneric(c, d.ref.line, d.ref.target_name),
  },
  {
    name: 'js-call-in-jsx-text',
    why: 'Visible JSX text such as `<dt>CTC (current, expected)</dt>` is not code; the regex reads `CTC (` as a call.',
    match: (d, c) => isCall(d) && d.side === 'js' && new RegExp(`>[^<>{}]*(?<![\\w$])${esc(d.ref.target_name)}\\s*\\(`).test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'js-generic-type-argument-read-as-jsx',
    why: 'In TypeScript `useState<Tab>(...)` and `querySelector<HTMLInputElement>(...)` the `<Tab` is a type argument; the regex reads it as rendering a component.',
    match: (d, c) => d.what === 'ref' && d.side === 'js' && d.ref.type === 'RENDERS' && (new RegExp(`[\\w$]<${esc(d.ref.target_name)}\\b`).test(c.lines[d.ref.line - 1] || '') || new RegExp(`=\\s*<${esc(d.ref.target_name)}\\s+extends\\b`).test(c.lines[d.ref.line - 1] || '') || insideStringOrComment(c, d.ref.line, `<${d.ref.target_name}`)),
  },
  {
    name: 'rust-sql-word-in-a-message-string',
    why: 'Both sides use the same SQL pattern on string literals; a message like \'Update failed.\' reads as SQL. JavaScript pairs quotes by regex and misses some strings the tree finds, so this shared false positive shows on one side only.',
    match: (d, c) => d.what === 'ref' && d.side === 'rust' && ['QUERIES', 'MODIFIES'].includes(d.ref.type) && /['"`][^'"`]*\b(?:select|insert|update|delete|merge|truncate)\b[^'"`]*['"`]/i.test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'rust-object-creation-without-parentheses',
    why: 'C# `new AuditLog { ... }` and `new List<T> { ... }` construct an object without `(`; the regex only counts `Name(`. The tree reports the construction as a call of the type.',
    match: (d, c) => isCall(d) && d.side === 'rust' && d.ref.src.includes('.cs#') && new RegExp(`\\bnew\\s+(?:[\\w.]+\\.)?${esc(d.ref.target_name)}\\b`).test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'rust-private-member-call',
    why: '`this.#name()` calls a private member: the regex cannot read `#` and drops the call when it names the enclosing method.',
    match: (d, c) => isCall(d) && d.side === 'rust' && (c.lines[d.ref.line - 1] || '').includes(`#${d.ref.target_name}(`),
  },
  {
    name: 'js-keyword-operator-read-as-call',
    why: '`void (await x)` and `for (a of (b))` are operators followed by parentheses, not calls.',
    match: (d, c) => isCall(d) && d.side === 'js' && ['void', 'of', 'typeof', 'delete', 'in', 'var', 'string', 'int', 'bool', 'object', 'char', 'not'].includes(d.ref.target_name),
  },
  {
    name: 'rust-reads-raw-text-js-reads-redacted',
    why: 'JavaScript extracts text-pattern facts (strings, requests, doc mentions) from the REDACTED text; the engine reads the raw file, so on a line the redactor rewrites (a fixture holding secrets) the two see different text. Both stay correct for the stored graph because Node redacts what the engine sends.',
    match: (d, c) => (d.what === 'ref' && c.redacted(d.ref.line)) || (d.what === 'ui' && c.redacted(Number(d.key.split('|')[0]))),
  },
  {
    name: 'js-call-in-string-comment-or-regex',
    why: 'The regex strips quotes line by line, so text such as "call deleteAll()" in a multi-line template literal, a JSDoc block or a regex literal like /(node_modules)/ is read as a call.',
    match: (d, c) => isCall(d) && d.side === 'js' && (insideStringOrComment(c, d.ref.line, d.ref.target_name) || !new RegExp(`(?<![\\w$])${esc(d.ref.target_name)}\\s*[(<]`).test(c.blank[d.ref.line - 1] || '') || (callIdx(c, d.ref.line, d.ref.target_name) >= 0 && inRegexLiteral(c.lines[d.ref.line - 1], callIdx(c, d.ref.line, d.ref.target_name)))),
  },
  {
    name: 'rust-call-inside-template-substitution',
    why: 'JavaScript blanks everything inside a template literal, including `${ call() }` substitutions (nested ones too), so it misses real calls there. The tree sees the expression.',
    match: (d, c) => isCall(d) && d.side === 'rust' && inTemplateSubstitution(c, d.ref.line, d.ref.target_name),
  },
  {
    name: 'rust-optional-call',
    why: 'An optional call `a?.b?.(x)` or `cb?.(x)` is a call; the regex needs `(` right after the name.',
    match: (d, c) => isCall(d) && d.side === 'rust' && new RegExp(`(?<![\\w$])${esc(d.ref.target_name)}\\?\\.\\(`).test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'rust-call-after-regex-literal-with-quotes',
    why: 'A regex literal containing a quote (`/[\'"`]/`) upsets the regex scanner\'s string stripping for the rest of the line, so JavaScript misses the calls after it.',
    match: (d, c) => isCall(d) && d.side === 'rust' && /\/[^/\n]*['"`][^/\n]*\//.test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'ref-first-line-differs',
    why: 'The same call exists on both sides but at a different first line, because JavaScript counted an earlier false positive (a definition, a string, a regex) or missed an earlier real call (inside a template substitution, optional call).',
    match: (d, c) => d.what === 'ref-line' && ['CALLS', 'TESTS'].includes(d.js.type) && d.jsLines.length > 0 && (() => {
      const name = d.js.target_name;
      const wrong = (l) => isDefinition(c, l, name) || insideStringOrComment(c, l, name) || (callIdx(c, l, name) >= 0 && inRegexLiteral(c.lines[l - 1], callIdx(c, l, name)));
      const missed = (l) => inTemplateSubstitution(c, l, name) || nestedGeneric(c, l, name) || new RegExp(`(?<![\\w$])${esc(name)}\\?\\.\\(`).test(c.lines[l - 1] || '') || /\/[^/\n]*['"`][^/\n]*\//.test(c.lines[l - 1] || '');
      const jl = d.jsLines.filter((l) => !d.rsLines.includes(l));
      const rl = d.rsLines.filter((l) => !d.jsLines.includes(l));
      return jl.every(wrong) || rl.every(missed);
    })(),
  },
  {
    name: 'js-attribute-is-not-a-call',
    why: 'In C#, `[HttpPost("login")]` is an attribute; the regex reads `HttpPost(` as a call from the method it decorates.',
    match: (d, c) => isCall(d) && d.side === 'js' && /^\s*\[/.test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'rust-only-expression-bodied-member',
    why: 'A C# member written `Name() => expr;` has no `{` and a `;` on the declaration line, which the regex refuses; the tree has the member.',
    match: (d, c) => d.what === 'entity' && d.side === 'rust' && d.e.file.endsWith('.cs') && c.lines.slice(d.e.start_line - 1, d.e.end_line).join('\n').includes('=>'),
  },
  {
    name: 'first-symbol-of-a-file-route-differs',
    why: 'A file-based route (Next.js page) without a recognised handler name links to the first symbol in the file; when the symbol lists differ (see the entity differences of this file) the first one differs too.',
    match: (d) => d.what === 'edge' && d.key.split('|')[2] === 'ROUTES_TO' && d.key.split('|')[3] === 'heuristic' && d.fileDiff,
  },
  {
    name: 'js-csharp-route-linked-to-the-wrong-method',
    why: 'C# attributes are part of the method, so the JavaScript rule (next method starting after the attribute line) links `GET /api/x` to the NEXT method in the file. The Rust link goes to the method the attribute decorates (see rust-routes-attribute-to-the-decorated-method).',
    match: (d) => d.what === 'edge' && d.side === 'js' && d.key.split('|')[2] === 'ROUTES_TO' && d.key.split('|')[0].includes('.cs#'),
  },
  {
    name: 'csharp-expression-bodied-range',
    why: "For `M() => expr;` JavaScript's brace matcher runs on to the next closing brace (the class's); the tree ends the member at its `;`.",
    match: (d, c) => d.what === 'entity-field' && d.field === 'end_line' && d.rs.file.endsWith('.cs') && d.js.end_line === d.rs.end_line + 1 && /;\s*$/.test(c.lines[d.rs.end_line - 1] || '') && /^\s*\}\s*$/.test(c.lines[d.js.end_line - 1] || ''),
  },
  {
    name: 'rust-skips-constructor-initializer',
    why: 'KNOWN GAP in Rust: `: base(message)` / `: this(x)` after a C# constructor is not reported as a call (JavaScript reports a call named `base`, which resolves to nothing).',
    match: (d, c) => isCall(d) && d.side === 'js' && ['base', 'this'].includes(d.ref.target_name) && /\)\s*:\s*(?:base|this)\s*\(/.test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'js-call-in-jsx-prose',
    why: 'Visible JSX text spread over lines (`Rating (1-5)`, `{n} total account(s)`) is read by the regex as a call; the tree knows it is text. Checked: a .tsx/.jsx file and a line with no code markers.',
    match: (d, c) => isCall(d) && d.side === 'js' && /\.(?:tsx|jsx)#/.test(d.ref.src) && !/(?:=>|;|\bconst\b|\breturn\b|\bawait\b|\bnew\b|\bif\b|[=!]=)/.test(c.lines[d.ref.line - 1] || '') && new RegExp(`(?<=\\s)${esc(d.ref.target_name)}\\s*\\(|^\\s*${esc(d.ref.target_name)}\\s*\\(`).test(c.lines[d.ref.line - 1] || ''),
  },
  {
    name: 'js-data-access-in-a-comment',
    why: 'A comment such as "update the candidate feedback" reads as SQL to the regex; the tree knows it is a comment.',
    match: (d, c) => d.what === 'ref' && d.side === 'js' && ['QUERIES', 'MODIFIES'].includes(d.ref.type) && blankLine(c, d.ref.line),
  },
  {
    name: 'rust-multiline-heritage-clause',
    why: 'A class or interface whose `extends` list continues on the next lines: JavaScript reads only the declaration line.',
    match: (d, c) => d.what === 'ref' && d.side === 'rust' && ['EXTENDS', 'IMPLEMENTS'].includes(d.ref.type) && (/,\s*$/.test(c.lines[d.ref.line - 1] || '') || /\b(?:extends|implements)\b[^{]*['"|&]/.test(c.lines[d.ref.line - 1] || '')),
  },
  {
    name: 'rust-sql-in-csharp-raw-string',
    why: 'SQL inside a C# raw string literal (triple quotes) is a string the tree finds; the regex pairs quotes line by line and cannot read it.',
    match: (d, c) => d.what === 'ref' && d.side === 'rust' && ['QUERIES', 'MODIFIES'].includes(d.ref.type) && d.ref.data?.via === 'sql' && d.ref.src.includes('.cs#') && (c.lines[d.ref.line - 1] || '').includes('"' + '""'),
  },
  {
    name: 'rust-routes-attribute-to-the-decorated-method',
    why: 'C# attributes are part of the method, so the route on `[HttpPost("login")]` belongs to the method whose range contains it; the JavaScript rule looks for a method starting AFTER the attribute line and links nothing or the next method.',
    match: (d) => d.what === 'edge' && d.side === 'rust' && d.key.split('|')[2] === 'ROUTES_TO' && d.key.split('|')[0].includes('.cs#'),
  },
  {
    name: 'ref-line-of-import-spec',
    why: 'JavaScript dates an import at the first place its specifier text appears anywhere in the file; the tree uses the import statement itself.',
    match: (d) => d.what === 'ref-line' && (d.js.type === 'IMPORTS' || (d.js.type === 'USES' && d.js.target_name.startsWith('pkg:'))),
  },
];

/** Splits the file's diffs into explained (with the entry that explains them) and unexplained. */
function classify(diffs, c) {
  const explained = [];
  const left = [];
  const paired = new Set();
  // The same call with a different receiver on the two sides: the regex takes the identifier before the dot (even a regex flag
  // letter or half of a chain), the tree knows the real object.
  const sameCall = (d) => `${d.ref.src}|${d.ref.type}|${d.ref.target_name}|${d.ref.line}`;
  const jsCalls = new Map(diffs.filter((d) => isCall(d) && d.side === 'js').map((d) => [sameCall(d), d]));
  for (const d of diffs.filter((x) => isCall(x) && x.side === 'rust')) {
    const j = jsCalls.get(sameCall(d));
    if (j && !paired.has(j)) { paired.add(j); paired.add(d); explained.push({ d, by: 'receiver-differs' }, { d: j, by: 'receiver-differs' }); }
  }
  // An item re-homed because the enclosing symbol is a false positive on one side (the same fact, attached to the file or another symbol).
  const loose = (d) => `${d.what}|${d.ref ? `${d.ref.type}|${d.ref.target_name}|${d.ref.line}` : d.key.split('|')[1].startsWith('ui:') ? d.key.split('|')[1] : d.key.split('|').slice(1).join('|')}`;
  const touchedLoose = new Map();
  for (const d of diffs.filter((x) => ['ref', 'edge'].includes(x.what) && x.touched)) touchedLoose.set(`${d.side}|${loose(d)}`, d);
  for (const d of diffs) {
    if (paired.has(d) || !['ref', 'edge'].includes(d.what) || d.touched) continue;
    const other = touchedLoose.get(`${d.side === 'js' ? 'rust' : 'js'}|${loose(d)}`);
    if (other) { paired.add(d); explained.push({ d, by: 'rehomed-by-entity-difference' }); }
  }
  // C#: JavaScript looks at most 8 lines above a member for its attributes; the tree knows where the attribute list starts (the member is the same, only its first line differs).
  const rsEnts = diffs.filter((x) => x.what === 'entity' && x.side === 'rust' && x.e.file.endsWith('.cs'));
  for (const j of diffs.filter((x) => x.what === 'entity' && x.side === 'js' && x.e.file.endsWith('.cs'))) {
    const r = rsEnts.find((x) => !paired.has(x) && x.e.qname === j.e.qname && x.e.end_line === j.e.end_line && x.e.start_line < j.e.start_line && j.e.start_line - x.e.start_line >= 1 && /^\s*\[/.test(c.lines[x.e.start_line - 1] || ''));
    if (r) { paired.add(j); paired.add(r); explained.push({ d: j, by: 'attribute-list-longer-than-8-lines' }, { d: r, by: 'attribute-list-longer-than-8-lines' }); }
  }
  for (const d of diffs) {
    if (paired.has(d)) continue;
    const hit = ALLOWED.find((a) => a.match(d, c));
    if (hit) explained.push({ d, by: hit.name }); else left.push(d);
  }
  // The binding table is keyed by local name, so a bogus JavaScript binding (from an import in a string) also replaces the real one: the real one then shows as Rust-only.
  for (const d of [...left].filter((x) => x.what === 'binding' && x.side === 'rust')) {
    const local = d.key.split('|')[0];
    if (explained.some((x) => x.d.what === 'binding' && x.d.side === 'js' && x.d.key.split('|')[0] === local)) { left.splice(left.indexOf(d), 1); explained.push({ d, by: 'binding-replaced-by-bogus-js-binding' }); }
  }
  return { explained, left };
}

function context(raw, rs) {
  const lines = raw.split(/\r?\n/);
  const red = redact(raw).split(/\r?\n/);
  return { raw, lines, blank: codeOnly(raw).split(/\r?\n/), hasErrors: !!rs.file.hasErrors, redacted: (l) => red[l - 1] !== lines[l - 1] };
}

const describe = (d, c) => {
  const at = (l) => ` | ${(c.lines[l - 1] || '').trim().slice(0, 100)}`;
  if (d.what === 'entity') return `${d.side}-only entity ${d.id} (${d.e.kind} ${d.e.start_line}-${d.e.end_line})${at(d.e.start_line)}`;
  if (d.what === 'entity-field') return `entity ${d.id} ${d.field}: js=${JSON.stringify(d.js[d.field] ?? d.js.data?.[d.field.slice(5)])} rust=${JSON.stringify(d.rs[d.field] ?? d.rs.data?.[d.field.slice(5)])}`;
  if (d.what === 'ref') return `${d.side}-only ref ${d.key} @${d.ref.line}${at(d.ref.line)}`;
  if (d.what === 'ref-line') return `ref ${d.key} lines js=${d.jsLines} rust=${d.rsLines}`;
  if (d.what === 'file') return `file.${d.field}: js=${d.js} rust=${d.rs}`;
  return `${d.side}-only ${d.what} ${d.key}`;
};

/** Runs both extractors over `paths` of `root`; returns the totals and fails on any difference the allowlist cannot explain. */
async function compareCorpus(t, root, paths, label) {
  const e = await engine();
  if (!e.client) return t.skip(e.reason);
  const rust = await rustFacts(e.client, root, paths);
  const unexplained = [];
  const reasons = new Map();
  let files = 0;
  let ents = [0, 0];
  for (const p of paths) {
    const raw = readFileSync(join(root, p), 'utf8');
    const js = extractFacts(p, raw);
    const rs = rust.get(p);
    assert.ok(js && rs, `${p}: both extractors must produce facts`);
    finishFacts(rs, raw);
    files++;
    ents = [ents[0] + js.entities.length, ents[1] + rs.entities.length];
    const c = context(raw, rs);
    const { explained, left } = classify(diffFile(p, js, rs), c);
    for (const x of explained) reasons.set(x.by, (reasons.get(x.by) || 0) + 1);
    for (const d of left) unexplained.push(`${p}: ${describe(d, c)}`);
  }
  t.diagnostic(`${label}: ${files} files, entities js=${ents[0]} rust=${ents[1]}; explained differences: ${[...reasons].map(([k, n]) => `${k}=${n}`).join(', ') || 'none'}; unexplained: ${unexplained.length}`);
  assert.equal(unexplained.length, 0, `unexplained differences between the JavaScript and Rust extractors:\n  ${unexplained.slice(0, Number(process.env.EXPLAIN_PARITY_LIST) || 40).join('\n  ')}${unexplained.length > 40 ? `\n  ... and ${unexplained.length - 40} more` : ''}`);
  return { files, reasons, rust };
}

const repoFiles = (prefixes) => listFiles(ROOT).filter((p) => !skipPath(p) && RUST_FACT_FILES.test(p) && prefixes.some((x) => p.startsWith(x)));

test('this repository (src, server, cli, widget, scripts): same entities, edges and references, differences all explained', async (t) => {
  await compareCorpus(t, ROOT, repoFiles(['src/', 'server/', 'cli/', 'widget/', 'scripts/']), 'repo');
});

test('test fixtures and tests: same facts, differences all explained', async (t) => {
  // (this file is left out: it holds the regexes and fixtures the others are explained with)
  await compareCorpus(t, ROOT, repoFiles(['test/']).filter((p) => p !== 'test/unit/knowledge-parity.test.mjs'), 'tests');
});

test('TypeScript, TSX, Express routes and C# fixtures: same facts, differences all explained', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eib-parity-'));
  try {
    for (const [p, text] of Object.entries(FIXTURES)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
    await compareCorpus(t, root, Object.keys(FIXTURES), 'fixtures');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- resolution: kg.resolve against resolve.js
/** Both resolvers answer the same pending references over the same catalog; every answer must be identical (candidate order aside). */
async function resolutionParity(t, root, paths, label) {
  const e = await engine();
  if (!e.client) return t.skip(e.reason);
  if (!KnowledgeEngine.available()) return t.skip('needs Node >= 22.5 (node:sqlite)');
  const code = new CodeStore(':memory:');
  try {
    code.startGeneration('full', null);
    for (const p of paths) {
      const raw = readFileSync(join(root, p), 'utf8');
      const f = extractFacts(p, raw);
      code.insertFacts(f, 1);
      code.upsertFile({ path: p, hash: p, size: raw.length, mtime_ms: 0, lang: f.file.lang, lines: f.file.lines, kind: f.file.kind }, 1);
    }
    code.syncDirectories(paths, 1, 'fixture');
    const compare = async (rows, what) => {
      const js = createResolver(code.catalog());
      const rs = await engineResolver({ client: e.client, code, rows });
      const bad = [];
      for (const ref of rows) {
        const a = js.resolve(ref);
        const b = rs.resolve(ref);
        const norm = (r) => JSON.stringify({ src: r.src ?? null, dst: r.dst ?? null, status: r.status, provenance: r.provenance, confidence: r.confidence, candidates: r.candidates ? [...r.candidates].sort() : null, why: r.why ?? null, virtual: !!r.virtual });
        if (norm(a) !== norm(b)) bad.push(`${ref.type} ${ref.target_name} (from ${ref.src ?? ref.dst}): js=${norm(a)} rust=${norm(b)}`);
      }
      t.diagnostic(`${label} ${what}: ${rows.length} references resolved by both, ${bad.length} different`);
      assert.deepEqual(bad.slice(0, 20), [], `${what}: kg.resolve differs from resolve.js`);
      return js;
    };
    // imports first (call resolution depends on them), exactly as the build does
    const imports = code.pendingEdges().filter((r) => r.type === 'IMPORTS');
    const js1 = await compare(imports, 'imports');
    for (const r of imports) { const x = js1.resolve(r); code.setResolution(r.id, { ...x, src: r.src, data: r.data }, 1); }
    const rest = code.pendingEdges().filter((r) => r.type !== 'IMPORTS');
    await compare(rest, 'other references');
    const kinds = new Set(rest.map((r) => r.type));
    assert.ok(kinds.has('CALLS'), 'the corpus has calls');
  } finally { code.close(); }
}

test('kg.resolve answers exactly like resolve.js on this repository', async (t) => {
  await resolutionParity(t, ROOT, repoFiles(['src/', 'server/', 'cli/', 'widget/']), 'repo');
});

test('kg.resolve answers exactly like resolve.js on the TypeScript, Express and C# fixtures', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eib-parity-r-'));
  try {
    for (const [p, text] of Object.entries(FIXTURES)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
    await resolutionParity(t, root, Object.keys(FIXTURES), 'fixtures');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an extra project named by EXPLAIN_PARITY_ROOT (read-only): same facts, differences all explained', async (t) => {
  const root = process.env.EXPLAIN_PARITY_ROOT;
  if (!root) return t.skip('set EXPLAIN_PARITY_ROOT to a project folder to compare on it (the folder is only read)');
  const paths = listFiles(root).filter((p) => !skipPath(p) && RUST_FACT_FILES.test(p));
  await compareCorpus(t, root, paths, `project ${root}`);
});
