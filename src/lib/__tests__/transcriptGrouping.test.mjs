import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupTranscriptEntries, GROUP_GAP_MS, findNearestBlockIndex } from '../transcriptGrouping.mjs';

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

// Regression coverage for the evidence-scroll-targeting bug found reviewing
// 8818dd4: a grouped block spans a time RANGE (first entry through last
// entry), but the nearest-block search only ever compared against the
// block's first-entry `timestamp`. A quote landing deep inside a long block
// could measure closer to the START of the NEXT block and scroll to the
// wrong speaker's paragraph entirely. `endTimestamp` exposes the block's
// last-entry timestamp so callers can treat [timestamp, endTimestamp] as an
// inclusive range.

test('endTimestamp is the last entry\'s timestamp for a multi-entry block', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'first', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'second', timestamp: 10000 },
    { speaker: 'Speaker 1', text: 'third', timestamp: 20000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].timestamp, 0, 'timestamp must remain the FIRST entry\'s timestamp');
  assert.equal(out[0].endTimestamp, 20000, 'endTimestamp must be the LAST entry\'s timestamp');
});

test('endTimestamp equals timestamp for a single-entry block', () => {
  const entries = [{ speaker: 'Speaker 1', text: 'just one', timestamp: 42 }];
  const out = groupTranscriptEntries(entries);
  assert.equal(out[0].timestamp, 42);
  assert.equal(out[0].endTimestamp, 42);
});

test('endTimestamp reflects the last NON-EMPTY entry when trailing empty texts are skipped', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'hello', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 5000 },
    { speaker: 'Speaker 1', text: '   ', timestamp: 9000 }, // trailing empty, skipped
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(
    out[0].endTimestamp,
    5000,
    'a trailing skipped empty row must not push endTimestamp past the last real content',
  );
});

// findNearestBlockIndex: range-aware nearest-block selection extracted so
// the scroll-targeting logic used by MeetingDetails.tsx is unit-testable.

test('findNearestBlockIndex: an in-range timestamp picks the containing block over the next block\'s edge distance', () => {
  // Reviewer's exact reproduction: Speaker1@0/10000/20000 (one merged block,
  // range [0, 20000]) + Speaker2@21000 (block B, range [21000, 21000]).
  // pendingScrollTs=20500 is inside block A's range and must win even though
  // it is numerically closer to B's start (21000) than to A's end (20000).
  const entries = [
    { speaker: 'Speaker 1', text: 'a', timestamp: 0 },
    { speaker: 'Speaker 1', text: 'b', timestamp: 10000 },
    { speaker: 'Speaker 1', text: 'c', timestamp: 20000 },
    { speaker: 'Speaker 2', text: 'd', timestamp: 21000 },
  ];
  const blocks = groupTranscriptEntries(entries);
  assert.equal(blocks.length, 2, 'sanity: should produce blocks A and B as the reviewer described');
  const idx = findNearestBlockIndex(blocks, 20500);
  assert.equal(idx, 0, 'an in-range timestamp must select the containing block (A), not the nearer edge (B)');
});

test('findNearestBlockIndex: an exact boundary timestamp hits that block', () => {
  const blocks = [
    { speaker: 'Speaker 1', timestamp: 0, endTimestamp: 1000, text: 'a' },
    { speaker: 'Speaker 2', timestamp: 2000, endTimestamp: 2000, text: 'b' },
  ];
  assert.equal(findNearestBlockIndex(blocks, 0), 0, 'exact hit on start boundary');
  assert.equal(findNearestBlockIndex(blocks, 1000), 0, 'exact hit on end boundary');
  assert.equal(findNearestBlockIndex(blocks, 2000), 1, 'exact hit on single-point block');
});

test('findNearestBlockIndex: a timestamp strictly between two blocks picks the nearer edge', () => {
  const blocks = [
    { speaker: 'Speaker 1', timestamp: 0, endTimestamp: 1000, text: 'a' },
    { speaker: 'Speaker 2', timestamp: 5000, endTimestamp: 6000, text: 'b' },
  ];
  assert.equal(findNearestBlockIndex(blocks, 1500), 0, '1500 is 500ms from A\'s end, 3500ms from B\'s start');
  assert.equal(findNearestBlockIndex(blocks, 4500), 1, '4500 is 3500ms from A\'s end, 500ms from B\'s start');
});

test('findNearestBlockIndex: a timestamp before the first block picks the first block', () => {
  const blocks = [
    { speaker: 'Speaker 1', timestamp: 1000, endTimestamp: 2000, text: 'a' },
    { speaker: 'Speaker 2', timestamp: 5000, endTimestamp: 6000, text: 'b' },
  ];
  assert.equal(findNearestBlockIndex(blocks, -500), 0);
});

test('findNearestBlockIndex: a timestamp after the last block picks the last block', () => {
  const blocks = [
    { speaker: 'Speaker 1', timestamp: 1000, endTimestamp: 2000, text: 'a' },
    { speaker: 'Speaker 2', timestamp: 5000, endTimestamp: 6000, text: 'b' },
  ];
  assert.equal(findNearestBlockIndex(blocks, 9000), 1);
});

test('findNearestBlockIndex: returns -1 for an empty blocks array', () => {
  assert.equal(findNearestBlockIndex([], 1000), -1);
});

test('findNearestBlockIndex: returns -1 when timestamp is null', () => {
  const blocks = [{ speaker: 'Speaker 1', timestamp: 0, endTimestamp: 1000, text: 'a' }];
  assert.equal(findNearestBlockIndex(blocks, null), -1);
});

// ---- real per-row end timestamps (2026-08-09) ----

test('a block\'s endTimestamp uses the last row\'s real endTimestamp when present', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'Hello', timestamp: 1000, endTimestamp: 2500 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 3000, endTimestamp: 7000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].timestamp, 1000);
  assert.equal(out[0].endTimestamp, 7000,
    'BUG: with real ends, the block range must extend to the last row\'s END, not its start');
});

test('rows without endTimestamp keep the legacy start-based block end', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'Hello', timestamp: 1000 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 3000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out[0].endTimestamp, 3000,
    'BUG: legacy rows must group exactly as before (block end = last row start)');
});

test('the merge gap is measured from the previous row\'s END when it has one', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'a long turn', timestamp: 0, endTimestamp: 10000 },
    { speaker: 'Speaker 1', text: 'continues', timestamp: 10000 + GROUP_GAP_MS },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1,
    'BUG: a row starting GROUP_GAP_MS after the previous row\'s real END is the same train of thought; measuring from the previous START would wrongly split it');
});

test('an endTimestamp earlier than the row start is ignored', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'corrupt end', timestamp: 5000, endTimestamp: 10 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out[0].endTimestamp, 5000,
    'BUG: a nonsensical end (before the start) must fall back to the start');
});

test('findNearestBlockIndex treats a timestamp inside the real end-extended range as an exact match', () => {
  const blocks = groupTranscriptEntries([
    { speaker: 'Speaker 1', text: 'long block', timestamp: 0, endTimestamp: 20000 },
    { speaker: 'Speaker 2', text: 'next block', timestamp: 21000 },
  ]);
  assert.equal(findNearestBlockIndex(blocks, 19000), 0,
    'BUG: 19000 lies inside block 0\'s real range [0, 20000] and must match it exactly, even though it is numerically nearer to block 1\'s start');
});
