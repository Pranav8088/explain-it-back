// The demo shop with execution recording on BOTH sides:
//   backend:  this process is started with the tracing preload (see `npm run demo:traced`), which instruments server/*.js
//   frontend: public/*.js is served instrumented, and the widget's "Trace a click" records the browser half
// Spans go to this process's own explain server (/explain/trace/ingest).
import { startDemo } from './run.mjs';

const port = Number(process.env.PORT) || 4173;
// Tests set EXPLAIN_DEMO_FAKE_AI so no provider is needed; otherwise the usual provider settings apply.
const askFn = process.env.EXPLAIN_DEMO_FAKE_AI ? async () => '**What it does**\n1. A recorded answer from the demo model.' : undefined;
const { url } = await startDemo({ port, trace: true, askFn, knowledge: false });
console.log(`LISTENING ${url}`);
