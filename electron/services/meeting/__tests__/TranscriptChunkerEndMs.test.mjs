// Segment end timestamps (2026-08-09): the notes-path chunker's
// timeRange.endMs must use real segment end times when available instead of
// the last segment's start. Loads COMPILED modules from dist-electron --
// run `npm run build:electron` first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../../dist-electron/electron/services/meeting');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);
const { TranscriptNormalizer } = await load('TranscriptNormalizer.js');
const { TranscriptChunker } = await load('TranscriptChunker.js');

const CHUNKER_OPTS = { chunkTargetTokens: 200, overlapTargetTokens: 40, shortTranscriptThresholdTokens: 100 };

describe('TranscriptNormalizer endTimestamp threading', () => {
  test('normalize preserves a sane endTimestamp on the segment', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'We agreed to ship the migration next week.', timestamp: 1000, endTimestamp: 4000 },
    ]);
    assert.equal(normalized.segments.length, 1);
    assert.equal(normalized.segments[0].timestamp, 1000);
    assert.equal(normalized.segments[0].endTimestamp, 4000,
      'BUG: normalize() must carry endTimestamp through to NormalizedTranscriptSegment');
  });

  test('normalize drops a nonsensical endTimestamp (before the start)', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'Defensive check against corrupted timing rows.', timestamp: 9000, endTimestamp: 5 },
    ]);
    assert.equal(normalized.segments[0].endTimestamp, undefined,
      'BUG: an end before the start must be discarded, leaving consumers on the start fallback');
  });
});

describe('TranscriptChunker timeRange endMs', () => {
  test('chunk endMs is the max real segment end, not the last start', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'First we walked through the incident timeline in detail.', timestamp: 1000, endTimestamp: 6000 },
      { speaker: 'user', text: 'Then I presented the remediation proposal to the group.', timestamp: 7000, endTimestamp: 12500 },
    ]);
    const chunks = new TranscriptChunker(CHUNKER_OPTS).chunk(normalized);
    assert.ok(chunks.length >= 1, 'expected at least one chunk');
    const lastRange = chunks[chunks.length - 1].timeRange;
    assert.equal(lastRange.startMs, 1000);
    assert.equal(lastRange.endMs, 12500,
      'BUG: timeRange.endMs must be the real end of the last segment, not its start');
  });

  test('segments without ends keep the old start-based endMs', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'First we walked through the incident timeline in detail.', timestamp: 1000 },
      { speaker: 'user', text: 'Then I presented the remediation proposal to the group.', timestamp: 7000 },
    ]);
    const chunks = new TranscriptChunker(CHUNKER_OPTS).chunk(normalized);
    const lastRange = chunks[chunks.length - 1].timeRange;
    assert.equal(lastRange.endMs, 7000,
      'BUG: legacy behavior (endMs = max start) must be preserved when no ends exist');
  });
});
