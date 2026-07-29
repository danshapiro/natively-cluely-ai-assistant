// tools/stt-eval/__tests__/gateway.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub } from '../lib/gateway.mjs';

test('scrub removes aoc_ tokens from strings and Errors', () => {
  assert.equal(scrub('proxy http://x:aoc_AbC-12_x9@host'), 'proxy http://x:aoc_***@host');
  assert.equal(scrub(new Error('bad token aoc_ZZZZ99 rejected').message), 'bad token aoc_*** rejected');
  assert.equal(scrub('no secrets here'), 'no secrets here');
});
