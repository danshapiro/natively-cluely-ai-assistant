// Segment end timestamps (2026-08-09): CleanedSegment.endMs must be the real
// utterance end when the source row carries endTimestamp, falling back to the
// old behavior (a start timestamp) for legacy rows. Imports the COMPILED
// module -- run `npm run build:electron` first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/rag/TranscriptPreprocessor.js');
const { preprocessTranscript } = await import(pathToFileURL(modPath).href);

describe('CleanedSegment endMs derivation', () => {
  // The pipeline may further clean/split the merged segments downstream of
  // mergeConsecutiveSpeakerSegments, so assert on the MAX endMs across the
  // output (which is what reaches SemanticChunker/chunks.end_timestamp_ms)
  // rather than on an exact segment count.
  const maxEnd = (segs) => Math.max(...segs.map(s => s.endMs));

  test('merged same-speaker segments end at the last segment\'s real endTimestamp', () => {
    const out = preprocessTranscript([
      { speaker: 'interviewer', text: 'We reviewed the quarterly budget numbers together.', timestamp: 1000, endTimestamp: 3000 },
      { speaker: 'interviewer', text: 'Then we assigned owners for every open item.', timestamp: 4000, endTimestamp: 7500 },
    ]);
    assert.ok(out.length >= 1, 'expected at least one cleaned segment');
    assert.equal(maxEnd(out), 7500,
      'BUG: endMs must be the real utterance end, not the last segment\'s start');
  });

  test('legacy rows without endTimestamp keep the old start-based endMs', () => {
    const out = preprocessTranscript([
      { speaker: 'interviewer', text: 'We reviewed the quarterly budget numbers together.', timestamp: 1000 },
      { speaker: 'interviewer', text: 'Then we assigned owners for every open item.', timestamp: 4000 },
    ]);
    assert.ok(out.length >= 1);
    assert.equal(maxEnd(out), 4000,
      'BUG: without end data, endMs must remain the last segment\'s start (unchanged legacy behavior)');
  });

  test('an endTimestamp earlier than the start is ignored', () => {
    const out = preprocessTranscript([
      { speaker: 'user', text: 'A defensive check against corrupted timing rows.', timestamp: 9000, endTimestamp: 100 },
    ]);
    assert.ok(out.length >= 1);
    assert.equal(maxEnd(out), 9000,
      'BUG: a nonsensical end (before the start) must fall back to the start');
  });
});
