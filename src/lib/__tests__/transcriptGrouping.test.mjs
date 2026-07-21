import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupTranscriptEntries, GROUP_GAP_MS } from '../transcriptGrouping.mjs';

// Regression coverage for the "repeated speaker labels should be prose"
// half of the 2026-07-20 transcript-quality complaint. Utterance coalescing
// (da9f7de) already fixed mid-sentence fragmentation at the data layer --
// rows are now real utterances. But the meeting transcript VIEW still
// rendered one "Speaker N / time" block per row. This module groups
// consecutive same-speaker rows (within a small time gap) into a single
// prose block for DISPLAY ONLY -- no data changes, no history migration.

test('consecutive same-speaker entries within the gap merge into one block', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'Hello', timestamp: 1000 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 2000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].speaker, 'Speaker 1');
  assert.equal(out[0].timestamp, 1000, 'block timestamp must be the FIRST entry\'s timestamp');
  assert.equal(out[0].text, 'Hello world');
});

test('a speaker change starts a new block even when the gap is tiny', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'hi', timestamp: 1000 },
    { speaker: 'Speaker 2', text: 'yo', timestamp: 1500 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 2);
  assert.equal(out[0].speaker, 'Speaker 1');
  assert.equal(out[0].text, 'hi');
  assert.equal(out[1].speaker, 'Speaker 2');
  assert.equal(out[1].text, 'yo');
});

test('a gap larger than GROUP_GAP_MS starts a new block for the same speaker', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'before the gap', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'after the gap', timestamp: GROUP_GAP_MS + 1 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 2, 'gap exceeding the threshold must split into separate blocks');
  assert.equal(out[0].text, 'before the gap');
  assert.equal(out[1].text, 'after the gap');
  assert.equal(out[1].timestamp, GROUP_GAP_MS + 1);
});

test('a gap exactly equal to GROUP_GAP_MS still merges (inclusive threshold)', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'first', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'second', timestamp: GROUP_GAP_MS },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'first second');
});

test('empty/whitespace-only texts are skipped entirely and never introduce a blank block', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'hello', timestamp: 0 },
    { speaker: 'Speaker 1', text: '   ', timestamp: 500 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 1000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1, 'the whitespace-only row must not become its own block');
  assert.equal(out[0].text, 'hello world', 'the whitespace-only row must not introduce a double space either');
});

test('a run of entries that are ALL empty/whitespace produces no block at all', () => {
  const entries = [
    { speaker: 'Speaker 1', text: '', timestamp: 0 },
    { speaker: 'Speaker 1', text: '   ', timestamp: 100 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.deepEqual(out, [], 'a whole would-be block of nothing but empty text must not render anything');
});

test('a single entry produces a single single-entry block', () => {
  const entries = [{ speaker: 'Speaker 1', text: 'just one', timestamp: 42 }];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].speaker, 'Speaker 1');
  assert.equal(out[0].timestamp, 42);
  assert.equal(out[0].text, 'just one');
});

test('empty input produces empty output', () => {
  assert.deepEqual(groupTranscriptEntries([]), []);
});

test('entry order is preserved across multiple blocks', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'one', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'two', timestamp: 100 },
    { speaker: 'Speaker 2', text: 'three', timestamp: 200 },
    { speaker: 'Speaker 1', text: 'four', timestamp: 300 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.deepEqual(
    out.map((b) => b.text),
    ['one two', 'three', 'four'],
  );
  assert.deepEqual(
    out.map((b) => b.speaker),
    ['Speaker 1', 'Speaker 2', 'Speaker 1'],
  );
});

test('does not mutate the input array or its entries', () => {
  const entries = Object.freeze([
    Object.freeze({ speaker: 'Speaker 1', text: 'hello', timestamp: 0 }),
    Object.freeze({ speaker: 'Speaker 1', text: 'world', timestamp: 100 }),
  ]);
  // Frozen objects/arrays throw in strict mode (ES modules are always
  // strict) if the implementation attempts to mutate them in place.
  assert.doesNotThrow(() => groupTranscriptEntries(entries));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, 'hello');
  assert.equal(entries[1].text, 'world');
});

test('a custom groupGapMs option overrides the default threshold', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'first', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'second', timestamp: 1000 },
  ];
  const out = groupTranscriptEntries(entries, { groupGapMs: 500 });
  assert.equal(out.length, 2, 'a gap of 1000ms must split into two blocks under a 500ms custom threshold');
});
