// Structural wiring assertions for the "Deepgram is_final fragments split
// mid-sentence" fix (2026-07-20). UtteranceCoalescer.test.mjs proves the pure
// coalescing decision logic in isolation; this file pins the SPECIFIC wiring
// facts in DeepgramStreamingSTT.ts that make that logic actually reachable
// from the real SDK -- the parts a unit test of the pure module can't see.
//
// Strategy: structural assertion against DeepgramStreamingSTT.ts source,
// mirroring the DeepgramStabilityTimerTracked.test.mjs precedent (a
// source-level regex check rather than a compiled-module import, since the
// thing under test IS the wiring shape, not runtime behavior already covered
// by UtteranceCoalescer.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dgPath = path.resolve(__dirname, '../../../electron/audio/DeepgramStreamingSTT.ts');
const dgSource = readFileSync(dgPath, 'utf8');

test('reads data.speech_final from the Transcript event (the real end-of-utterance signal)', () => {
  assert.ok(
    /data\.speech_final/.test(dgSource),
    'BUG: DeepgramStreamingSTT must read data.speech_final on Transcript results -- is_final alone is only Deepgram\'s arbitrary buffer-boundary signal, not a sentence end.',
  );
});

test('subscribes to LiveTranscriptionEvents.UtteranceEnd', () => {
  assert.ok(
    /this\.live\.on\s*\(\s*LiveTranscriptionEvents\.UtteranceEnd\s*,/.test(dgSource),
    'BUG: DeepgramStreamingSTT must subscribe to LiveTranscriptionEvents.UtteranceEnd -- the other half of the real end-of-utterance signal (driven by endpointing/utterance_end_ms), independent of is_final/speech_final on Transcript results.',
  );
});

test('feeds a coalescer instance from both Transcript and UtteranceEnd handlers', () => {
  assert.ok(
    /this\.coalescer\.handle\s*\(\s*\{\s*\n?\s*type:\s*'result'/.test(dgSource),
    'BUG: the Transcript handler must feed is_final/speech_final results into this.coalescer.handle({ type: \'result\', ... }).',
  );
  assert.ok(
    /this\.coalescer\.handle\s*\(\s*\{\s*type:\s*'utteranceEnd'/.test(dgSource),
    'BUG: the UtteranceEnd handler must feed this.coalescer.handle({ type: \'utteranceEnd\', ... }).',
  );
});

test('flushHard is invoked on every connection-teardown path (stop, Error, Close)', () => {
  // All three teardown paths route through a shared flushPendingUtterance()
  // helper so a trailing coalesced utterance is never stranded just because
  // no speech_final/UtteranceEnd arrived before the connection died.
  const flushHelperBody = /private\s+flushPendingUtterance\s*\(\s*\)\s*:\s*void\s*\{([\s\S]*?)\n\s*\}/.exec(dgSource);
  assert.ok(flushHelperBody, 'could not locate flushPendingUtterance() body');
  assert.ok(
    /this\.coalescer\.handle\s*\(\s*\{\s*type:\s*'flushHard'/.test(flushHelperBody[1]),
    'BUG: flushPendingUtterance() must call this.coalescer.handle({ type: \'flushHard\' }).',
  );

  const stopBody = /public\s+stop\s*\(\s*\)\s*:\s*void\s*\{([\s\S]*?)\n\s*\}/.exec(dgSource);
  assert.ok(stopBody, 'could not locate stop() body');
  assert.ok(
    /this\.flushPendingUtterance\s*\(\s*\)/.test(stopBody[1]),
    'BUG: stop() must call this.flushPendingUtterance() so the last utterance of a meeting is not lost.',
  );

  const errorHandler = /LiveTranscriptionEvents\.Error\s*,\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\n\s*\}\s*\)\s*;/.exec(dgSource);
  assert.ok(errorHandler, 'could not locate the Error handler body');
  assert.ok(
    /this\.flushPendingUtterance\s*\(\s*\)/.test(errorHandler[1]),
    'BUG: the Error handler must call this.flushPendingUtterance() -- this connection can never deliver another speech_final/UtteranceEnd.',
  );

  const closeHandler = /LiveTranscriptionEvents\.Close\s*,\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)this\.clearTimers\(\)/.exec(dgSource);
  assert.ok(closeHandler, 'could not locate the Close handler body (up to clearTimers())');
  assert.ok(
    /this\.flushPendingUtterance\s*\(\s*\)/.test(closeHandler[1]),
    'BUG: the Close handler must call this.flushPendingUtterance() -- this connection can never deliver another speech_final/UtteranceEnd.',
  );
});

test('the emitted final transcript event carries startedAtMs from the coalesced utterance', () => {
  assert.ok(
    /startedAtMs:\s*output\.utterance\.startedAtMs/.test(dgSource),
    'BUG: emitCoalescerOutput() must forward output.utterance.startedAtMs on the emitted final \'transcript\' event so downstream consumers can stamp DB rows with the utterance\'s START time.',
  );
});

test('a safety timeout is armed only when a fragment was buffered without an immediate flush', () => {
  assert.ok(
    /if\s*\(\s*isFinal\s*&&\s*!output\.utterance\s*\)\s*\{[\s\S]*?this\.armUtteranceTimeout\s*\(\s*\)/.test(dgSource),
    'BUG: the Transcript handler must arm the safety timeout when an is_final fragment was buffered (no utterance emitted yet) -- otherwise a speaker trailing off without speech_final/UtteranceEnd ever arriving strands that fragment forever.',
  );
});

// ---- segment end timestamps (2026-08-09) ----

test('the transcript handler derives a word-offset span for the coalescer', () => {
  assert.ok(
    /const wordSpan = deepgramWordSpanMs\(alt\?\.words\)/.test(dgSource),
    'BUG: the Transcript handler must extract the words[] audio span (first word start / last word end) and pass it to the coalescer so utterance end times are word-accurate.',
  );
  assert.ok(
    /audioStartMs:\s*wordSpan\.startMs,\s*audioEndMs:\s*wordSpan\.endMs/.test(dgSource),
    'BUG: the word span must reach coalescer.handle() as audioStartMs/audioEndMs.',
  );
});

test('the emitted final transcript event carries endedAtMs from the coalesced utterance', () => {
  assert.ok(
    /endedAtMs:\s*output\.utterance\.endedAtMs/.test(dgSource),
    'BUG: emitCoalescerOutput() must forward output.utterance.endedAtMs on the emitted final \'transcript\' event so downstream consumers can stamp segment end times.',
  );
});
