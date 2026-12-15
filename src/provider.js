// Provider discovery, .env handling, health/readiness reporting, and interactive terminal onboarding.
// Node-only (uses node:fs, node:path, node:readline). Never exposes secrets to callers or browser config.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { classifyLLMError, defaultModel, getProviderAdapter, normalizeProviderId, probeProvider } from './llm.js';
import { redact } from './redact.js';

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|\.local)$/i;

/** Strips userinfo/query/hash from a URL before logging or returning to a browser UI. */
export function safeBaseUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function isLocalBaseUrl(raw) {
  if (!raw) return false;
  try {
    const h = new URL(raw).hostname;
    return LOCAL_HOST.test(h) || h.endsWith('.local');
  } catch {
    return false;
  }
}

/** Parses .env content into a key->value map (does not mutate process.env). */
export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = body.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const q = val[0];
      val = val.slice(1, -1);
      if (q === '"') val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      const hash = val.indexOf(' #');
      if (hash !== -1) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

// A project's .env is untrusted: the developer may be running this tool inside a repository they just cloned.
// It may supply the developer's provider key and model choice (the simple local setup), and a base URL that stays on this
// machine (Ollama, LM Studio). Anything else (a remote base URL, the engine path, embeddings, NODE_OPTIONS, tokens...) is
// ignored: those must come from the real environment, which only the developer controls.
const PROJECT_ENV_ALLOWED = new Set([
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'EXPLAIN_API_KEY',
  'EXPLAIN_PROVIDER', 'EXPLAIN_PROVIDER_NAME', 'EXPLAIN_MODEL', 'GEMINI_MODEL', 'EXPLAIN_TIMEOUT_MS',
]);
const PROJECT_ENV_LOCAL_URL = new Set(['EXPLAIN_BASE_URL', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GEMINI_BASE_URL']);

/**
 * Loads `.env` and `.env.local` from `dirs` into `env` (without overriding variables already set in `env`), keeping only
 * the names a project may set (see above). The returned array lists the files loaded; `.ignored` lists the variable names
 * that were refused and `.keysFrom` the key names that came from a file, so the CLI can say so.
 * @returns {string[] & {ignored: string[], keysFrom: string[]}} paths of files loaded
 */
export function loadEnvFiles(dirs = [process.cwd()], env = process.env) {
  const loaded = Object.assign([], { ignored: [], keysFrom: [] });
  // EXPLAIN_NO_DOTENV=1: ignore .env files (the test runner sets it, so a developer's real keys are never used by tests).
  if (env.EXPLAIN_NO_DOTENV === '1' || process.env.EXPLAIN_NO_DOTENV === '1' && env === process.env) return loaded;
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    const base = resolve(dir);
    for (const name of ['.env', '.env.local']) {
      const p = join(base, name);
      if (seen.has(p) || !existsSync(p)) continue;
      seen.add(p);
      try {
        const parsed = parseEnvText(readFileSync(p, 'utf8'));
        for (const [k, v] of Object.entries(parsed)) {
          const ok = PROJECT_ENV_ALLOWED.has(k) || (PROJECT_ENV_LOCAL_URL.has(k) && isLocalBaseUrl(v));
          if (!ok) { if (!loaded.ignored.includes(k)) loaded.ignored.push(k); continue; }
          if (env[k] === undefined || env[k] === '') { env[k] = v; if (/API_KEY$/.test(k)) loaded.keysFrom.push(k); }
        }
        loaded.push(p);
      } catch {
        // Unreadable .env is ignored here; doctor/onboarding can surface issues explicitly.
      }
    }
  }
  return loaded;
}

/** LLM settings from the environment, so keys never have to be in code. */
export function llmFromEnv(env = process.env) {
  const rawProvider = env.EXPLAIN_PROVIDER;
  const provider = rawProvider
    ? normalizeProviderId(rawProvider)
    : env.ANTHROPIC_API_KEY
      ? 'anthropic'
      : env.GEMINI_API_KEY || env.GOOGLE_API_KEY
        ? 'gemini'
        : env.OPENAI_API_KEY || env.OPENAI_BASE_URL || env.EXPLAIN_BASE_URL
          ? 'openai'
          : null;
  if (!provider) return null;
  const timeoutMs = Number(env.EXPLAIN_TIMEOUT_MS);
  const apiKey = provider === 'gemini'
    ? env.GEMINI_API_KEY || env.GOOGLE_API_KEY || (rawProvider ? env.EXPLAIN_API_KEY : undefined)
    : provider === 'openai'
      ? env.OPENAI_API_KEY || (rawProvider ? env.EXPLAIN_API_KEY : undefined)
      : provider === 'openai-compatible'
        ? env.EXPLAIN_API_KEY || env.OPENAI_API_KEY
        : env.ANTHROPIC_API_KEY || (rawProvider ? env.EXPLAIN_API_KEY : undefined);
  const baseUrl = provider === 'gemini'
    ? env.EXPLAIN_BASE_URL || env.GEMINI_BASE_URL
    : provider === 'anthropic'
      ? env.EXPLAIN_BASE_URL || env.ANTHROPIC_BASE_URL
      : env.EXPLAIN_BASE_URL || env.OPENAI_BASE_URL;
  const adapter = getProviderAdapter(provider);
  const model = env.EXPLAIN_MODEL || (provider === 'gemini' ? env.GEMINI_MODEL : undefined) || defaultModel(provider);
  const providerName = env.EXPLAIN_PROVIDER_NAME || adapter?.label || provider;
  return {
    provider,
    providerName,
    apiKey,
    baseUrl,
    model,
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
  };
}

/** What is wrong with these provider settings, in words, or null if they can work. */
export function llmProblem(llm) {
  if (!llm) return 'No AI provider configured (set GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY or OPENAI_BASE_URL).';
  const adapter = getProviderAdapter(llm.provider);
  if (!adapter) return `EXPLAIN_PROVIDER must be "gemini", "openai", "anthropic", or "openai-compatible" (got "${llm.provider}").`;
  if (llm.baseUrl) {
    try {
      if (!/^https?:$/.test(new URL(llm.baseUrl).protocol)) return `The base URL must start with http:// or https:// (got "${llm.baseUrl}").`;
    } catch { return `The base URL is not a valid URL: "${llm.baseUrl}".`; }
  }
  if (adapter.requiresBaseUrl({ baseUrl: llm.baseUrl }) && !llm.baseUrl) {
    return 'The provider is OpenAI-compatible but EXPLAIN_BASE_URL (or OPENAI_BASE_URL) is not set.';
  }
  if (adapter.requiresApiKey({ baseUrl: llm.baseUrl }) && !llm.apiKey) {
    if (adapter.id === 'anthropic') return 'The provider is Anthropic but ANTHROPIC_API_KEY is not set.';
    if (adapter.id === 'gemini') return 'The provider is Google Gemini but GEMINI_API_KEY (or GOOGLE_API_KEY) is not set.';
    return 'The provider is OpenAI but neither OPENAI_API_KEY nor OPENAI_BASE_URL is set.';
  }
  return null;
}

export function configProblemKind(llm, problem) {
  if (!llm) return 'not_configured';
  if (!problem) return null;
  if (/base URL/i.test(problem)) return 'invalid_base_url';
  if (/API_KEY|neither OPENAI_API_KEY/i.test(problem)) return 'missing_key';
  return 'invalid_provider';
}

export function recoveryHintFor(kind) {
  switch (kind) {
    case 'not_configured':
      return 'Set GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, or OPENAI_BASE_URL (for example http://localhost:11434/v1 for Ollama), then restart the server.';
    case 'missing_key':
      return 'Set the API key matching EXPLAIN_PROVIDER, or unset EXPLAIN_PROVIDER to use another configured provider.';
    case 'invalid_base_url':
    case 'invalid_endpoint':
      return 'Use a valid http:// or https:// endpoint URL in EXPLAIN_BASE_URL or OPENAI_BASE_URL.';
    case 'invalid_provider':
      return 'Set EXPLAIN_PROVIDER to "gemini", "openai", "anthropic", or "openai-compatible".';
    case 'auth':
      return 'Verify your API key on the server and restart.';
    case 'model_not_found':
      return 'Check EXPLAIN_MODEL and verify the model ID is supported by your provider.';
    case 'unsupported_format':
      return 'Verify the endpoint speaks the expected provider API format (native Gemini, Anthropic, OpenAI, or OpenAI-compatible chat completions).';
    case 'bad_response':
    case 'empty':
      return 'The provider returned an empty or malformed response. Check the endpoint URL and model ID.';
    case 'rate_limit':
      return 'The provider rate limit was reached. Wait briefly and try again.';
    case 'timeout':
      return 'The AI provider timed out. Check network connectivity or raise EXPLAIN_TIMEOUT_MS.';
    case 'network':
      return 'Cannot reach the AI provider host. Check your network connection or base URL.';
    case 'server_error':
      return 'The AI provider returned a server error. Try again shortly.';
    default:
      return null;
  }
}

/** Discovers all configured providers in `env` and evaluates the active selection. */
export function detectProviders(env = process.env) {
  const available = [];
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) available.push('gemini');
  if (env.OPENAI_API_KEY || env.OPENAI_BASE_URL) available.push('openai');
  if (env.ANTHROPIC_API_KEY) available.push('anthropic');
  if (env.EXPLAIN_BASE_URL) available.push('openai-compatible');
  const llm = llmFromEnv(env);
  const problem = llm ? llmProblem(llm) : null;
  const problemKind = llm ? configProblemKind(llm, problem) : 'not_configured';
  return {
    available,
    llm,
    problem,
    problemKind,
    configured: Boolean(llm && !problem),
  };
}

/**
 * Secret-free readiness snapshot safe for `/explain/config` and UI status banners.
 * Never claims `connected: true` or `status: 'ready'` unless `liveCheck` actually succeeded.
 */
export function providerReadiness(llm, { problem = null, liveCheck = null, customAsk = false } = {}) {
  const adapter = llm ? getProviderAdapter(llm.provider) : null;
  const providerId = adapter?.id || llm?.provider || null;
  const providerName = llm?.providerName || adapter?.label || providerId;
  if (customAsk) {
    return {
      status: liveCheck ? (liveCheck.ok ? 'ready' : liveCheck.status || 'error') : 'configured',
      configured: true,
      provider: providerId || 'custom',
      providerName: providerName || 'custom',
      model: llm?.model || null,
      baseUrl: safeBaseUrl(llm?.baseUrl),
      localModel: isLocalBaseUrl(llm?.baseUrl),
      tested: Boolean(liveCheck),
      connected: liveCheck ? Boolean(liveCheck.ok) : null,
      errorKind: liveCheck && !liveCheck.ok ? liveCheck.kind || null : null,
      message: liveCheck ? liveCheck.message : 'Custom AI handler configured.',
      hint: liveCheck && !liveCheck.ok ? recoveryHintFor(liveCheck.kind) : null,
    };
  }
  if (!llm) {
    return {
      status: 'not_configured',
      configured: false,
      provider: null,
      providerName: null,
      model: null,
      baseUrl: null,
      localModel: false,
      tested: false,
      connected: null,
      errorKind: 'not_configured',
      message: 'No AI provider is configured on the server.',
      hint: recoveryHintFor('not_configured'),
    };
  }
  if (problem) {
    const kind = configProblemKind(llm, problem);
    return {
      status: 'error',
      configured: false,
      provider: providerId,
      providerName,
      model: llm.model || null,
      baseUrl: safeBaseUrl(llm.baseUrl),
      localModel: isLocalBaseUrl(llm.baseUrl),
      tested: false,
      connected: null,
      errorKind: kind,
      message: redact(problem),
      hint: recoveryHintFor(kind),
    };
  }
  const model = llm.model || defaultModel(providerId);
  if (liveCheck) {
    const kind = liveCheck.ok ? null : (liveCheck.kind || classifyLLMError(liveCheck));
    return {
      status: liveCheck.ok ? 'ready' : (liveCheck.status || (kind === 'network' || kind === 'timeout' || kind === 'server_error' ? 'unavailable' : 'error')),
      configured: true,
      provider: providerId,
      providerName,
      model,
      baseUrl: safeBaseUrl(llm.baseUrl),
      localModel: isLocalBaseUrl(llm.baseUrl),
      tested: true,
      connected: Boolean(liveCheck.ok),
      errorKind: kind,
      message: liveCheck.ok
        ? `Connected to ${providerName} (${model}).`
        : redact(liveCheck.message || 'AI provider check failed.'),
      hint: liveCheck.ok ? null : recoveryHintFor(kind),
    };
  }
  return {
    status: 'configured',
    configured: true,
    provider: providerId,
    providerName,
    model,
    baseUrl: safeBaseUrl(llm.baseUrl),
    localModel: isLocalBaseUrl(llm.baseUrl),
    tested: false,
    connected: null,
    errorKind: null,
    message: `Configured for ${providerName} (${model}); connection not tested yet.`,
    hint: null,
  };
}

/** Formats non-secret instructions for configuring an AI provider. */
export function setupInstructions({ problem } = {}) {
  const lines = [];
  if (problem) lines.push(`AI provider configuration issue: ${problem}`);
  else lines.push('No AI provider is configured yet.');
  lines.push(
    'Offline features (browsing, knowledge graph, Screen map, Record a click, and navigation) still work.',
    'To enable AI explanations and Quiz mode, set ONE of:',
    '  - Google Gemini:       GEMINI_API_KEY=...             (optional: EXPLAIN_MODEL=gemini-2.5-flash)',
    '  - OpenAI:              OPENAI_API_KEY=sk-...          (optional: EXPLAIN_MODEL=gpt-4o-mini)',
    '  - Anthropic Claude:    ANTHROPIC_API_KEY=sk-ant-...   (optional: EXPLAIN_MODEL=claude-sonnet-5-5)',
    '  - OpenAI-compatible:   EXPLAIN_PROVIDER=openai-compatible EXPLAIN_BASE_URL=http://localhost:11434/v1 EXPLAIN_MODEL=llama3.2',
    'Or put those variables in a local .env file (never commit .env).',
  );
  return lines.join('\n');
}

function formatEnvValue(val) {
  const s = String(val ?? '');
  if (/[\s#"'\r\n]/.test(s)) return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
  return s;
}

/**
 * Safely writes/updates keys in a `.env` file while preserving existing unrelated lines.
 * Applies restrictive permissions (`0600`) where supported.
 */
export function saveEnvFile(envPath, updates) {
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const remaining = new Map(Object.entries(updates).filter(([, v]) => v !== undefined));
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const body = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = body.indexOf('=');
    const key = eq > 0 && !trimmed.startsWith('#') ? body.slice(0, eq).trim() : null;
    if (key && remaining.has(key)) {
      const val = remaining.get(key);
      remaining.delete(key);
      if (val !== null && val !== '') out.push(`${key}=${formatEnvValue(val)}`);
    } else {
      out.push(line);
    }
  }
  for (const [k, v] of remaining) {
    if (v !== null && v !== '') out.push(`${k}=${formatEnvValue(v)}`);
  }
  const text = out.join('\n').replace(/\n*$/, '\n');
  writeFileSync(envPath, text, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(envPath, 0o600); } catch { /* Windows ACLs do not use POSIX mode bits */ }
}

/** Reads one line from `input` with characters masked as `*` when `input` is a raw-capable TTY. */
export function readMaskedLine(prompt, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    output.write(prompt);
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      const rl = createInterface({ input, terminal: false });
      rl.once('line', (line) => { rl.close(); resolvePromise(line); });
      rl.once('close', () => resolvePromise(''));
      return;
    }
    let value = '';
    const wasRaw = Boolean(input.isRaw);
    input.setRawMode(true);
    input.resume();
    const cleanup = () => {
      input.removeListener('data', onData);
      try { input.setRawMode(wasRaw); } catch { /* ignore */ }
      input.pause();
    };
    const onData = (chunk) => {
      // Terminals wrap pasted text in escape sequences (bracketed paste: ESC[200~ ... ESC[201~); drop them, or their
      // printable tail ("[200~") ends up inside the key.
      const str = chunk.toString('utf8').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b./g, '');
      for (const ch of str) {
        if (ch === '\u0003') { // Ctrl+C
          cleanup();
          output.write('\n');
          rejectPromise(Object.assign(new Error('Setup cancelled by user.'), { code: 'INTERRUPTED' }));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          resolvePromise(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          output.write('*');
        }
      }
    };
    input.on('data', onData);
  });
}

export function askPlainLine(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const rl = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      rl.off('SIGINT', onSigint);
      rl.off('close', onClose);
      rl.close();
      fn(val);
    };
    const onSigint = () => done(rejectPromise, Object.assign(new Error('Setup cancelled by user.'), { code: 'INTERRUPTED' }));
    const onClose = () => done(rejectPromise, Object.assign(new Error('Input stream closed.'), { code: 'INTERRUPTED' }));
    rl.once('SIGINT', onSigint);
    rl.once('close', onClose);
    rl.question(question, (ans) => done(resolvePromise, ans.trim()));
  });
}

/**
 * Interactive provider onboarding for CLI/demo startup when no usable AI provider is configured
 * (or when `reconfigure: true` is passed to switch providers without deleting `.explain/` project data).
 * Non-interactive terminals receive clear setup instructions and continue in offline/demo mode.
 */
export async function runProviderOnboarding({
  envPath = join(process.cwd(), '.env'),
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  testFn = probeProvider,
  reconfigure = false,
} = {}) {
  const detected = detectProviders(env);
  if (!reconfigure && detected.configured) {
    return { configured: true, offline: false, llm: detected.llm, saved: false, check: null };
  }
  const interactive = Boolean(input?.isTTY && output?.isTTY);
  if (!interactive) {
    output.write(setupInstructions({ problem: detected.problem }) + '\n');
    return { configured: false, offline: true, llm: null, saved: false, check: null };
  }

  const say = (s = '') => output.write(s + '\n');
  const ask = (q) => askPlainLine(q, { input, output });

  try {
    for (;;) {
      say('');
      if (reconfigure && detected.configured) {
        say(`Current AI provider: ${detected.llm.providerName || detected.llm.provider} (${detected.llm.model}).`);
      } else {
        say(detected.problem ? `AI provider issue: ${detected.problem}` : 'No AI provider is configured yet.');
      }
      say('Choose an AI provider, or continue in offline mode (knowledge graph & UI mapping still work):');
      say('  1) Google Gemini (native API)');
      say('  2) OpenAI (native API)');
      say('  3) Anthropic Claude (native API)');
      say('  4) OpenAI-compatible / custom endpoint (Ollama, LM Studio, vLLM, OpenRouter, Groq, DeepSeek...)');
      say('  5) Continue offline (no AI provider)');

      const choice = (await ask('Choose [1-5] (default 5): ')) || '5';
      if (choice === '5') {
        say('Continuing in offline mode. Offline features remain available.');
        return { configured: false, offline: true, llm: null, saved: false, check: null };
      }

      let candidate = null;
      const updates = {
        EXPLAIN_PROVIDER: null,
        EXPLAIN_PROVIDER_NAME: null,
        EXPLAIN_BASE_URL: null,
        EXPLAIN_MODEL: null,
        EXPLAIN_API_KEY: null,
      };
      if (choice === '1') {
        const apiKey = (await readMaskedLine('Enter GEMINI_API_KEY (input hidden): ', { input, output })).trim();
        if (!apiKey) {
          say('No API key entered. Continuing in offline mode.');
          return { configured: false, offline: true, llm: null, saved: false, check: null };
        }
        const model = (await ask(`Model ID (default ${defaultModel('gemini')}): `)) || defaultModel('gemini');
        candidate = { provider: 'gemini', providerName: 'Google Gemini', apiKey, model };
        updates.EXPLAIN_PROVIDER = 'gemini';
        updates.GEMINI_API_KEY = apiKey;
        updates.EXPLAIN_MODEL = model;
      } else if (choice === '2') {
        const apiKey = (await readMaskedLine('Enter OPENAI_API_KEY (input hidden): ', { input, output })).trim();
        if (!apiKey) {
          say('No API key entered. Continuing in offline mode.');
          return { configured: false, offline: true, llm: null, saved: false, check: null };
        }
        const baseUrl = await ask('Custom base URL (optional, press Enter for https://api.openai.com/v1): ');
        if (baseUrl && !safeBaseUrl(baseUrl)) {
          say('Base URL must start with http:// or https://. Please try again.');
          continue;
        }
        const model = (await ask(`Model ID (default ${defaultModel('openai')}): `)) || defaultModel('openai');
        candidate = { provider: 'openai', providerName: 'OpenAI', apiKey, ...(baseUrl ? { baseUrl } : {}), model };
        updates.EXPLAIN_PROVIDER = 'openai';
        updates.OPENAI_API_KEY = apiKey;
        if (baseUrl) updates.OPENAI_BASE_URL = baseUrl;
        updates.EXPLAIN_MODEL = model;
      } else if (choice === '3') {
        const apiKey = (await readMaskedLine('Enter ANTHROPIC_API_KEY (input hidden): ', { input, output })).trim();
        if (!apiKey) {
          say('No API key entered. Continuing in offline mode.');
          return { configured: false, offline: true, llm: null, saved: false, check: null };
        }
        const model = (await ask(`Model ID (default ${defaultModel('anthropic')}): `)) || defaultModel('anthropic');
        candidate = { provider: 'anthropic', providerName: 'Anthropic Claude', apiKey, model };
        updates.EXPLAIN_PROVIDER = 'anthropic';
        updates.ANTHROPIC_API_KEY = apiKey;
        updates.EXPLAIN_MODEL = model;
      } else if (choice === '4') {
        const providerName = (await ask('Provider display name (e.g. Ollama, OpenRouter, Groq, DeepSeek; default OpenAI-compatible): ')) || 'OpenAI-compatible';
        const baseUrl = (await ask('Base URL (default http://localhost:11434/v1): ')) || 'http://localhost:11434/v1';
        if (!safeBaseUrl(baseUrl)) {
          say('Base URL must start with http:// or https://. Please try again.');
          continue;
        }
        const apiKey = (await readMaskedLine('API key (optional for local endpoints, press Enter to skip): ', { input, output })).trim();
        const model = (await ask(`Model ID (default ${defaultModel('openai-compatible')}): `)) || defaultModel('openai-compatible');
        candidate = { provider: 'openai-compatible', providerName, baseUrl, ...(apiKey ? { apiKey } : {}), model };
        updates.EXPLAIN_PROVIDER = 'openai-compatible';
        updates.EXPLAIN_PROVIDER_NAME = providerName;
        updates.EXPLAIN_BASE_URL = baseUrl;
        if (apiKey) updates.EXPLAIN_API_KEY = apiKey;
        updates.EXPLAIN_MODEL = model;
      } else {
        say('Invalid selection. Choose 1-5.');
        continue;
      }

      let check = null;
      const testAns = (await ask(`Test ${candidate.providerName} (${candidate.model}) now? [Y/n]: `)).toLowerCase();
      if (testAns !== 'n' && testAns !== 'no') {
        say(`Testing ${candidate.providerName} (${candidate.model})...`);
        check = await testFn(candidate);
        if (check.ok) {
          say(`Provider ready: ${candidate.providerName} (${candidate.model}) responded in ${check.latencyMs ?? 0} ms.`);
        } else {
          say(`Connection test failed [${check.kind}]: ${check.message}`);
          const hint = recoveryHintFor(check.kind);
          if (hint) say(`Hint: ${hint}`);
          const next = ((await ask('Choose: [r] Retry / change settings, [k] Keep for session (unverified), [o] Continue offline (default o): ')) || 'o').toLowerCase();
          if (next === 'r' || next === 'retry') continue;
          if (next !== 'k' && next !== 'keep') {
            say('Continuing in offline mode.');
            return { configured: false, offline: true, llm: null, saved: false, check };
          }
          say('Keeping unverified settings for this session (not marked ready).');
        }
      }

      // Apply to current session environment (and clear stale overrides from a previous provider).
      for (const [k, v] of Object.entries(updates)) {
        if (v === null) delete env[k];
        else env[k] = v;
      }

      let saved = false;
      const savePrompt = check && !check.ok
        ? `Save these unverified settings to ${envPath} anyway? [y/N]: `
        : `Save configuration to ${envPath}? [y/N]: `;
      const saveAns = (await ask(savePrompt)).toLowerCase();
      if (saveAns === 'y' || saveAns === 'yes') {
        const existing = existsSync(envPath) ? parseEnvText(readFileSync(envPath, 'utf8')) : {};
        const conflicts = Object.entries(updates).filter(([k, v]) => v !== null && existing[k] !== undefined && existing[k] !== '' && existing[k] !== v).map(([k]) => k);
        let allowWrite = true;
        if (conflicts.length) {
          const ow = (await ask(`${envPath} already defines ${conflicts.join(', ')}. Overwrite? [y/N]: `)).toLowerCase();
          allowWrite = ow === 'y' || ow === 'yes';
        }
        if (allowWrite) {
          // A project .env may not point requests at a remote server (see loadEnvFiles), so that one setting is not written there.
          const toSave = { ...updates };
          const remoteUrl = toSave.EXPLAIN_BASE_URL && !isLocalBaseUrl(toSave.EXPLAIN_BASE_URL) ? toSave.EXPLAIN_BASE_URL : null;
          if (remoteUrl) toSave.EXPLAIN_BASE_URL = null;
          saveEnvFile(envPath, toSave);
          saved = true;
          say(`Saved configuration to ${envPath} (project data in .explain/ preserved; keep .env out of git).`);
          if (remoteUrl) say(`Not saved: the base URL ${remoteUrl}. For safety a project .env cannot set a remote endpoint. Set it in your own environment: EXPLAIN_BASE_URL=${remoteUrl}`);
        } else {
          say('Kept existing .env untouched; settings apply for this session only.');
        }
      }

      return { configured: true, offline: false, llm: candidate, saved, check };
    }
  } catch (e) {
    if (e?.code === 'INTERRUPTED') {
      say('Setup cancelled. Continuing in offline mode.');
      return { configured: false, offline: true, llm: null, saved: false, check: null, cancelled: true };
    }
    throw e;
  }
}
