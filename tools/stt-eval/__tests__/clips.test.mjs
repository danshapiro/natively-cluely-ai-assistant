// tools/stt-eval/__tests__/clips.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractDateKey, pairSessions, candidateOrder } from '../extract-clips.mjs';

test('extractDateKey normalizes separators, tolerates hyphen dates', () => {
  assert.equal(extractDateKey('D&D 2023_04_15 19_02 – Session.mp3'), '2023_04_15_19_02');
  assert.equal(extractDateKey('D&D 2023-04-15 19_02 Session_Transcript_Named.txt'), '2023_04_15_19_02');
  assert.equal(extractDateKey('no date here.mp3'), null);
});

test('pairSessions pairs mp3s with preferred transcript variant, sorted by date', () => {
  const pairs = pairSessions([
    'B 2024_01_05 18_00.mp3',
    'B 2024_01_05 18_00_Transcript_Raw.txt',
    'A 2023_04_15 19_02.mp3',
    'A 2023_04_15 19_02_Transcript_Raw.txt',
    'A 2023_04_15 19_02_Transcript_Named.txt',
    'orphan 2022_02_02 20_00.mp3',
  ]);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].dateKey, '2023_04_15_19_02');
  assert.equal(pairs[0].transcript, 'A 2023_04_15 19_02_Transcript_Named.txt');
  assert.equal(pairs[1].transcript, 'B 2024_01_05 18_00_Transcript_Raw.txt');
});

test('candidateOrder spreads slots across eras: first, middle, last', () => {
  const [a, b, c] = candidateOrder(7);
  assert.equal(a[0], 0);
  assert.equal(b[0], 3);
  assert.equal(c[0], 6);
  assert.deepEqual(c, [6, 5, 4, 3, 2, 1, 0]);
});
