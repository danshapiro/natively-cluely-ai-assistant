// Regression coverage for the "Deepgram is_final fragments split mid-sentence"
// bug (2026-07-20 transcript-quality investigation): Deepgram's streaming API
// finalizes its internal audio buffer every ~3-5s (`is_final=true`) regardless
// of where the speaker is in a sentence -- an arbitrary chunk boundary, not a
// sentence boundary. The REAL "speaker finished a thought" signal is
// `speech_final=true` on a result, or the separate `UtteranceEnd` event
// (driven by the already-configured endpointing/utterance_end_ms params).
// Pre-fix, DeepgramStreamingSTT emitted every `is_final` fragment as its own
// complete transcript row, so a single sentence like "And talk a little bit
// about what's happening in the world, and talk a little bit about Tuesday,
// Wednesday..." landed as two separate DB rows/labels instead of one.
//
// This module holds ONLY the pure coalescing decision (no EventEmitter, no
// SDK, no timers) -- DeepgramStreamingSTT.ts owns feeding it real events and
// the actual safety-timeout setTimeout. Mirrors the systemAudioHealthClassifier.mjs
// precedent: a pure classifier/reducer, unit-tested in isolation, imported
// directly by both the TS class and this test with no build step needed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceCoalescer, DEFAULT_UTTERANCE_TIMEOUT_MS } from '../utteranceCoalescer.mjs';

describe('UtteranceCoalescer', () => {
  test('joins consecutive is_final fragments (space-joined) without emitting until a flush signal', () => {
    const c = new UtteranceCoalescer();

    const out1 = c.handle({ type: 'result', text: 'And talk a little bit about what\'s happening in the world, and', isFinal: true, confidence: 0.9, nowMs: 1000 });
    assert.equal(out1.utterance, undefined, 'BUG: a bare is_final fragment (no speech_final) must NOT emit a row yet -- that is the arbitrary ~3-5s buffer boundary, not a sentence end.');

    const out2 = c.handle({ type: 'result', text: 'talk a little bit about Tuesday, Wednesday, and some other things that are important that happen on Friday.', isFinal: true, confidence: 0.9, nowMs: 4200 });
    assert.equal(out2.utterance, undefined);

    const flushed = c.handle({ type: 'utteranceEnd', nowMs: 5200 });
    assert.ok(flushed.utterance, 'utteranceEnd with pending content must flush one coalesced utterance');
    assert.equal(
      flushed.utterance.text,
      'And talk a little bit about what\'s happening in the world, and talk a little bit about Tuesday, Wednesday, and some other things that are important that happen on Friday.',
      'fragments must be space-joined into one fluent utterance, matching the reported user-visible bug exactly',
    );
  });

  test('speech_final=true on a result flushes the coalesced utterance immediately', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'Hello there', isFinal: true, confidence: 0.8, nowMs: 100 });
    const out = c.handle({ type: 'result', text: 'friend.', isFinal: true, speechFinal: true, confidence: 0.9, nowMs: 900 });
    assert.ok(out.utterance, 'speech_final=true must flush the pending utterance in the SAME handle() call');
    assert.equal(out.utterance.text, 'Hello there friend.');
  });

  test('an empty-text final with speech_final=true still flushes pending content (load-bearing subtlety)', () => {
    // Deepgram can send a zero-length final transcript alongside speech_final=true
    // (e.g. trailing silence at end of utterance). A naive `if (!transcript) return;`
    // guard -- the actual pre-fix bug in DeepgramStreamingSTT.ts -- would eat this
    // flush signal entirely, leaving the prior real fragments stuck in the buffer
    // until the next unrelated event flushes them (or they're lost on teardown).
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'Real words here', isFinal: true, confidence: 0.9, nowMs: 100 });
    const out = c.handle({ type: 'result', text: '', isFinal: true, speechFinal: true, confidence: 0, nowMs: 500 });
    assert.ok(out.utterance, 'BUG: empty final + speech_final=true must still flush pending content, not silently swallow the flush signal');
    assert.equal(out.utterance.text, 'Real words here');
  });

  test('an empty-text final with speech_final=true and nothing pending is a silent no-op', () => {
    const c = new UtteranceCoalescer();
    const out = c.handle({ type: 'result', text: '', isFinal: true, speechFinal: true, confidence: 0, nowMs: 500 });
    assert.equal(out.utterance, undefined, 'nothing was ever buffered, so there is nothing to flush -- must not emit an empty utterance');
  });

  test('UtteranceEnd event flushes pending content', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'one', isFinal: true, confidence: 1, nowMs: 0 });
    c.handle({ type: 'result', text: 'two', isFinal: true, confidence: 1, nowMs: 500 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 1500 });
    assert.equal(out.utterance.text, 'one two');
  });

  test('UtteranceEnd with nothing pending is a silent no-op', () => {
    const c = new UtteranceCoalescer();
    const out = c.handle({ type: 'utteranceEnd', nowMs: 1500 });
    assert.equal(out.utterance, undefined);
  });

  test('safety timeout flushes pending content after N ms with no new final (host-driven ticks)', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'still talking', isFinal: true, confidence: 1, nowMs: 0 });

    const tooSoon = c.handle({ type: 'timeoutTick', nowMs: DEFAULT_UTTERANCE_TIMEOUT_MS - 1 });
    assert.equal(tooSoon.utterance, undefined, 'must not flush before the configured timeout has actually elapsed since the last fragment');

    const onTime = c.handle({ type: 'timeoutTick', nowMs: DEFAULT_UTTERANCE_TIMEOUT_MS });
    assert.ok(onTime.utterance, 'must flush once the timeout has elapsed with no new final in between');
    assert.equal(onTime.utterance.text, 'still talking');
  });

  test('a new fragment resets the safety-timeout clock', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first', isFinal: true, confidence: 1, nowMs: 0 });
    c.handle({ type: 'result', text: 'second', isFinal: true, confidence: 1, nowMs: 4000 });
    // 4000 + (timeout - 1) < 4000 + timeout, so this tick must NOT fire yet
    // relative to the SECOND fragment's arrival time.
    const stillPending = c.handle({ type: 'timeoutTick', nowMs: 4000 + DEFAULT_UTTERANCE_TIMEOUT_MS - 1 });
    assert.equal(stillPending.utterance, undefined, 'the clock must reset from the most recent fragment, not the first one');
  });

  test('speaker change flushes the prior speaker\'s pending utterance and starts a new one', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'from speaker one', isFinal: true, confidence: 1, speakerId: 'speaker_1', nowMs: 0 });
    const out = c.handle({ type: 'result', text: 'from speaker two', isFinal: true, confidence: 1, speakerId: 'speaker_2', nowMs: 1000 });

    assert.ok(out.utterance, 'a speaker change on an is_final result must flush the OLD speaker\'s pending utterance');
    assert.equal(out.utterance.text, 'from speaker one');
    assert.equal(out.utterance.speakerId, 'speaker_1');

    const next = c.handle({ type: 'utteranceEnd', nowMs: 1500 });
    assert.equal(next.utterance.text, 'from speaker two', 'the new speaker\'s fragment must have started a fresh pending buffer');
    assert.equal(next.utterance.speakerId, 'speaker_2');
  });

  test('fragment with undefined speakerId preserves the buffer\'s last known speaker', () => {
    // Bug: _appendFragment unconditionally did `this._pendingSpeakerId = speakerId`,
    // including overwriting with undefined. In diarize mode, a fragment whose
    // dominantSpeakerIndex comes back undefined (words present but no numeric
    // speaker index) would silently wipe out the speaker attribution already
    // established by an earlier fragment in the same pending utterance.
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'from speaker one', isFinal: true, confidence: 1, speakerId: 'speaker_1', nowMs: 0 });
    c.handle({ type: 'result', text: 'still speaker one presumably', isFinal: true, confidence: 1, speakerId: undefined, nowMs: 1000 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 1500 });
    assert.equal(out.utterance.text, 'from speaker one still speaker one presumably');
    assert.equal(out.utterance.speakerId, 'speaker_1', 'an undefined speakerId on a later fragment must not erase the buffer\'s last known speaker');
  });

  test('flushHard() flushes whatever is pending (connection teardown path)', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'trailing utterance', isFinal: true, confidence: 1, nowMs: 0 });
    const out = c.handle({ type: 'flushHard' });
    assert.equal(out.utterance.text, 'trailing utterance');
  });

  test('flushHard() with nothing pending is a silent no-op', () => {
    const c = new UtteranceCoalescer();
    const out = c.handle({ type: 'flushHard' });
    assert.equal(out.utterance, undefined);
  });

  test('partial (isFinal=false) results pass through unchanged and do not touch the pending buffer', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'buffered so far', isFinal: true, confidence: 1, nowMs: 0 });

    const partialOut = c.handle({ type: 'result', text: 'buffered so far and more', isFinal: false, confidence: 0.5, nowMs: 200 });
    assert.equal(partialOut.utterance, undefined, 'a partial must never itself produce a final utterance');
    assert.ok(partialOut.partial, 'a partial must be surfaced for the live UI');
    assert.equal(partialOut.partial.text, 'buffered so far and more', 'partial text passes through unchanged -- no buffering/merging with pending finals');

    const flushed = c.handle({ type: 'utteranceEnd', nowMs: 500 });
    assert.equal(flushed.utterance.text, 'buffered so far', 'the partial must not have leaked into the pending final buffer');
  });

  test('utterance confidence is the mean of its fragment confidences', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'a', isFinal: true, confidence: 1.0, nowMs: 0 });
    c.handle({ type: 'result', text: 'b', isFinal: true, confidence: 0.5, nowMs: 100 });
    c.handle({ type: 'result', text: 'c', isFinal: true, confidence: 0.6, nowMs: 200 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 300 });
    assert.ok(Math.abs(out.utterance.confidence - 0.7) < 1e-9, `expected mean confidence 0.7, got ${out.utterance.confidence}`);
  });

  test('utterance startedAtMs is the FIRST fragment\'s nowMs, not the last', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first fragment', isFinal: true, confidence: 1, nowMs: 12345 });
    c.handle({ type: 'result', text: 'second fragment', isFinal: true, confidence: 1, nowMs: 99999 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 100500 });
    assert.equal(out.utterance.startedAtMs, 12345);
  });

  test('empty-text is_final fragments (no speech_final) are skipped, not joined as blank segments', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'one', isFinal: true, confidence: 1, nowMs: 0 });
    c.handle({ type: 'result', text: '', isFinal: true, confidence: 0, nowMs: 100 });
    c.handle({ type: 'result', text: 'two', isFinal: true, confidence: 1, nowMs: 200 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 300 });
    assert.equal(out.utterance.text, 'one two', 'an empty fragment must not introduce an extra space or blank segment');
  });

  test('a fresh pending buffer starts after each flush (no cross-utterance leakage)', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first utterance', isFinal: true, confidence: 1, nowMs: 0 });
    const first = c.handle({ type: 'utteranceEnd', nowMs: 100 });
    assert.equal(first.utterance.text, 'first utterance');

    c.handle({ type: 'result', text: 'second utterance', isFinal: true, confidence: 1, nowMs: 200 });
    const second = c.handle({ type: 'utteranceEnd', nowMs: 300 });
    assert.equal(second.utterance.text, 'second utterance', 'the second utterance must not include text from the first');
  });

  // ---- endedAtMs (segment end timestamps, 2026-08-09) ----

  test('utterance endedAtMs falls back to the LAST text fragment\'s nowMs', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first', isFinal: true, confidence: 1, nowMs: 1000 });
    c.handle({ type: 'result', text: 'second', isFinal: true, confidence: 1, nowMs: 4000 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 9000 });
    assert.equal(out.utterance.endedAtMs, 4000,
      'BUG: without audio offsets, endedAtMs must be the last TEXT fragment\'s nowMs, not the flush signal\'s time');
  });

  test('an empty speech_final flush fragment does not move endedAtMs', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'hello there', isFinal: true, confidence: 1, nowMs: 1000 });
    const out = c.handle({ type: 'result', text: '', isFinal: true, speechFinal: true, confidence: 1, nowMs: 6000 });
    assert.ok(out.utterance, 'empty speech_final must still flush pending content');
    assert.equal(out.utterance.endedAtMs, 1000,
      'BUG: an empty (textless) flush fragment must not become the end time');
  });

  test('audio offsets produce endedAtMs = startedAtMs + audio duration across fragments', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first', isFinal: true, confidence: 1, nowMs: 5000, audioStartMs: 1000, audioEndMs: 2500 });
    const out = c.handle({ type: 'result', text: 'second', isFinal: true, speechFinal: true, confidence: 1, nowMs: 8000, audioStartMs: 2600, audioEndMs: 4200 });
    // duration = 4200 - 1000 = 3200; startedAtMs = 5000 (first fragment's nowMs)
    assert.equal(out.utterance.endedAtMs, 8200,
      'BUG: endedAtMs must be startedAtMs + (last word end - first word start) when offsets are available');
  });

  test('fragments without offsets mixed in do not break the audio span', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'a', isFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 100, audioEndMs: 600 });
    c.handle({ type: 'result', text: 'b', isFinal: true, confidence: 1, nowMs: 2000 });
    const out = c.handle({ type: 'result', text: 'c', isFinal: true, speechFinal: true, confidence: 1, nowMs: 3000, audioStartMs: 700, audioEndMs: 1500 });
    // duration = 1500 - 100 = 1400
    assert.equal(out.utterance.endedAtMs, 2400,
      'BUG: offset-less fragments must be skipped by the span tracking, not reset it');
  });

  test('an invalid audio span (clock reset across reconnect) falls back to last fragment time', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'before reconnect', isFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 50000, audioEndMs: 52000 });
    // reconnect: provider audio clock restarted at 0 -> span end < span start
    const out = c.handle({ type: 'result', text: 'after reconnect', isFinal: true, speechFinal: true, confidence: 1, nowMs: 4000, audioStartMs: 100, audioEndMs: 900 });
    assert.equal(out.utterance.endedAtMs, 4000,
      'BUG: a nonsensical audio span (end <= start) must fall back to the last text fragment\'s nowMs');
  });

  test('endedAtMs is never earlier than startedAtMs', () => {
    const c = new UtteranceCoalescer();
    const out = c.handle({ type: 'result', text: 'one shot', isFinal: true, speechFinal: true, confidence: 1, nowMs: 12345 });
    assert.equal(out.utterance.startedAtMs, 12345);
    assert.equal(out.utterance.endedAtMs, 12345,
      'BUG: a single-fragment utterance must have endedAtMs === startedAtMs, never earlier');
  });

  test('audio span state resets between utterances', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first utt', isFinal: true, speechFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 0, audioEndMs: 5000 });
    const out = c.handle({ type: 'result', text: 'second utt', isFinal: true, speechFinal: true, confidence: 1, nowMs: 20000 });
    assert.equal(out.utterance.endedAtMs, 20000,
      'BUG: the previous utterance\'s audio span must not leak into the next one');
  });
});
