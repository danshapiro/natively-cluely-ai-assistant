import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommitGuard } from '../lib/commitGuard.mjs';

const CHUNK_MS = 100;
const speech = () => new Int16Array(2400).fill(1000); // RMS 1000 >= 30
const silence = () => new Int16Array(2400); // RMS 0 < 30

function feed(guard, chunks) {
  const commits = [];
  let t = 0;
  for (const c of chunks) {
    t += CHUNK_MS;
    if (guard.onChunk(c, CHUNK_MS) === 'commit') commits.push(t);
  }
  return commits;
}

test('speech then 600ms silence triggers exactly one commit', () => {
  const g = new CommitGuard({});
  const chunks = [...Array(5).fill(0).map(speech), ...Array(15).fill(0).map(silence)];
  const commits = feed(g, chunks);
  assert.equal(commits.length, 1);
  assert.equal(commits[0], 1100); // 500ms speech + 600ms silence hangover
});

test('silence-only audio never commits via hangover', () => {
  const g = new CommitGuard({});
  assert.deepEqual(feed(g, Array(50).fill(0).map(silence)), []);
});

test('hangover does not fire before 600ms of silence', () => {
  const g = new CommitGuard({});
  const commits = feed(g, [...Array(10).fill(0).map(speech), ...Array(5).fill(0).map(silence)]);
  assert.deepEqual(commits, []);
  assert.equal(g.onChunk(silence(), CHUNK_MS), 'commit'); // 6th silence chunk = 600ms
});

test('continuous speech force-commits at 30s', () => {
  const g = new CommitGuard({});
  const commits = feed(g, Array(300).fill(0).map(speech)); // 30s speech
  assert.deepEqual(commits, [30000]);
});

test('flush commits leftover audio >= 100ms, drops less', () => {
  const g1 = new CommitGuard({});
  g1.onChunk(speech(), 150);
  assert.equal(g1.flush(), 'commit');
  const g2 = new CommitGuard({});
  g2.onChunk(new Int16Array(960).fill(1000), 40); // only 40ms buffered
  assert.equal(g2.flush(), null);
});
