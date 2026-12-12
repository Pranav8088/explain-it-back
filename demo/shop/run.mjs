// Runs the demo shop with the explain-it-back assistant: `npm run demo`, then open http://localhost:4173
// Needs ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL for AI answers (navigation works without).
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { KnowledgeEngine, openKnowledge } from '../../src/knowledge/index.js';
import { createHashEmbedder } from '../../src/knowledge/embed.js';
import { createShopServer } from './server/app.js';

const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * @param {object} [o] askFn replaces the AI call (used by the e2e tests); devToken switches dev mode to "token";
 *                     knowledge: false uses only the JSON index (the knowledge graph needs Node >= 22.5).
 */
export async function startDemo({ port = 4173, askFn, devToken, knowledge = KnowledgeEngine.available() } = {}) {
  const index = buildIndex(root);
  let engine = null;
  if (knowledge) {
    // In memory: the demo leaves nothing on disk. A real install keeps .explain/knowledge.db and memory.db.
    engine = openKnowledge({ codePath: ':memory:', memoryPath: ':memory:', root, embedder: createHashEmbedder() });
    await engine.build({ graph: false });
  }
  const explain = createExplainHandler({ index, knowledge: engine || false, askFn, dev: devToken ? 'token' : 'open', devToken, perMinute: 0 });
  const server = createShopServer({ extra: explain });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  server.on('close', () => engine?.close());
  return { server, index, engine, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url, index, engine } = await startDemo();
  console.log(`Demo shop with the assistant: ${url}  (indexed ${index.stats.files} files, ${index.stats.symbols} symbols${engine ? `; knowledge graph: ${engine.code.counts().entities} entities` : ''})`);
  console.log('Open the chat bubble, switch to Dev, click 🎯 and pick the Subscribe button.');
}
