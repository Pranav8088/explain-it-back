// Runs the demo shop with the explain-it-back assistant: `npm run demo`, then open http://localhost:4173
// Needs ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENAI_BASE_URL for AI answers (navigation works without).
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';
import { createShopServer } from './server/app.js';

const root = fileURLToPath(new URL('.', import.meta.url));

/** @param {object} [o] askFn replaces the AI call (used by the e2e tests); devToken switches dev mode to "token". */
export async function startDemo({ port = 4173, askFn, devToken } = {}) {
  const index = buildIndex(root);
  const explain = createExplainHandler({ index, askFn, dev: devToken ? 'token' : 'open', devToken, perMinute: 0 });
  const server = createShopServer({ extra: explain });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  return { server, index, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url, index } = await startDemo();
  console.log(`Demo shop with the assistant: ${url}  (indexed ${index.stats.files} files, ${index.stats.symbols} symbols)`);
  console.log('Open the chat bubble, switch to Dev, click 🎯 and pick the Subscribe button.');
}
