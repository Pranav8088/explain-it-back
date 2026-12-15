import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { ask } from '../../src/llm.js';
import { buildIndex } from '../../src/indexer/build.js';
import { createExplainHandler } from '../../server/explain-server.js';

const sse = (events) => new Response(new ReadableStream({
  start(c) { const e = new TextEncoder(); for (const ev of events) c.enqueue(e.encode(typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`)); c.close(); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

test('llm: OpenAI-style stream is delivered piece by piece and assembled', async () => {
  const seen = []; let body;
  const fetchImpl = async (_u, init) => { body = JSON.parse(init.body); return sse([': keep-alive\n\n', { choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, 'data: [DONE]\n\n']); };
  const text = await ask({ provider: 'openai-compatible', baseUrl: 'http://x/v1', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl, onDelta: (d) => seen.push(d) });
  assert.equal(text, 'Hello');
  assert.deepEqual(seen, ['Hel', 'lo']);
  assert.equal(body.stream, true);
});

test('llm: events split across chunks and the length limit are handled', async () => {
  const fetchImpl = async () => sse(['data: {"choices":[{"delta":{"content":"ab', 'c"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n']);
  const text = await ask({ provider: 'openai-compatible', baseUrl: 'http://x/v1', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl, onDelta() {} });
  assert.match(text, /^abc/);
  assert.match(text, /cut off/);
});

test('llm: Anthropic stream', async () => {
  const seen = [];
  const fetchImpl = async () => sse([{ type: 'message_start' }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi ' } }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'there' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }]);
  const text = await ask({ provider: 'anthropic', apiKey: 'k', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl, onDelta: (d) => seen.push(d) });
  assert.equal(text, 'Hi there');
  assert.deepEqual(seen, ['Hi ', 'there']);
});

test('llm: an error inside the stream is a clear error, not an empty answer', async () => {
  const fetchImpl = async () => sse([{ choices: [{ delta: { content: 'x' } }] }, { error: { message: 'upstream exploded' } }]);
  await assert.rejects(ask({ provider: 'openai-compatible', baseUrl: 'http://x/v1', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl, onDelta() {} }), /upstream exploded/);
});

test('llm: without onDelta nothing changes (no stream flag)', async () => {
  let body;
  const fetchImpl = async (_u, init) => { body = JSON.parse(init.body); return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }); };
  assert.equal(await ask({ provider: 'openai-compatible', baseUrl: 'http://x/v1', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl }), 'ok');
  assert.equal(body.stream, undefined);
});

const index = buildIndex(join(import.meta.dirname, '../../demo/shop'), { git: false });
async function withServer(askFn, fn) {
  const handler = createExplainHandler({ index, askFn, dev: 'open' });
  const server = http.createServer(async (req, res) => { if (!(await handler(req, res))) { res.statusCode = 404; res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const body = (extra) => JSON.stringify({ messages: [{ role: 'user', content: 'how does this work?' }], ...extra });
const headers = { 'content-type': 'application/json' };

test('server: stream:true answers as newline-delimited events and ends with the full answer', () =>
  withServer(async ({ onDelta }) => { onDelta?.('Part one. '); onDelta?.('Part two.'); return 'Part one. Part two.'; }, async (base) => {
    const res = await fetch(`${base}/explain/ask`, { method: 'POST', headers, body: body({ stream: true }) });
    assert.match(res.headers.get('content-type'), /ndjson/);
    const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(events.filter((e) => e.t === 'delta').map((e) => e.d), ['Part one. ', 'Part two.']);
    const done = events.at(-1);
    assert.equal(done.t, 'done');
    assert.equal(done.data.text, 'Part one. Part two.');
  }));

test('server: a failure after the stream started is the last event, with its status and message', () =>
  withServer(async ({ onDelta }) => { onDelta?.('partial'); throw Object.assign(new Error('boom'), { code: 'network' }); }, async (base) => {
    const res = await fetch(`${base}/explain/ask`, { method: 'POST', headers, body: body({ stream: true }) });
    const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    const last = events.at(-1);
    assert.equal(last.t, 'error');
    assert.equal(last.status, 502);
    assert.match(last.error, /AI request failed/);
  }));

test('server: without stream the answer is one JSON body, exactly as before', () =>
  withServer(async () => 'plain', async (base) => {
    const res = await fetch(`${base}/explain/ask`, { method: 'POST', headers, body: body({}) });
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).text, 'plain');
  }));
