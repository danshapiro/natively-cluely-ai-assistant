// Pure decision logic for ElevenLabs Scribe v2 Realtime committed-transcript
// messages (same "pure .mjs, unit-tested in isolation" pattern as
// utteranceCoalescer.mjs). With include_timestamps=true the API sends
// committed_transcript_with_timestamps messages carrying per-word timing
// (words[]: {text, start, end, type}, start/end in SECONDS relative to the
// audio stream), documented as "Sent after the committed transcript" -- so
// both variants normally arrive, plain first. This gate makes exactly ONE
// emit decision per commit across all three runtime realities (plain-only,
// timestamped-only, both):
//   - Until a timestamped message has been seen, plain commits emit.
//   - Once one HAS been seen (latch), plain commits are skipped -- their
//     timestamped twin carries the emission (and the timing).
//   - A timestamped message is suppressed as a sibling duplicate ONLY when
//     the immediately-preceding EMITTED message was a plain commit with
//     identical text whose sibling slot is unconsumed (one-shot, structural).
//     Deliberately NOT time-based: docs give no sibling-gap bound, and a
//     text+time window silently swallows genuine repeated utterances
//     ("Yeah." ... "Yeah." can legitimately commit within seconds under
//     documented VAD settings). Worst case for the structural rule under
//     contra-documented ordering is one visible duplicate -- recoverable,
//     unlike silent speech loss.
// Timing semantics: endedAtMs = commit receipt time (the commit fires right
// after speech ends, so receipt ~= true end + network latency); startedAtMs =
// receipt time minus the word-span duration, when words are usable. Both
// carry the same latency bias, so the span is a true audio duration.

/**
 * Extract the utterance's audio span from a words[] payload, in ms.
 * Entries with type 'spacing'/'audio_event' are ignored; entries without a
 * type are accepted (defensive against payload drift).
 * @param {unknown} words
 * @returns {{startMs: number, endMs: number} | undefined}
 */
export function extractWordSpanMs(words) {
  if (!Array.isArray(words) || words.length === 0) return undefined;
  let startS;
  let endS;
  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const type = /** @type {any} */ (w).type;
    if (type !== undefined && type !== 'word') continue;
    const s = /** @type {any} */ (w).start;
    const e = /** @type {any} */ (w).end;
    if (typeof s === 'number' && Number.isFinite(s)) startS = startS === undefined ? s : Math.min(startS, s);
    if (typeof e === 'number' && Number.isFinite(e)) endS = endS === undefined ? e : Math.max(endS, e);
  }
  if (startS === undefined || endS === undefined || endS < startS) return undefined;
  return { startMs: Math.round(startS * 1000), endMs: Math.round(endS * 1000) };
}

export class ElevenLabsCommitGate {
  constructor() {
    this._timestampedSeen = false;
    /** @type {{text: string, kind: 'plain' | 'timestamped', siblingConsumed: boolean} | undefined} */
    this._lastEmit = undefined;
  }

  /**
   * @param {{kind: 'plain' | 'timestamped', text: string, words?: unknown, nowMs: number}} event
   * @returns {{emit?: {text: string, startedAtMs?: number, endedAtMs: number}}}
   */
  handle(event) {
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    if (text.length === 0) return {};
    if (event.kind === 'timestamped') {
      this._timestampedSeen = true;
      // One-shot structural sibling dedup: suppress ONLY the timestamped twin
      // of the immediately-preceding emitted PLAIN commit (docs: the
      // timestamped variant is sent after the plain one). Never suppress a
      // second timestamped message -- identical text again is a genuine
      // repeat utterance, not a sibling.
      if (
        this._lastEmit !== undefined &&
        this._lastEmit.kind === 'plain' &&
        !this._lastEmit.siblingConsumed &&
        this._lastEmit.text === text
      ) {
        this._lastEmit.siblingConsumed = true;
        return {};
      }
      return { emit: this._buildEmit(text, 'timestamped', event.words, event.nowMs) };
    }
    // kind === 'plain': once the API is known to send timestamped variants,
    // the timestamped twin carries the emission.
    if (this._timestampedSeen) return {};
    return { emit: this._buildEmit(text, 'plain', undefined, event.nowMs) };
  }

  _buildEmit(text, kind, words, nowMs) {
    this._lastEmit = { text, kind, siblingConsumed: false };
    const span = extractWordSpanMs(words);
    if (span && span.endMs > span.startMs) {
      return { text, startedAtMs: nowMs - (span.endMs - span.startMs), endedAtMs: nowMs };
    }
    return { text, endedAtMs: nowMs };
  }
}
