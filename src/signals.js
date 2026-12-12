// Fast, deterministic bug "signals": patterns that are often real bugs. No AI involved.
// They are leads, not verdicts: the bug-hunting prompt asks the model to confirm or dismiss each one.
import { escapeTags } from './escape.js';

export const SIGNALS = [
  { id: 'empty-catch', severity: 'medium', title: 'Error is caught and silently ignored', re: /catch\s*(\([^)]*\))?\s*\{\s*\}|except[^:\n]*:\s*(#.*)?\n\s*pass\b|rescue\s*(=>\s*\w+)?\s*\n\s*end\b/ },
  { id: 'bare-except', severity: 'medium', title: 'Bare `except:` also catches KeyboardInterrupt/SystemExit and hides bugs', re: /^\s*except\s*:/m },
  { id: 'sql-concat', severity: 'high', title: 'SQL built from strings: possible SQL injection', re: /\b(SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*?(['"`]\s*\+\s*\w|\$\{[^}]+\}|%s['"]\s*%|\{\w+\})|f["'][^"'\n]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^"'\n]*\{/i },
  { id: 'html-injection', severity: 'high', title: 'Raw HTML insertion: possible XSS if any part comes from users', re: /\.innerHTML\s*[+]?=|\.outerHTML\s*=|dangerouslySetInnerHTML|v-html\s*=|document\.write\(|\|\s*safe\b|mark_safe\(|html_safe\b|\{\{\{/ },
  { id: 'code-exec', severity: 'high', title: 'Dynamic code/shell execution: possible command or code injection', re: /\beval\(|new Function\(|\bexec\(\s*[^)]*[`+$]|child_process|execSync\(\s*`|os\.system\(|subprocess\.\w+\([^)]*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec|\bsystem\(\s*["'`][^"'`]*(\$|#\{)/ },
  { id: 'tls-off', severity: 'high', title: 'TLS certificate checks are turned off', re: /verify\s*=\s*False|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED|CERT_NONE|ServerCertificateValidationCallback\s*=.*true/ },
  { id: 'weak-random', severity: 'high', title: 'Math.random()/random used for something secret (token, password, id)', re: /(token|secret|password|passwd|otp|nonce|salt|session|api_?key)\w*\s*[:=][^;\n]*(Math\.random\(|\brandom\.(random|randint|choice)\()/i },
  { id: 'jwt-unverified', severity: 'high', title: 'JWT read without verifying its signature', re: /jwt\.decode\([^)]*(verify\s*=\s*False|verify_signature['"]?\s*:\s*False|algorithms\s*=\s*\[\s*['"]none)|\.decode\([^)]*complete\s*:\s*true/i },
  { id: 'secret-logged', severity: 'medium', title: 'A secret may be written to logs', re: /(console\.(log|info|debug|warn|error)|print|logger?\.\w+|log\.\w+|System\.out\.println|fmt\.Print\w*)\([^)\n]*\b(password|passwd|secret|token|api_?key|authorization)\b/i },
  { id: 'mutable-default', severity: 'medium', title: 'Mutable default argument is shared between calls (Python)', re: /def\s+\w+\([^)]*=\s*(\[\]|\{\}|set\(\)|dict\(\)|list\(\))/ },
  { id: 'secret-compare', severity: 'low', title: 'Secret compared with == (not constant-time)', re: /\b(password|token|secret|signature|hmac|api_?key)\w*\s*(===?|!==?)\s*\w|\b\w+\s*(===?|!==?)\s*\w*(password|token|secret|signature|hmac)\b/i },
  { id: 'todo', severity: 'low', title: 'Known unfinished work (TODO/FIXME/HACK)', re: /\b(TODO|FIXME|HACK|XXX|BUG)\b[:(\s]/ },
  { id: 'float-money', severity: 'medium', title: 'Money handled as floating point (rounding errors)', re: /\b(price|amount|total|cost|balance|fee|tax)\w*\s*[:=][^;\n]*(parseFloat\(|\bfloat\(|toFixed\(|\* ?0\.\d)/i },
  { id: 'no-await-loop', severity: 'low', title: '`await` inside a loop runs requests one by one (slow); also check partial failure', re: /for\s*\([^)]*\)\s*\{[^}]*\bawait\b|for\s+\w+\s+in\s+[^:]+:\s*\n\s+await\b/ },
];

/**
 * Scans code for signals.
 * @param {{file:string, line:number, code:string}[]} chunks  code with the file line where it starts
 * @param {{onlyLines?: Map<string, Set<number>>}} [o]  restrict to these lines per file (e.g. changed lines)
 */
export function scanSignals(chunks, { onlyLines } = {}) {
  const out = [];
  const seen = new Set();
  for (const { file, line: start, code } of chunks) {
    const lines = code.split('\n');
    for (const sig of SIGNALS) {
      // Multi-line patterns are tested on a sliding window of 3 lines.
      for (let i = 0; i < lines.length; i++) {
        const window = lines.slice(i, i + 3).join('\n');
        if (!sig.re.test(lines[i]) && !(sig.re.test(window) && !sig.re.test(lines.slice(i + 1, i + 3).join('\n')))) continue;
        const at = start + i;
        if (onlyLines && !onlyLines.get(file)?.has(at)) continue;
        const key = `${file}:${at}:${sig.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: sig.id, severity: sig.severity, title: sig.title, file, line: at, code: lines[i].trim().slice(0, 160) });
      }
    }
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 40);
}

export function formatSignals(signals) {
  if (!signals.length) return '';
  return '<static_signals note="pattern matches, not verdicts: confirm or dismiss each">\n' + escapeTags(signals.map((s) => `${s.file}:${s.line} [${s.severity}] ${s.id}: ${s.title}\n    ${s.code}`).join('\n')) + '\n</static_signals>';
}
