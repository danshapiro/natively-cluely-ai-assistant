import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamPcm } from '../lib/pacer.mjs';

test('delivers all bytes in order with audio-time stamps', async () => {
  const rate = 16000;
  const pcm = Buffer.alloc(rate * 0.5 * 2); // 500ms of audio
  const seen = [];
  await streamPcm(pcm, {
    rate, pace: 50, chunkMs: 100,
    onChunk: (chunk, elapsedMs) => seen.push([chunk.length, elapsedMs]),
  });
  assert.deepEqual(seen.map(([, t]) => t), [0, 100, 200, 300, 400]);
  assert.equal(seen.reduce((n, [len]) => n + len, 0), pcm.length);
});

test('pace factor speeds up wall-clock delivery', async () => {
  const rate = 16000;
  const pcm = Buffer.alloc(rate * 0.4 * 2); // 400ms of audio
  const t0 = Date.now();
  await streamPcm(pcm, { rate, pace: 8, chunkMs: 100, onChunk: () => {} });
  const wall = Date.now() - t0;
  assert.ok(wall < 300, `400ms audio at pace 8 should take ~50ms wall, took ${wall}ms`);
});
