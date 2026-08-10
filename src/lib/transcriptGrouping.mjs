/**
 * Pure display-layer grouping of consecutive same-speaker transcript rows
 * into prose blocks (unit-tested).
 *
 * Utterance coalescing (da9f7de, 2026-07-20) fixed mid-sentence fragmentation
 * at the DATA layer: persisted rows are now real utterances instead of
 * arbitrary ~3-5s Deepgram buffer-boundary chunks. But a person talking for
 * a while still produces many utterances (every pause >= endpointing ends
 * one), so the meeting transcript VIEW still rendered one "Speaker N / time"
 * labeled block per row. This module groups consecutive rows from the SAME
 * speaker within a small time gap into a single prose block for DISPLAY
 * ONLY -- it does not change, merge, or migrate any persisted data. Callers
 * re-run this over the same underlying rows on every render.
 */

/**
 * Presentation-tuning knob: how large a gap (ms) between two consecutive
 * same-speaker rows is still considered "the same train of thought" and
 * merged into one prose block. This is purely a rendering choice -- not a
 * fact about the audio -- so it's fine to retune without touching stored
 * data. 30s comfortably spans normal mid-thought pauses (well above
 * Deepgram's utterance_end_ms) while still splitting genuinely separate
 * turns taken later in the same speaker's stretch.
 */
export const GROUP_GAP_MS = 30000;

/**
 * Group consecutive same-speaker transcript entries into prose blocks.
 *
 * @param {{speaker: unknown, text: string, timestamp: number, endTimestamp?: number}[]} entries
 * @param {{groupGapMs?: number}} [opts]
 * @returns {{speaker: unknown, timestamp: number, text: string}[]}
 */
export function groupTranscriptEntries(entries, opts = {}) {
  const groupGapMs = opts.groupGapMs ?? GROUP_GAP_MS;
  /** @type {{speaker: unknown, timestamp: number, texts: string[], lastTimestamp: number}[]} */
  const blocks = [];

  for (const entry of entries) {
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (text.length === 0) continue; // skip empty/whitespace-only rows entirely

    // A row's end: its real utterance end when sane (segment end timestamps,
    // 2026-08-09), else its start -- which is exactly the legacy behavior.
    const entryEnd = typeof entry.endTimestamp === 'number' && entry.endTimestamp >= entry.timestamp
      ? entry.endTimestamp
      : entry.timestamp;

    const last = blocks[blocks.length - 1];
    const withinGap = last !== undefined && (entry.timestamp - last.lastTimestamp) <= groupGapMs;
    if (last !== undefined && last.speaker === entry.speaker && withinGap) {
      last.texts.push(text);
      last.lastTimestamp = Math.max(last.lastTimestamp, entryEnd);
    } else {
      blocks.push({ speaker: entry.speaker, timestamp: entry.timestamp, texts: [text], lastTimestamp: entryEnd });
    }
  }

  return blocks.map((block) => ({
    speaker: block.speaker,
    timestamp: block.timestamp,
    endTimestamp: block.lastTimestamp,
    text: block.texts.join(' '),
  }));
}

/**
 * Find the block whose time RANGE [timestamp, endTimestamp] is nearest to a
 * target timestamp -- used to scroll an evidence citation to the correct
 * grouped prose block. A grouped block spans a range, not a point: comparing
 * only against `timestamp` (the block's first-entry time) would make a quote
 * landing deep inside a long block measure as "closer" to the START of the
 * NEXT block and scroll to the wrong speaker's paragraph. A target timestamp
 * that falls WITHIN a block's range is always an exact (distance-0) match
 * for that block; otherwise distance is measured to the nearer of the two
 * range edges.
 *
 * @param {{timestamp: number, endTimestamp: number}[]} blocks
 * @param {number | null | undefined} ts
 * @returns {number} index of the nearest block, or -1 if blocks is empty or ts is nullish
 */
export function findNearestBlockIndex(blocks, ts) {
  if (ts == null || blocks.length === 0) return -1;

  let bestIdx = -1;
  let bestDistance = Infinity;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx];
    const start = block.timestamp;
    const end = block.endTimestamp;
    const distance = ts >= start && ts <= end ? 0 : Math.min(Math.abs(ts - start), Math.abs(ts - end));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIdx = idx;
    }
  }
  return bestIdx;
}
