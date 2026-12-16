// TEST FIXTURE. Same as run.mjs, started with the tracing preload so the BACKEND is recorded too:
//   node --import ./src/trace/register.js test/fixtures/login-app/traced.mjs   (with EXPLAIN_TRACE_ROOT and EXPLAIN_TRACE_SINK set; see test/e2e/login.e2e.mjs)
import { startLoginDemo } from './run.mjs';

const port = Number(process.env.PORT) || 4174;
const askFn = process.env.EXPLAIN_DEMO_FAKE_AI ? async () => '**Simple explanation**\nA recorded answer from the demo model.' : undefined;
const { url } = await startLoginDemo({ port, trace: true, askFn });
console.log(`LISTENING ${url}`);
