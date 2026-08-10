// Structural guards: ElevenLabsStreamingSTT must route committed transcripts
// (plain AND *_with_timestamps variants) through ElevenLabsCommitGate and
// forward the gate's timing on the emitted final 'transcript' event.
// Source-regex assertions (the .ts is read, not imported) -- precedent:
// DeepgramUtteranceWiring.test.mjs. 2026-08-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const elPath = path.resolve(__dirname, '../../../electron/audio/ElevenLabsStreamingSTT.ts');
const elSource = readFileSync(elPath, 'utf8');

test('the commit gate module is imported', () => {
  assert.ok(
    /import \{ ElevenLabsCommitGate \} from '\.\/elevenLabsCommitGate\.mjs';/.test(elSource),
    'BUG: ElevenLabsStreamingSTT must use the pure ElevenLabsCommitGate for commit emit decisions.',
  );
});

test('both committed message variants are handled', () => {
  assert.ok(
    /case 'committed_transcript':/.test(elSource) && /case 'committed_transcript_with_timestamps':/.test(elSource),
    'BUG: with include_timestamps=true the API can send committed_transcript_with_timestamps; dropping it into the default branch loses finals and their timing.',
  );
});

test('the gate is re-created per connection', () => {
  assert.ok(
    /this\.commitGate = new ElevenLabsCommitGate\(\);/.test(elSource),
    'BUG: the gate\'s latch/dedup state must reset on each connect() so a reconnect cannot strand the plain-vs-timestamped decision.',
  );
});

test('the emitted final transcript event carries the gate timing', () => {
  assert.ok(
    /endedAtMs:\s*decision\.emit\.endedAtMs/.test(elSource),
    'BUG: the final transcript emit must forward endedAtMs from the gate decision.',
  );
  assert.ok(
    /startedAtMs:\s*decision\.emit\.startedAtMs/.test(elSource),
    'BUG: the final transcript emit must forward startedAtMs (when present) from the gate decision.',
  );
});
