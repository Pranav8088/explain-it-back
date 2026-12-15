// `npm run demo:login`: the Harbor sign-in demo with execution recording on both sides (see demo/login/traced.mjs).
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');
const port = process.env.PORT || '4174';
const app = join(root, 'demo', 'login');
const child = spawn(process.execPath, ['--import', pathToFileURL(join(root, 'src', 'trace', 'register.js')).href, join(app, 'traced.mjs')], {
  stdio: 'inherit',
  env: {
    ...process.env, PORT: port, EXPLAIN_TRACE_LEVEL: process.env.EXPLAIN_TRACE_LEVEL || 'detailed', EXPLAIN_TRACE_ROOT: app,
    EXPLAIN_TRACE_SINK: `http://127.0.0.1:${port}/explain/trace/ingest`,
  },
});
child.on('exit', (code) => process.exit(code ?? 0));
