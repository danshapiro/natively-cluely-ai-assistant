import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mulberry32, extractDateKey, pairSessions, selectSessions, selectWindows,
} from '../lib/corpus.mjs';

test('mulberry32 is deterministic', () => {
  const a = mulberry32(42), b = mulberry32(42);
  const seqA = [a(), a(), a()], seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  seqA.forEach((v) => assert.ok(v >= 0 && v < 1));
});

test('extractDateKey handles en-dash and hyphen filenames', () => {
  assert.equal(
    extractDateKey('D&D Meet - 2024_11_12 19_51 PST - Recording.mp3'),
    '2024_11_12 19_51'
  );
  assert.equal(
    extractDateKey('D&D Meet – 2025_01_07 19_02 PST – Recording.mp3'),
    '2025_01_07 19_02'
  );
  // 2 real sessions use hyphenated dates — key is normalized to underscores
  assert.equal(
    extractDateKey('D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3'),
    '2025_06_10 19_30'
  );
  assert.equal(extractDateKey('unrelated.txt'), null);
});

test('pairSessions prefers Named > Raw > _Transcript > legacy Transcript', () => {
  const files = [
    'D&D Meet - 2024_11_12 19_51 PST - Recording.mp3',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Raw.txt',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Named.txt',
    'D&D Meet – 2023_05_02 19_00 PST – Recording.mp3',
    'D&D Meet – 2023_05_02 19_00 PST – Transcript.txt',
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3',      // real corpus: hyphenated date
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording_Transcript.txt', // real corpus: bare _Transcript variant
    'D&D Meet - 2022_01_01 10_00 PST - Recording.mp3', // no transcript -> dropped
  ];
  const pairs = pairSessions(files);
  assert.equal(pairs.length, 3);
  assert.equal(pairs[0].dateKey, '2023_05_02 19_00'); // sorted ascending
  assert.match(pairs[0].transcript, /– Transcript\.txt$/);
  assert.match(pairs[1].transcript, /_Transcript_Named\.txt$/);
  assert.equal(pairs[2].dateKey, '2025_06_10 19_30'); // normalized key
  assert.match(pairs[2].transcript, /Recording_Transcript\.txt$/);
});

test('selectSessions spreads across the date range', () => {
  const pairs = ['a', 'b', 'c', 'd', 'e'].map((k, i) => ({ dateKey: `${i}`, mp3: k }));
  const picked = selectSessions(pairs, 3);
  assert.deepEqual(picked.map((p) => p.dateKey), ['0', '2', '4']);
  assert.equal(selectSessions(pairs, 10).length, 5);
});

function synthSegments() {
  // Dense speech 700-1300s (a 5-word segment every 10s), sparse after.
  const segs = [];
  for (let t = 700; t < 1300; t += 10) {
    segs.push({ speaker: 'X', startS: t, endS: t + 8, text: 'one two three four five' });
  }
  for (let t = 1300; t < 2600; t += 120) {
    segs.push({ speaker: 'X', startS: t, endS: t + 5, text: 'hi' });
  }
  return segs;
}

test('selectWindows is deterministic for the same seed', () => {
  const opts = { clipSeconds: 180, clipsPerSession: 2, seed: 42 };
  const w1 = selectWindows(synthSegments(), opts);
  const w2 = selectWindows(synthSegments(), opts);
  assert.deepEqual(w1, w2);
  assert.equal(w1.length, 2);
});

test('selectWindows skips the first 10 minutes and prefers dense windows', () => {
  const w = selectWindows(synthSegments(), { clipSeconds: 180, clipsPerSession: 2, seed: 42 });
  for (const clip of w) {
    assert.ok(clip.offsetS >= 600, `offset ${clip.offsetS} must be >= 600`);
    assert.ok(clip.wordDensity > 0);
  }
  // non-overlapping
  const [a, b] = w;
  assert.ok(b.offsetS >= a.offsetS + a.durationS || a.offsetS >= b.offsetS + b.durationS);
});
