// TEST FIXTURE, not product code: a tiny sign-in app ("Harbor") used by test/e2e/login.e2e.mjs to exercise the click investigation.
// By hand: `node test/fixtures/login-app/run.mjs`, then open http://127.0.0.1:4174
// `trace: true` serves the page's JavaScript instrumented, so a recorded click shows its functions.
// For the backend side too, see traced.mjs.
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../../../src/indexer/build.js';
import { createExplainHandler } from '../../../server/explain-server.js';
import { instrument } from '../../../src/trace/instrument.js';
import { createLoginServer } from './server/app.js';

const root = fileURLToPath(new URL('.', import.meta.url));

export async function startLoginDemo({ port = 4174, askFn, trace = false, llm, devToken } = {}) {
  const index = buildIndex(root, { git: false });
  const explain = createExplainHandler({ index, root, knowledge: false, askFn, dev: devToken ? 'token' : 'open', devToken, perMinute: 0, ...(llm !== undefined ? { llm } : {}) });
  const transform = trace ? (rel, text) => instrument(text, rel).code : undefined;
  const server = createLoginServer({ extra: explain, transform });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  server.on('close', () => explain.close?.());
  return { server, index, explain, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startLoginDemo({ port: Number(process.env.PORT) || 4174, trace: true });
  console.log(`LISTENING ${url}`);
  console.log('Open it, click the chat bubble, press the record button, then click "Log in" with demo@example.com / correct-horse.');
}
