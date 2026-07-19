// Unit tests for the pure logic in the Gate 2 burst-then-live STT seam
// harness (../run.mjs). The harness itself is NON-PRODUCTION spike code
// (see docs/designs/audio-device-auto-selection.md Section 7, POC gate 2)
// -- these tests cover the deterministic pieces (arg parsing, WAV header
// skip, burst/live split, chunking, timing) so the harness's mechanics can
// be trusted before pointing it at a real STT backend per Task 2.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  readWavPcm,
  parseWavHeader,
  readWav,
  bytesPerSecFor,
  splitBurstLive,
  chunkBuffer,
  createTranscriptCollector,
  feedFast,
  feedRealtime,
  loadExpectedUtterance,
  checkEnv,
  BACKEND_REGISTRY,
} from '../run.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_MJS = path.join(__dirname, '..', 'run.mjs');
const FIXTURE_WAV = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'test',
  'fixtures',
  'audio',
  'dnd-smoke.mic.wav'
);

test('parseArgs defaults backend to deepgram', () => {
  const args = parseArgs(['--wav', 'foo.wav']);
  assert.equal(args.backend, 'deepgram');
  assert.equal(args.wav, 'foo.wav');
});

test('parseArgs reads --backend and --wav overrides', () => {
  const args = parseArgs(['--backend', 'google', '--wav', 'bar.wav']);
  assert.equal(args.backend, 'google');
  assert.equal(args.wav, 'bar.wav');
});

test('parseArgs leaves wav null when not provided', () => {
  const args = parseArgs(['--backend', 'google']);
  assert.equal(args.wav, null);
});

test('readWavPcm skips the 44-byte RIFF/WAV header', () => {
  const fileSize = fs.statSync(FIXTURE_WAV).size;
  const pcm = readWavPcm(FIXTURE_WAV);
  assert.equal(pcm.length, fileSize - 44);
});

test('splitBurstLive splits a ~3s burst at 16kHz/16-bit rate', () => {
  const pcm = readWavPcm(FIXTURE_WAV);
  const { burst, live } = splitBurstLive(pcm);
  const expectedBurstBytes = 16000 * 2 * 3; // SAMPLE_RATE * BYTES_PER_SAMPLE * 3s
  assert.equal(burst.length, expectedBurstBytes);
  assert.equal(burst.length + live.length, pcm.length);
});

test('splitBurstLive caps the burst at pcm length for short clips', () => {
  const shortPcm = Buffer.alloc(1000);
  const { burst, live } = splitBurstLive(shortPcm);
  assert.equal(burst.length, 1000);
  assert.equal(live.length, 0);
});

test('chunkBuffer splits into 50ms (BYTES_PER_SEC/20) chunks', () => {
  const buf = Buffer.alloc(32000); // 1s @ 16kHz mono 16-bit
  const chunkBytes = 32000 / 20; // 50ms chunk
  const chunks = chunkBuffer(buf, chunkBytes);
  assert.equal(chunks.length, 20);
  for (const c of chunks) assert.equal(c.length, 1600);
});

test('chunkBuffer keeps the trailing partial chunk', () => {
  const buf = Buffer.alloc(1650);
  const chunks = chunkBuffer(buf, 1600);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 1600);
  assert.equal(chunks[1].length, 50);
});

test('createTranscriptCollector records {text, isFinal, t} tuples', () => {
  const { onTranscript, received } = createTranscriptCollector();
  onTranscript('hello', false);
  onTranscript('hello world', true);
  assert.equal(received.length, 2);
  assert.equal(received[0].text, 'hello');
  assert.equal(received[0].isFinal, false);
  assert.equal(received[1].text, 'hello world');
  assert.equal(received[1].isFinal, true);
  assert.ok(typeof received[0].t === 'number');
});

test('feedFast sends all 50ms chunks with no delay', async () => {
  const buf = Buffer.alloc(32000); // 1s -> 20 chunks
  const sent = [];
  const start = Date.now();
  await feedFast(buf, (chunk) => sent.push(chunk));
  const elapsed = Date.now() - start;
  assert.equal(sent.length, 20);
  assert.ok(elapsed < 50, `expected near-instant send, took ${elapsed}ms`);
});

test('feedRealtime sends 50ms chunks with a 50ms delay between them', async () => {
  const buf = Buffer.alloc(16000); // 0.5s -> 10 chunks
  const sent = [];
  const start = Date.now();
  await feedRealtime(buf, (chunk) => sent.push(chunk));
  const elapsed = Date.now() - start;
  assert.equal(sent.length, 10);
  // 9 gaps of ~50ms between 10 chunks; allow scheduler slack.
  assert.ok(elapsed >= 9 * 40, `expected >= ~360ms with delays, took ${elapsed}ms`);
});

test('run.mjs exits with code 2 when --wav points at a nonexistent file', () => {
  assert.throws(
    () => {
      execFileSync(
        'node',
        [RUN_MJS, '--backend', 'deepgram', '--wav', '/nonexistent/path.wav'],
        { stdio: 'pipe' }
      );
    },
    (err) => {
      assert.equal(err.status, 2);
      return true;
    }
  );
});

test('run.mjs exits with code 2 when --wav is missing entirely', () => {
  assert.throws(
    () => {
      execFileSync('node', [RUN_MJS, '--backend', 'deepgram'], { stdio: 'pipe' });
    },
    (err) => {
      assert.equal(err.status, 2);
      return true;
    }
  );
});

test('parseWavHeader reads sampleRate/bitsPerSample/numChannels from the real fmt chunk', () => {
  const buf = fs.readFileSync(FIXTURE_WAV);
  const header = parseWavHeader(buf);
  assert.equal(header.sampleRate, 16000);
  assert.equal(header.bitsPerSample, 16);
  assert.equal(header.numChannels, 1);
  assert.equal(header.dataOffset, 44);
  assert.equal(header.dataOffset + header.dataLength, buf.length);
});

test('parseWavHeader throws on a non-RIFF buffer', () => {
  assert.throws(() => parseWavHeader(Buffer.from('not a wav file at all here')));
});

test('readWav returns pcm plus header metadata consistently with readWavPcm/parseWavHeader', () => {
  const { pcm, sampleRate, bitsPerSample, numChannels } = readWav(FIXTURE_WAV);
  assert.equal(sampleRate, 16000);
  assert.equal(bitsPerSample, 16);
  assert.equal(numChannels, 1);
  assert.equal(pcm.length, readWavPcm(FIXTURE_WAV).length);
});

test('bytesPerSecFor computes sampleRate * channels * (bitsPerSample/8)', () => {
  assert.equal(bytesPerSecFor({ sampleRate: 16000, numChannels: 1, bitsPerSample: 16 }), 32000);
  assert.equal(bytesPerSecFor({ sampleRate: 48000, numChannels: 2, bitsPerSample: 16 }), 192000);
});

test('loadExpectedUtterance concatenates the fixture timeline turns for the mic channel in order', () => {
  const expected = loadExpectedUtterance(FIXTURE_WAV);
  assert.ok(expected.includes('You see a rusted iron door'));
  assert.ok(expected.includes('Sure. Roll a d20 and add your stealth.'));
  // Only "mic"-channel turns should be included, not the "speaker" (them) turns.
  assert.ok(!expected.includes('What do I see?'));
});

test('loadExpectedUtterance returns null when the wav path has no matching timeline sidecar', () => {
  assert.equal(loadExpectedUtterance('/tmp/not-a-real-fixture.mic.wav'), null);
});

test('checkEnv flags unset and placeholder-valued env vars, accepts real-looking values', () => {
  const prevMissing = process.env.GATE2_TEST_MISSING;
  const prevPlaceholder = process.env.GATE2_TEST_PLACEHOLDER;
  const prevSet = process.env.GATE2_TEST_SET;
  delete process.env.GATE2_TEST_MISSING;
  process.env.GATE2_TEST_PLACEHOLDER = 'your_deepgram_key_here';
  process.env.GATE2_TEST_SET = 'sk-realistic-looking-value-123';
  try {
    const missing = checkEnv(['GATE2_TEST_MISSING', 'GATE2_TEST_PLACEHOLDER', 'GATE2_TEST_SET']);
    assert.deepEqual(missing, ['GATE2_TEST_MISSING', 'GATE2_TEST_PLACEHOLDER']);
  } finally {
    if (prevMissing === undefined) delete process.env.GATE2_TEST_MISSING;
    else process.env.GATE2_TEST_MISSING = prevMissing;
    if (prevPlaceholder === undefined) delete process.env.GATE2_TEST_PLACEHOLDER;
    else process.env.GATE2_TEST_PLACEHOLDER = prevPlaceholder;
    if (prevSet === undefined) delete process.env.GATE2_TEST_SET;
    else process.env.GATE2_TEST_SET = prevSet;
  }
});

test('BACKEND_REGISTRY exposes deepgram, google, and local-whisper with their required env keys', () => {
  assert.deepEqual(Object.keys(BACKEND_REGISTRY).sort(), ['deepgram', 'google', 'local-whisper']);
  assert.deepEqual(BACKEND_REGISTRY.deepgram.requiredEnv, ['DEEPGRAM_API_KEY']);
  assert.deepEqual(BACKEND_REGISTRY.google.requiredEnv, ['GOOGLE_APPLICATION_CREDENTIALS']);
  assert.deepEqual(BACKEND_REGISTRY['local-whisper'].requiredEnv, []);
});

test('run.mjs exits with code 3 (BLOCKED) when the backend credential env var is missing', () => {
  assert.throws(
    () => {
      execFileSync('node', [RUN_MJS, '--backend', 'deepgram', '--wav', FIXTURE_WAV], {
        stdio: 'pipe',
        env: { ...process.env, DEEPGRAM_API_KEY: '' },
      });
    },
    (err) => {
      assert.equal(err.status, 3);
      return true;
    }
  );
});
