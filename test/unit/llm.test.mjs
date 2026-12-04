import test from 'node:test';
import assert from 'node:assert/strict';
import { ask } from '../../src/llm.js';

const okJson = (body) => async (url, init) => { okJson.last = { url, init }; return { ok: true, json: async () => body }; };

test('anthropic request shape and browser header', async () => {
  const f = okJson({ content: [{ type: 'text', text: 'hi ' }, { type: 'text', text: 'there' }] });
  const out = await ask({ provider: 'anthropic', apiKey: 'k', system: 's', messages: [{ role: 'user', content: 'q' }], browser: true, fetchImpl: f });
  assert.equal(out, 'hi there');
  assert.equal(okJson.last.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(okJson.last.init.headers['x-api-key'], 'k');
  assert.equal(okJson.last.init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(JSON.parse(okJson.last.init.body).system, 's');
});

test('openai puts system first', async () => {
  const f = okJson({ choices: [{ message: { content: 'yo' } }] });
  assert.equal(await ask({ provider: 'openai', apiKey: 'k', system: 's', messages: [{ role: 'user', content: 'q' }], fetchImpl: f }), 'yo');
  assert.equal(JSON.parse(okJson.last.init.body).messages[0].role, 'system');
});

test('proxy mode never needs a key', async () => {
  const f = okJson({ text: 'proxied' });
  assert.equal(await ask({ proxyUrl: 'https://x/ask', system: 's', messages: [], fetchImpl: f }), 'proxied');
  assert.equal(okJson.last.init.headers['x-api-key'], undefined);
});

test('errors include status and provider message; missing key throws', async () => {
  const f = async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'bad key' } }) });
  await assert.rejects(ask({ apiKey: 'k', system: 's', messages: [], fetchImpl: f }), /401.*bad key/);
  await assert.rejects(ask({ system: 's', messages: [] }), /No API key/);
});
