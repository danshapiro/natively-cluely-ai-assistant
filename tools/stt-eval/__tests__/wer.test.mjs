import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, wordErrorRate } from '../lib/wer.mjs';

test('normalization: lowercase, punctuation, digits, whitespace', () => {
  assert.equal(
    normalizeText("Hello, World!  It's 3 PM — okay?"),
    "hello world it's three pm okay"
  );
  // multi-digit numbers stay digits (documented choice)
  assert.equal(normalizeText('roll a 20, not a 2'), 'roll a 20 not a two');
});

test('identical texts have zero WER', () => {
  const r = wordErrorRate('The cat sat on the mat.', 'the cat sat on the mat');
  assert.equal(r.wer, 0);
  assert.equal(r.refWords, 6);
});

test('single deletion', () => {
  const r = wordErrorRate('the cat sat on the mat', 'the cat sat on mat');
  assert.equal(r.deletions, 1);
  assert.equal(r.substitutions, 0);
  assert.equal(r.insertions, 0);
  assert.ok(Math.abs(r.wer - 1 / 6) < 1e-9);
});

test('substitution and insertion', () => {
  // ref: "the cat sat" hyp: "the big dog sat" -> 1 sub (cat->dog) + 1 ins (big)
  const r = wordErrorRate('the cat sat', 'the big dog sat');
  assert.equal(r.substitutions, 1);
  assert.equal(r.insertions, 1);
  assert.ok(Math.abs(r.wer - 2 / 3) < 1e-9);
});

test('empty reference edge case', () => {
  assert.equal(wordErrorRate('', '').wer, 0);
  assert.equal(wordErrorRate('', 'hello').wer, 1);
});
