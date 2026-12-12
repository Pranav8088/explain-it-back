// node --test reporter for GitHub Actions: every failing test becomes an ::error annotation (file, line, name,
// message), which GitHub shows on the commit and exposes through its public API. Used by .github/workflows/ci.yml.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

export default async function* githubReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:fail') continue;
    const d = event.data;
    const err = d.details?.error;
    if (err?.failureType === 'subtestsFailed') continue; // the failing subtest is reported itself
    const message = [err?.cause?.message || err?.message || String(err || 'failed'), err?.cause?.stack?.split('\n').slice(1, 4).join('\n')].filter(Boolean).join('\n').slice(0, 4000);
    let file = d.file || '';
    try { if (file.startsWith('file:')) file = fileURLToPath(file); file = relative(process.cwd(), file).split('\\').join('/'); } catch { /* keep */ }
    yield `::error file=${prop(file)},line=${d.line || 1},title=${prop(String(d.name).slice(0, 200))}::${data(message)}\n`;
  }
}
