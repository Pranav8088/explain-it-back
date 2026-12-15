// Same as run.mjs, started with the tracing preload (see scripts/demo-login.mjs): the BACKEND is recorded too.
import { startLoginDemo } from './run.mjs';

const port = Number(process.env.PORT) || 4174;
const askFn = process.env.EXPLAIN_DEMO_FAKE_AI ? async () => '**Simple explanation**\nA recorded answer from the demo model.' : undefined;
const { url } = await startLoginDemo({ port, trace: true, askFn });
console.log(`LISTENING ${url}`);
