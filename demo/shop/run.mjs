// Runs the demo shop with the explain-it-back assistant: `npm run demo`, then open http://localhost:4173
// Needs ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL for AI answers (navigation, Screen map, and Record click work without).
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { KnowledgeEngine, openKnowledge } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { detectProviders, loadEnvFiles, providerReadiness, runProviderOnboarding } from '../../src/provider.js';
import { createShopServer } from './server/app.js';
import { instrument } from '../../src/trace/instrument.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(root, '../..');

/**
 * @param {object} [o] trace: true serves the frontend JS instrumented, so a recorded click shows its handlers.
 *                     askFn replaces the AI call (used by the e2e tests); devToken switches access to "token";
 *                     knowledge: false uses only the JSON index (the knowledge graph needs Node >= 22.5).
 */
export async function startDemo({ port = 4173, askFn, devToken, knowledge = KnowledgeEngine.available(), llm, liveCheck, trace = false } = {}) {
  const index = buildIndex(root);
  let engine = null;
  if (knowledge) {
    // In memory: the demo leaves nothing on disk. A real install keeps .explain/knowledge.db and memory.db.
    engine = openKnowledge({ codePath: ':memory:', memoryPath: ':memory:', root, embedder: createHashEmbedder() });
    await engine.build({ graph: false });
  }
  const explain = createExplainHandler({
    index,
    root,
    knowledge: engine || false,
    askFn,
    dev: devToken ? 'token' : 'open',
    devToken,
    perMinute: 0,
    ...(llm !== undefined ? { llm } : {}),
    ...(liveCheck !== undefined ? { liveCheck } : {}),
  });
  const transform = trace ? (rel, text) => instrument(text, rel).code : undefined;
  const server = createShopServer({ extra: explain, transform });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  server.on('close', () => engine?.close());
  return { server, index, engine, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFiles([process.cwd(), root, repoRoot]);
  const onboarding = await runProviderOnboarding({ envPath: join(process.cwd(), '.env') });
  const detected = detectProviders();
  const readiness = providerReadiness(detected.llm, { problem: detected.problem, liveCheck: onboarding.check || null });
  const { url, index, engine } = await startDemo({ liveCheck: onboarding.check || null });
  console.log(`\nDemo shop with the assistant: ${url}  (indexed ${index.stats.files} files, ${index.stats.symbols} symbols${engine ? `; knowledge graph: ${engine.code.counts().entities} entities` : ''})`);
  if (readiness.status === 'ready') {
    console.log(`AI provider: READY (${readiness.providerName || readiness.provider} / ${readiness.model})`);
  } else if (readiness.configured) {
    console.log(`AI provider: CONFIGURED (${readiness.providerName || readiness.provider} / ${readiness.model}; not yet tested)`);
  } else {
    console.log(`AI provider: ${readiness.status.toUpperCase()} — ${readiness.message}`);
    console.log('Offline features active: page navigation, Map this screen, Record a click, and knowledge reports.');
  }
  console.log('Open the chat bubble, switch to Dev, click 🎯 and pick the Subscribe button.');
}
