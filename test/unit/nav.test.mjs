import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, scoreMatch } from '../../src/nav.js';

test('parseIntent recognises navigation phrases', () => {
  assert.deepEqual(parseIntent('Go to the pricing page.'), { type: 'navigate', query: 'pricing' });
  assert.deepEqual(parseIntent('click subscribe button'), { type: 'click', query: 'subscribe' });
  assert.deepEqual(parseIntent('scroll to faq'), { type: 'scroll', query: 'faq' });
  assert.deepEqual(parseIntent('go back'), { type: 'back', query: '' });
});

test('parseIntent ignores questions', () => {
  assert.equal(parseIntent('why does this page use async?'), null);
  assert.equal(parseIntent('explain this button'), null);
});

test('scoreMatch ranks exact > contains > partial > none', () => {
  assert.equal(scoreMatch('About us', 'about us'), 1);
  assert.equal(scoreMatch('About us and team', 'about'), 0.8);
  assert.ok(scoreMatch('About us', 'about pricing') < 0.5);
  assert.equal(scoreMatch('Home', 'pricing'), 0);
});
