// ElevenLabsCommitGate: decides which committed-transcript message emits the
// final 'transcript' event and derives start/end timing from the words[]
// payload that include_timestamps=true provides (Scribe v2 Realtime).
// Robust to the API sending plain committed_transcript, the
// *_with_timestamps variant, or both (sibling pairs). 2026-08-09.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ElevenLabsCommitGate, extractWordSpanMs } from '../elevenLabsCommitGate.mjs';

describe('extractWordSpanMs', () => {
  test('derives the span from word entries, in ms', () => {
    const span = extractWordSpanMs([
      { text: 'hello', start: 0.5, end: 0.9, type: 'word' },
      { text: ' ', start: 0.9, end: 1.0, type: 'spacing' },
      { text: 'world', start: 1.0, end: 1.6, type: 'word' },
    ]);
    assert.deepEqual(span, { startMs: 500, endMs: 1600 },
      'BUG: span must cover first word start to last word end, converted seconds->ms');
  });

  test('ignores non-word entries (spacing, audio_event) for the span edges', () => {
    const span = extractWordSpanMs([
      { text: ' ', start: 0.0, end: 0.4, type: 'spacing' },
      { text: 'hi', start: 0.4, end: 0.8, type: 'word' },
      { text: '(laughter)', start: 0.8, end: 5.0, type: 'audio_event' },
    ]);
    assert.deepEqual(span, { startMs: 400, endMs: 800 },
      'BUG: spacing/audio_event entries must not stretch the utterance span');
  });

  test('returns undefined for unusable input', () => {
    assert.equal(extractWordSpanMs(undefined), undefined);
    assert.equal(extractWordSpanMs([]), undefined);
    assert.equal(extractWordSpanMs([{ text: 'x', type: 'word' }]), undefined, 'no numeric start/end');
    assert.equal(extractWordSpanMs([{ text: 'x', start: 2.0, end: 1.0, type: 'word' }]), undefined, 'end before start');
    assert.equal(extractWordSpanMs('nope'), undefined);
  });
});

describe('ElevenLabsCommitGate', () => {
  test('a plain committed transcript emits with receipt-time endedAtMs and no startedAtMs', () => {
    const g = new ElevenLabsCommitGate();
    const out = g.handle({ kind: 'plain', text: 'hello world', nowMs: 10000 });
    assert.deepEqual(out.emit, { text: 'hello world', endedAtMs: 10000 },
      'BUG: without word timing, the commit receipt time is the end approximation');
  });

  test('a timestamped committed transcript back-dates startedAtMs by the word-span duration', () => {
    const g = new ElevenLabsCommitGate();
    const out = g.handle({
      kind: 'timestamped',
      text: 'hello world',
      words: [
        { text: 'hello', start: 1.0, end: 1.4, type: 'word' },
        { text: 'world', start: 1.5, end: 2.2, type: 'word' },
      ],
      nowMs: 10000,
    });
    // duration = 2200 - 1000 = 1200ms
    assert.deepEqual(out.emit, { text: 'hello world', startedAtMs: 8800, endedAtMs: 10000 },
      'BUG: endedAtMs = receipt time; startedAtMs = receipt time - word-span duration');
  });

  test('a timestamped sibling duplicating a just-emitted plain commit is suppressed', () => {
    const g = new ElevenLabsCommitGate();
    const first = g.handle({ kind: 'plain', text: 'same text', nowMs: 1000 });
    assert.ok(first.emit, 'first plain commit must emit');
    const sibling = g.handle({ kind: 'timestamped', text: 'same text', words: [], nowMs: 1200 });
    assert.equal(sibling.emit, undefined,
      'BUG: the timestamped sibling of an already-emitted plain commit must not double-emit');
  });

  test('after a timestamped message is seen, plain commits are skipped and timestamped ones emit', () => {
    const g = new ElevenLabsCommitGate();
    g.handle({ kind: 'plain', text: 'utterance one', nowMs: 1000 });
    g.handle({ kind: 'timestamped', text: 'utterance one', words: [], nowMs: 1100 }); // flips the latch
    const plain2 = g.handle({ kind: 'plain', text: 'utterance two', nowMs: 5000 });
    assert.equal(plain2.emit, undefined,
      'BUG: once the API is known to send *_with_timestamps, the plain sibling must not emit (its timestamped twin will)');
    const ts2 = g.handle({ kind: 'timestamped', text: 'utterance two', words: [{ text: 'utterance', start: 3.0, end: 3.5, type: 'word' }, { text: 'two', start: 3.6, end: 4.0, type: 'word' }], nowMs: 5100 });
    assert.deepEqual(ts2.emit, { text: 'utterance two', startedAtMs: 4100, endedAtMs: 5100 });
  });

  test('when only timestamped messages are sent, every commit emits with timing', () => {
    const g = new ElevenLabsCommitGate();
    const a = g.handle({ kind: 'timestamped', text: 'first', words: [{ text: 'first', start: 0.0, end: 0.5, type: 'word' }], nowMs: 2000 });
    assert.deepEqual(a.emit, { text: 'first', startedAtMs: 1500, endedAtMs: 2000 });
    const b = g.handle({ kind: 'timestamped', text: 'second', words: [], nowMs: 4000 });
    assert.deepEqual(b.emit, { text: 'second', endedAtMs: 4000 },
      'BUG: unusable words must still emit, with endedAtMs only');
  });

  test('empty or whitespace-only text never emits', () => {
    const g = new ElevenLabsCommitGate();
    assert.equal(g.handle({ kind: 'plain', text: '', nowMs: 1000 }).emit, undefined);
    assert.equal(g.handle({ kind: 'plain', text: '   ', nowMs: 1000 }).emit, undefined);
    assert.equal(g.handle({ kind: 'timestamped', text: '', words: [], nowMs: 1000 }).emit, undefined);
  });

  test('the sibling dedup is one-shot: a second identical timestamped commit is a genuine repeat and emits', () => {
    const g = new ElevenLabsCommitGate();
    g.handle({ kind: 'plain', text: 'okay', nowMs: 1000 });
    const sibling = g.handle({ kind: 'timestamped', text: 'okay', words: [], nowMs: 1200 });
    assert.equal(sibling.emit, undefined, 'the plain commit\'s timestamped twin is suppressed once');
    const repeat = g.handle({ kind: 'timestamped', text: 'okay', words: [], nowMs: 2500 });
    assert.ok(repeat.emit,
      'BUG: dedup must be structural and one-shot -- an identical genuine repeat (even seconds later) is REAL speech and must emit');
  });

  test('when the timestamped variant arrives FIRST, it emits and its plain twin is skipped by the latch', () => {
    const g = new ElevenLabsCommitGate();
    const ts = g.handle({ kind: 'timestamped', text: 'hello there', words: [], nowMs: 1000 });
    assert.ok(ts.emit, 'a timestamped commit always carries the emission');
    const plain = g.handle({ kind: 'plain', text: 'hello there', nowMs: 1100 });
    assert.equal(plain.emit, undefined,
      'BUG: once a timestamped variant has been seen, the plain sibling must never double-emit');
  });
});
