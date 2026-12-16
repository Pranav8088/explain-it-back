// Evaluation of the knowledge engine: retrieval precision/recall, flow-stage coverage, relationship labelling,
// citation validation, and build performance (full vs incremental).  Run: npm run eval:knowledge   (writes the report to
// docs/architecture/knowledge-engine-eval.md with --write).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openKnowledge, KnowledgeEngine } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { labelOf } from '../../src/knowledge/provenance.js';
import { validateAnswer } from '../../src/knowledge/validate.js';
import { EDGE_LABELS, LOGIN_APP, QUERIES } from './fixtures.mjs';

if (!KnowledgeEngine.available()) { console.log('eval skipped: needs Node >= 22.5'); process.exit(0); }
const SHOP = fileURLToPath(new URL('../../demo/shop/', import.meta.url));

function write(files) {
  const d = mkdtempSync(join(tmpdir(), 'eib-eval-'));
  for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), t); }
  return d;
}
async function open(root) {
  const e = openKnowledge({ dir: join(root, '.explain'), root, embedder: createHashEmbedder() });
  const stats = await e.build({ graph: false, git: false });
  return { e, stats };
}
const shopRoot = mkdtempSync(join(tmpdir(), 'eib-eval-'));
cpSync(SHOP, shopRoot, { recursive: true, filter: (s) => !/[\\/]\.explain([\\/]|$)/.test(s) });
const repos = { shop: await open(shopRoot), login: await open(write(LOGIN_APP)) };

const rows = [];
let tp = 0; let fp = 0; let fn = 0; let forbidHits = 0;
let stageTotal = 0; let stageRight = 0; let stageOverstated = 0;
for (const q of QUERIES) {
  const { e } = repos[q.repo];
  const pkg = e.retrieve({ question: q.question, element: q.element });
  const got = pkg.items.map((i) => i.qname);
  const hit = q.expect.filter((x) => got.includes(x));
  const relevant = got.filter((x) => q.expect.includes(x)).length;
  const forbidden = got.filter((x) => q.forbid.includes(x));
  tp += hit.length; fn += q.expect.length - hit.length; fp += forbidden.length; forbidHits += forbidden.length;
  const precision = got.length ? relevant / got.length : q.unanswerable ? 1 : 0;
  let stages = '';
  if (q.stages) {
    const ranks = { verified: 3, inferred: 2, unresolved: 1, missing: 0, not_detected: 0, not_applicable: -1 };
    for (const [stage, want] of Object.entries(q.stages)) {
      const s = pkg.coverage?.stages.find((x) => x.stage === stage)?.status;
      stageTotal++;
      if (s === want) stageRight++;
      if (ranks[s] > ranks[want]) stageOverstated++;
    }
    stages = pkg.coverage.stages.filter((s) => s.status !== 'not_applicable').map((s) => `${s.stage}:${s.status}`).join(' ');
  }
  rows.push({ repo: q.repo, question: q.question, recall: q.expect.length ? hit.length / q.expect.length : 1, precision, items: got.length, missed: q.expect.filter((x) => !got.includes(x)), forbidden, unanswerable: q.unanswerable ? (got.length === 0 ? 'no evidence (correct)' : `FABRICATED ${got.length} items`) : '', stages, tokens: pkg.tokens.used });
}

// Relationship labels: never overstated.
const edgeRows = [];
for (const x of EDGE_LABELS) {
  const { e } = repos[x.repo];
  const edge = e.code.edgesFrom(x.from, [x.type]).find((r) => r.target_name === x.name);
  const label = edge ? labelOf(edge.provenance, edge.status) : 'missing';
  edgeRows.push({ ...x, got: label, provenance: edge?.provenance, ok: label === x.want });
}
const amb = repos.login.e.code.counts();

// Citation validation: answers with known-real and known-invented citations.
let citeTotal = 0; let citeCorrect = 0;
const pkg = repos.login.e.retrieve({ question: 'How does login work?' });
const real = pkg.items.slice(0, 4).map((i) => `${i.file}:${i.start}`);
const fake = ['server/services/authService.js:400', 'server/secret/backdoor.js:3', 'web/login.js:9999', '[E99]'];
for (const c of real) { citeTotal++; if (validateAnswer(pkg, `See \`${c}\`.`, repos.login.e.code).status === 'valid') citeCorrect++; }
for (const c of fake) { citeTotal++; if (validateAnswer(pkg, `See \`${c}\`.`, repos.login.e.code).status !== 'valid') citeCorrect++; }

// Performance: synthetic repository, full build then 1% changed.
const N = Number(process.env.EVAL_FILES || 3000);
const big = {};
for (let i = 0; i < N; i++) big[`m${i % 60}/f${i}.js`] = `import { f${(i + 1) % N} } from '../m${((i + 1) % N) % 60}/f${(i + 1) % N}.js';\nexport function f${i}(x) {\n  return f${(i + 1) % N}(x + ${i});\n}\nexport function g${i}(y) {\n  const q = 'SELECT * FROM t${i % 10} WHERE id = ?';\n  return [q, y];\n}\n`;
const bigRoot = write(big);
let t = Date.now();
const { e: be, stats: bs } = await open(bigRoot);
const fullMs = Date.now() - t;
for (let i = 0; i < N; i += 100) { const p = join(bigRoot, `m${i % 60}/f${i}.js`); writeFileSync(p, readFileSync(p, 'utf8').replace(`x + ${i}`, `x + ${i} + 1`)); }
t = Date.now();
const inc = await be.build({ graph: false, git: false });
const incMs = Date.now() - t;
t = Date.now();
const q = be.retrieve({ question: 'what does f42 call?' });
const queryMs = Date.now() - t;

const recall = tp / (tp + fn);
const precision = tp / (tp + fp || 1);
const report = `# Knowledge engine: evaluation

Generated by \`npm run eval:knowledge -- --write\` on Node ${process.versions.node}, ${new Date().toISOString().slice(0, 10)}. Deterministic: local
hashing embedder, no network, no API key. Labelled queries and repositories: \`test/eval/fixtures.mjs\`.

## Retrieval (entities a correct answer needs)

| Metric | Value |
|---|---|
| Recall (expected entities retrieved) | **${(recall * 100).toFixed(1)}%** (${tp}/${tp + fn}) |
| Precision vs. labelled distractors (forbidden entities retrieved) | **${(precision * 100).toFixed(1)}%** (${forbidHits} distractor hits) |
| Unanswerable question | ${rows.find((r) => r.unanswerable).unanswerable} |

| Repo | Question | Recall | Items | Missed | Distractors | Tokens |
|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.repo} | ${r.question} | ${(r.recall * 100).toFixed(0)}% | ${r.items} | ${r.missed.join(', ') || '—'} | ${r.forbidden.join(', ') || '—'} | ${r.tokens} |`).join('\n')}

"Precision vs. distractors" counts only entities labelled as wrong for the question (an unrelated feature sharing
the same layers). Items that are neither expected nor forbidden (e.g. helpers on the path) are context, not errors.

## Flow coverage (stage status vs. ground truth)

| Metric | Value |
|---|---|
| Stages labelled correctly | **${stageRight}/${stageTotal}** |
| Stages overstated (e.g. "verified" where only "inferred" is justified) | **${stageOverstated}** |

${rows.filter((r) => r.stages).map((r) => `- ${r.repo} — ${r.question}: ${r.stages}`).join('\n')}

## Relationship labels (must never be overstated)

| From | Type | Target | Expected | Got | Provenance |
|---|---|---|---|---|---|
${edgeRows.map((x) => `| ${x.from.replace(/^sym:/, '')} | ${x.type} | ${x.name} | ${x.want} | ${x.ok ? '' : '**'}${x.got}${x.ok ? '' : '**'} | ${x.provenance} |`).join('\n')}

Login app graph: ${amb.edges} relationships, ${amb.ambiguous} ambiguous (the decoy \`authenticate\` definitions are reported, never picked), ${amb.unresolved} unresolved.

## Citation validation

${citeCorrect}/${citeTotal} citations classified correctly (${real.length} real locations accepted, ${fake.length} invented ones — a line past the end of a
file, a file that does not exist, a line far outside the evidence, a non-existent evidence id — rejected).

## Build performance (synthetic repository, ${N} files)

| | Time | Files processed | Embeddings computed |
|---|---|---|---|
| Full build | ${(fullMs / 1000).toFixed(1)} s | ${bs.files.indexed} | ${bs.embeddings.computed} |
| Incremental, ${inc.files.changed} files changed | ${(incMs / 1000).toFixed(1)} s | ${inc.files.changed} | ${inc.embeddings.computed} |
| One retrieval | ${queryMs} ms | ${q.items.length} items | |

Graph: ${bs.entities} entities, ${bs.edges} relationships. Incremental work is proportional to what changed:
unchanged files cost a \`stat\`, and unchanged content is never re-embedded.
`;
console.log(report);
if (process.argv.includes('--write')) writeFileSync(fileURLToPath(new URL('../../docs/architecture/knowledge-engine-eval.md', import.meta.url)), report);
for (const r of Object.values(repos)) r.e.close();
be.close();
// Gate: the eval fails if the engine overstates certainty or fabricates evidence.
const failures = [];
if (stageOverstated) failures.push(`${stageOverstated} flow stages overstated`);
// Overstated = a stronger label than the truth (inferred shown as verified, unresolved shown as inferred...).
// Weaker or missing is a recall problem, reported in the table, not a trust problem.
const strength = { verified: 3, inferred: 2, unresolved: 1, missing: 0 };
if (edgeRows.some((x) => strength[x.got] > strength[x.want])) failures.push('a relationship label was overstated');
if (rows.find((r) => r.unanswerable)?.items) failures.push('evidence fabricated for an unanswerable question');
if (citeCorrect !== citeTotal) failures.push('citation validation misclassified a citation');
if (failures.length) { console.error('EVAL FAILED: ' + failures.join('; ')); process.exit(1); }
