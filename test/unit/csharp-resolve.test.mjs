// C# dependency-injection resolution end to end: the Rust engine reads the syntax tree and the DI registration,
// the knowledge build stores the call as 'type-resolved', and retrieval puts the implementation in the evidence.
// Skipped when there is no engine binary (or one built before `csharp.resolve` existed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openKnowledge, KnowledgeEngine } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { repairAllman } from '../../src/knowledge/facts.js';
import { extractSymbols } from '../../src/indexer/extract.js';
import { languageFor } from '../../src/indexer/languages.js';
import { csharpTypeHints } from '../../src/engine/csharp.js';
import { getEngineClient, stopEngine } from '../../src/engine/index.js';
import { ensureEngineBinary } from '../helpers/engine.mjs';

const FILES = {
  'Api/Controllers/AuthController.cs': `using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace Demo.Api.Controllers;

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
}

public record LoginDto(string Email, string Password);
`,
  'Api/Services/ITokenService.cs': `namespace Demo.Api.Services;

public interface ITokenService
{
    string GenerateToken(string email);
}
`,
  'Api/Services/JwtTokenService.cs': `namespace Demo.Api.Services;

public class JwtTokenService : ITokenService
{
    public string GenerateToken(string email)
    {
        return "signed-jwt-for-" + email;
    }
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

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'eib-cs-'));
  for (const [p, text] of Object.entries(FILES)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), text); }
  return d;
}

test('braces on their own line: methods get their real body, class parent and attributes', () => {
  const lines = FILES['Api/Controllers/AuthController.cs'].split('\n');
  const syms = repairAllman(extractSymbols(lines, languageFor('x.cs').lang), lines, 'csharp');
  const login = syms.find((s) => s.name === 'Login');
  assert.equal(login.parent, 'AuthController');
  assert.equal(lines[login.line - 1].trim(), '[HttpPost("login")]', 'attributes are shown with the method');
  assert.match(lines.slice(login.line - 1, login.end).join('\n'), /GenerateToken/);
  assert.ok(!syms.some((s) => s.name === 'Ok' || s.name === 'Unauthorized'), 'a `return Ok(...)` is not a method declaration');
  // other languages keep what the shared extractor says
  const same = [{ name: 'x', kind: 'method', line: 1, end: 1, indent: 0, signature: 'x', parent: undefined }];
  assert.equal(repairAllman(same, ['x'], 'java'), same);
});

test('engine edge -> knowledge edge type-resolved -> in the evidence', async (t) => {
  const bin = ensureEngineBinary();
  if (!bin) return t.skip('no engine binary');
  if (!KnowledgeEngine.available()) return t.skip('needs Node >= 22.5 (node:sqlite)');
  const root = fixture();
  const prevPath = process.env.EXPLAIN_ENGINE_PATH;
  const prevOff = process.env.EXPLAIN_ENGINE;
  process.env.EXPLAIN_ENGINE_PATH = bin;
  delete process.env.EXPLAIN_ENGINE;
  let e;
  try {
    const hints = await csharpTypeHints({ root, paths: Object.keys(FILES), client: getEngineClient() });
    if (!hints) return t.skip('this engine binary cannot resolve C# (rebuild it: npm run engine:build)');
    assert.ok(hints.edges >= 2);
    assert.equal(hints.lookup('Api/Controllers/AuthController.cs', '_tokenService', 'GenerateToken').type, 'JwtTokenService');

    e = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder() });
    const stats = await e.build({ full: true, graph: false, git: false });
    assert.ok(stats.typeResolvedCalls >= 2);

    const calls = e.code.db.prepare(`SELECT d.qname AS dst, x.provenance, x.status FROM edges x JOIN entities s ON s.id = x.src JOIN entities d ON d.id = x.dst WHERE x.type = 'CALLS' AND s.qname = 'AuthController.Login'`).all();
    const byDst = Object.fromEntries(calls.map((c) => [c.dst, c.provenance]));
    assert.equal(byDst['JwtTokenService.GenerateToken'], 'type-resolved', JSON.stringify(calls));
    assert.equal(byDst['PasswordHasher.Verify'], 'type-resolved', JSON.stringify(calls));
    assert.ok(!('ITokenService.GenerateToken' in byDst), 'the call goes to the registered implementation, not the interface');

    let system = '';
    await e.answer({ question: 'How is the login token made and where is the password checked?', askFn: async (o) => { system = o.system; return 'ok'; } });
    assert.match(system, /JwtTokenService/);
    assert.match(system, /signed-jwt-for-/, 'the implementation body is in the evidence');
    assert.match(system, /PasswordHasher/);
    assert.match(system, /EnableRateLimiting\("auth"\)/, 'the attribute line is in the evidence');
    assert.match(system, /verified: type-resolved/);
  } finally {
    e?.close();
    await stopEngine();
    if (prevPath === undefined) delete process.env.EXPLAIN_ENGINE_PATH; else process.env.EXPLAIN_ENGINE_PATH = prevPath;
    if (prevOff !== undefined) process.env.EXPLAIN_ENGINE = prevOff;
    rmSync(root, { recursive: true, force: true });
  }
});
