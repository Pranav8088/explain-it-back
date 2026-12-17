// Secret redaction for everything sent to an AI provider. One implementation, applied at every exit:
// the index builder, retrieval, bug hunting (code and diffs), single-file explanations, docs, git history,
// graph labels, the server before any model call, and ask() itself as the last gate.
// Browser-safe (no Node imports): the widget's direct mode uses it too.
//
// Rules:
//  - Never add or remove lines: answers cite file:line, so line numbers must stay true.
//  - Idempotent: "[REDACTED]" never matches again.
//  - Bounded patterns only: this runs over arbitrary repository files and must not backtrack badly.
//  - Prefer precision: hiding normal code (a variable called `token`) makes explanations wrong.

export const REDACTED = '[REDACTED]';

// PEM private keys (RSA, EC, OPENSSH, PGP ... BLOCK), also inside one-line strings with "\n" escapes.
// The body is replaced line by line; a block cut off before its END line is redacted to the end of the text.
const PEM = /-----BEGIN ((?:[A-Z0-9]{1,20} ){0,4})PRIVATE KEY( BLOCK)?-----([\s\S]*?)(-----END \1PRIVATE KEY\2-----|$)/g;

// Secret-shaped strings are found at a word boundary, or right after a JSON-style escape (\n, \r, \t) that was not unescaped: "\nsk-ant-..." is still a key.

// Credentials inside connection strings: scheme://user:password@host
// The password may itself contain "@" or ":" ("app:p@ss@db"): it runs to the LAST "@" before the host.
const DSN = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:@/'"`<>]{0,128}):([^\s/'"`<>]{1,256})@(?=[^\s@/'"`<>])/gi;
const JWT = /(?:\b|(?<=\\[nrt]))eyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,2000}/g;
const AUTH_HEADER = /(?:\b|(?<=\\[nrt]))(Bearer|Basic|Token)([ \t]{1,4})([A-Za-z0-9\-._~+/]{16,2000}=*)/g;
// HTTP headers that carry credentials, whatever their value looks like (a short session id is still a credential).
const COOKIE_HEADER = /(?:\b|(?<=\\[nrt]))((?:Set-)?Cookie)([ \t]{0,4}:[ \t]{0,4})([^\r\n]{1,4000})/gi;
// A cookie held in code or JSON: headers["cookie"] = "sid=...", {"set-cookie": "..."}.
const COOKIE_KV = /((?:\b|(?<=\\[nrt]))(?:set-)?cookie["']?\]?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{3,4000})\2/gi;
const CRED_HEADER = /(?:\b|(?<=\\[nrt]))(Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|X-Access-Token|X-Csrf-Token|X-Xsrf-Token)([ \t]{0,4}:[ \t]{0,4})([^\r\n]{3,1000})/gi;
const AZURE = /(?:\b|(?<=\\[nrt]))(AccountKey|SharedAccessKey|AccessKey)=([A-Za-z0-9+/]{20,200}={0,2})/g;
const URL_SIGNATURE = /([?&](?:sig|signature|X-Amz-Signature|token|access_token|api_key|apikey|key)=)([A-Za-z0-9%+/=._-]{16,1000})/gi;

// Credentials recognisable by their own shape, wherever they appear.
const PREFIXED = [
  /(?:\b|(?<=\\[nrt]))sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,300}/g, // Anthropic, OpenAI
  /(?:\b|(?<=\\[nrt]))(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,200}/g, // Stripe secret / restricted keys
  /(?:\b|(?<=\\[nrt]))(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /(?:\b|(?<=\\[nrt]))gh[pousr]_[A-Za-z0-9]{30,255}\b/g, // GitHub tokens
  /(?:\b|(?<=\\[nrt]))github_pat_[A-Za-z0-9_]{40,255}\b/g,
  /(?:\b|(?<=\\[nrt]))glpat-[A-Za-z0-9_-]{20,100}/g, // GitLab
  /(?:\b|(?<=\\[nrt]))xox[abposr]-[A-Za-z0-9-]{10,300}/g, // Slack
  /(?:\b|(?<=\\[nrt]))AIza[0-9A-Za-z_-]{35}\b/g, // Google API keys
  /(?:\b|(?<=\\[nrt]))AQ\.[0-9A-Za-z_-]{30,}/g, // Google API keys, newer format
  /(?:\b|(?<=\\[nrt]))npm_[A-Za-z0-9]{36}\b/g, // npm
  /(?:\b|(?<=\\[nrt]))pypi-[A-Za-z0-9_-]{50,300}/g, // PyPI
  /(?:\b|(?<=\\[nrt]))hf_[A-Za-z0-9]{30,100}\b/g, // Hugging Face
  /(?:\b|(?<=\\[nrt]))https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{8,}/g, // Slack incoming webhooks
  /(?:\b|(?<=\\[nrt]))SG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,100}/g, // SendGrid
];

// A whole line of base64 (a key body seen without its BEGIN line, e.g. in a diff hunk).
const BASE64_LINE = /^([+\- ]?[ \t]{0,40})([A-Za-z0-9+/]{60,4000}={0,2})[ \t]*$/gm;

// key = "value" / key: 'value' / "key": "value" / key => `value`, when the key names a secret.
const QUOTED_KV = /([A-Za-z_$][\w$.-]{0,80})(["']?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{4,500}?)\3/g;
// key=value / key: value on its own line (.env, YAML, INI, shell), when the key names a secret.
const BARE_KV = /^([ \t]{0,40}(?:export[ \t]+)?)([A-Za-z_][\w.-]{0,80})([ \t]{0,10}[:=][ \t]{0,10})([^\s'"`#]{4,500})[ \t]*$/gm;

// key=value in the middle of a line (a pasted log line, a command, a query string): `password=hunter2 user=ana`.
const INLINE_KV = /(?<![\w.-])([A-Za-z_][\w.-]{0,60})(=)([^\s&;,'"`<>\\]{6,300})/g;

// A secret-named key followed by : or = and a value, anywhere in a line (log lines, error messages: `login failed for ana, password: Tr0ub4dor3`).
// Only values that look like literals are masked (see bareSecretValue): prose such as "password: required" or "token: the user token" is left alone.
const SPACED_KV = /(?<![\w.-])([A-Za-z_][\w.-]{0,60})([ \t]{0,10}[:=][ \t]{0,10})([^\s&;,'"`<>\\()[\]{}]{4,300})/g;

const SECRET_WORDS = new Set(['password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'apikey', 'credential', 'credentials', 'dsn']);
const SECRET_PAIRS = [['api', 'key'], ['access', 'key'], ['private', 'key'], ['secret', 'key'], ['signing', 'key'], ['encryption', 'key'], ['client', 'secret'], ['auth', 'key'], ['master', 'key'], ['account', 'key']];

// Names that describe a secret rather than hold one: TOKEN_HEADER, passwordField, tokenUrl, TOKEN_TYPE.
const ABOUT_WORDS = new Set(['header', 'headers', 'field', 'fields', 'label', 'labels', 'name', 'names', 'type', 'types', 'url', 'uri', 'path', 'endpoint', 'param', 'params', 'input', 'selector', 'placeholder', 'hint', 'prompt', 'prefix', 'pattern', 'regex', 'length', 'min', 'max', 'env', 'var', 'column', 'id', 'policy', 'rules', 'message', 'error', 'expiry', 'expires', 'ttl', 'route', 'cookie']);

/** Does a variable/config name refer to a secret? Word-based, so `tokenizer` or `tokens` do not count. */
// Field names the developer declared sensitive (EXPLAIN_SENSITIVE_FIELDS, or the server's `sensitiveFields` option), e.g. ssn, customer_pin.
const CUSTOM_NAMES = new Set();
const squash = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, '');
/** Adds (or with `replace`, replaces) developer-declared sensitive field names. Matching ignores case and separators: `customer_pin` also covers `customerPin`. */
export function registerSensitiveNames(names, { replace = false } = {}) {
  if (replace) CUSTOM_NAMES.clear();
  for (const n of names || []) { const s = squash(n); if (s.length >= 2) CUSTOM_NAMES.add(s); }
  return CUSTOM_NAMES.size;
}

/** The developer-declared sensitive names, squashed: sent to the engine so it redacts exactly what this process would. */
export const sensitiveNames = () => [...CUSTOM_NAMES];

export function isSecretName(name) {
  if (CUSTOM_NAMES.size && CUSTOM_NAMES.has(squash(name))) return true;
  const words = String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => ABOUT_WORDS.has(w))) return false;
  if (words.some((w) => SECRET_WORDS.has(w))) return true;
  return SECRET_PAIRS.some(([a, b]) => words.some((w, i) => w === a && words[i + 1] === b));
}

/** A literal value that could be a credential (not a template, a URL, a placeholder or a code reference). */
function secretValue(v) {
  if (v.includes(REDACTED) || /\$\{|\{\{|<%|%\(/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false;
  if (/^(?:process\.env|os\.environ|env\(|getenv|config\.|settings\.|self\.|this\.)/.test(v)) return false;
  if (/^(?:x{3,}|\*{3,}|changeme|change_me|your[-_].*|<.*>|\.\.\.|placeholder|example|redacted|none|null|undefined|true|false)$/i.test(v)) return false;
  return true;
}
const TYPE_WORDS = new Set(['string', 'number', 'boolean', 'object', 'any', 'unknown', 'undefined', 'required', 'optional', 'password', 'secret', 'token', 'true', 'false', 'null', 'none']);
/** On a config-style line (YAML, INI, .env: no trailing , or ;) a plain word after a secret name is a literal: `password: postgres`. */
function configLiteral(v, key) {
  if (/[;,]$/.test(v) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(v) || /^[A-Z][A-Z0-9_]*$/.test(v)) return false;
  return !TYPE_WORDS.has(v.toLowerCase()) && squash(v) !== squash(key);
}
/** An unquoted value that looks like a literal, not like code (`req.body.password`, `getToken()`, `string;`). */
function bareSecretValue(v) {
  if (!secretValue(v)) return false;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(.*\))?[;,]?$/.test(v) && !/\d/.test(v)) return false; // identifiers, calls
  if (/^[A-Z][A-Z0-9_]*$/.test(v)) return false; // another env var name
  return true;
}

/**
 * SPACED_KV over a text. A match whose key is not secret does not consume its value: scanning resumes right after the key,
 * so `key = password: x` still finds `password: x`.
 */
function redactSpaced(text, hit) {
  SPACED_KV.lastIndex = 0;
  let out = '';
  let last = 0;
  let m;
  while ((m = SPACED_KV.exec(text))) {
    const [all, key, sep, value] = m;
    if (isSecretName(key) && bareSecretValue(value)) {
      out += `${text.slice(last, m.index)}${key}${sep}${hit(REDACTED)}`;
      last = m.index + all.length;
    } else SPACED_KV.lastIndex = m.index + key.length;
  }
  return out + text.slice(last);
}

/**
 * @param {string} text
 * @returns {{text: string, count: number}} the redacted text and how many secrets were removed
 */
export function redactSecrets(text) {
  let count = 0;
  let out = String(text ?? '');
  const hit = (s) => { count++; return s; };
  out = out.replace(PEM, (m, kind, block, body, end) => hit(`-----BEGIN ${kind}PRIVATE KEY${block || ''}-----${body.replace(/[^\r\n]+/g, REDACTED)}${end}`));
  out = out.replace(DSN, (m, scheme, user, pass) => (pass === REDACTED ? m : hit(`${scheme}${user}:${REDACTED}@`)));
  out = out.replace(JWT, () => hit(REDACTED));
  out = out.replace(COOKIE_HEADER, (m, name, sep, value) => (value.includes(REDACTED) && !/=[^\s;=]{1,}/.test(value.replace(/=\[REDACTED\]/g, '')) ? m : hit(`${name}${sep}${value.replace(/(^|;\s*)([^=;\s]{1,100})=([^;]*)/g, (mm, lead, k, v) => (v === REDACTED ? mm : `${lead}${k}=${REDACTED}`))}`)));
  out = out.replace(COOKIE_KV, (m, lead, q, value) => (value === REDACTED || /\$\{|\{\{/.test(value) ? m : hit(`${lead}${q}${REDACTED}${q}`)));
  out = out.replace(CRED_HEADER, (m, name, sep, value) => (value.trim() === REDACTED || /^(Bearer|Basic|Token)\s+\[REDACTED\]$/.test(value.trim()) || /\$\{|\{\{|<%|^[A-Za-z_$][\w.$]*\(.*\)[;,]?$/.test(value.trim()) ? m : hit(`${name}${sep}${REDACTED}`)));
  out = out.replace(AUTH_HEADER, (m, kind, space) => hit(`${kind}${space}${REDACTED}`));
  out = out.replace(AZURE, (m, key) => hit(`${key}=${REDACTED}`));
  out = out.replace(URL_SIGNATURE, (m, key) => hit(`${key}${REDACTED}`));
  for (const re of PREFIXED) out = out.replace(re, () => hit(REDACTED));
  out = out.replace(QUOTED_KV, (m, key, sep, q, value) => (isSecretName(key) && secretValue(value) ? hit(`${key}${sep}${q}${REDACTED}${q}`) : m));
  out = out.replace(INLINE_KV, (m, key, sep, value) => (isSecretName(key) && bareSecretValue(value) ? hit(`${key}${sep}${REDACTED}`) : m));
  out = out.replace(BARE_KV, (m, lead, key, sep, value) => (isSecretName(key) && (bareSecretValue(value) || (secretValue(value) && configLiteral(value, key))) ? hit(`${lead}${key}${sep}${REDACTED}`) : m));
  out = redactSpaced(out, hit);
  if (CUSTOM_NAMES.size) {
    // Declared sensitive: masked whatever the value's length or shape.
    const declared = (k) => CUSTOM_NAMES.has(squash(k));
    out = out.replace(/([A-Za-z_$][\w$.-]{0,80})("?'?[ \t]{0,10}(?:=>|:=|[:=])[ \t]{0,10})(["'`])([^"'`\r\n]{1,500}?)\3/g, (m, key, sep, q, value) => (declared(key) && value !== REDACTED ? hit(`${key}${sep}${q}${REDACTED}${q}`) : m));
    out = out.replace(/^([ \t]{0,40}(?:export[ \t]+)?)([A-Za-z_][\w.-]{0,80})([ \t]{0,10}[:=][ \t]{0,10})([^\r\n#"'`]{1,500}?)[ \t]*$/gm, (m, lead, key, sep, value) => (declared(key) && value !== REDACTED ? hit(`${lead}${key}${sep}${REDACTED}`) : m));
    out = out.replace(/(["'])([A-Za-z_$][\w$.-]{0,80})\1([ \t]{0,10}:[ \t]{0,10})(-?\d[\d.]{0,40})\b/g, (m, q, key, sep) => (declared(key) ? hit(`${q}${key}${q}${sep}"${REDACTED}"`) : m));
  }
  out = out.replace(BASE64_LINE, (m, lead) => hit(`${lead}${REDACTED}`));
  return { text: out, count };
}

/** Redacted text. */
export const redact = (text) => redactSecrets(text).text;

/**
 * A unified diff. Besides the lines themselves, git repeats a source line after each hunk header
 * ("@@ -3 +3 @@ <line>") as context; that copy is redacted as a line of its own.
 */
export const redactDiff = (diff) => redact(String(diff ?? '').replace(/^(@@ [^@\n]{1,200} @@ ?)(.*)$/gm, (m, head, context) => head + redact(context)));

/** True if the text contains something redactSecrets would remove. */
export const containsSecret = (text) => redactSecrets(text).count > 0;

/** Redacts a model request ({system, messages, ...}) right before it leaves the process. */
export function redactPrompt(request) {
  return {
    ...request,
    system: typeof request.system === 'string' ? redact(request.system) : request.system,
    messages: Array.isArray(request.messages)
      ? request.messages.map((m) => (m && typeof m.content === 'string' ? { ...m, content: redact(m.content) } : m))
      : request.messages,
  };
}
