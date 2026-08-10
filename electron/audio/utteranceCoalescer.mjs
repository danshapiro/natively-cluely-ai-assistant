// Pure utterance-coalescing decision logic for streaming STT is_final
// fragments (2026-07-20 transcript-quality investigation).
//
// THE BUG: Deepgram's streaming API has a two-tier finalization model.
// `is_final=true` results are Deepgram finalizing its internal audio buffer
// every ~3-5s -- an arbitrary chunk boundary that has nothing to do with
// where the speaker is in a sentence. The REAL "speaker finished a thought"
// signals are `speech_final=true` on a result, or the separate
// `UtteranceEnd` event (both driven by the endpointing/utterance_end_ms
// connection params). Emitting every is_final as its own transcript row
// (the pre-fix behavior) fragments transcripts mid-sentence: "And talk a
// little bit about what's happening in the world, and" / "talk a little bit
// about Tuesday, Wednesday..." land as two separate DB rows/speaker labels
// instead of the one fluent sentence they actually are.
//
// THIS MODULE owns ONLY the decision of what to buffer and when to flush --
// no EventEmitter, no Deepgram SDK, no real timers. DeepgramStreamingSTT.ts
// owns all I/O: feeding real SDK events in, and running the actual
// setTimeout that produces `timeoutTick` events. Mirrors the
// systemAudioHealthClassifier.mjs precedent: a pure classifier/reducer,
// unit-tested in isolation, imported directly (no build step) by both the
// TS class and its tests.
//
// Design decisions (see electron/audio/__tests__/UtteranceCoalescer.test.mjs
// for the full bug narrative and worked examples):
//
//   - Confidence: the emitted utterance's confidence is the MEAN of its
//     fragment confidences (simple, deterministic; matches how downstream
//     consumers already treat confidence as a single scalar per row).
//   - startedAtMs: the nowMs of the FIRST fragment in the pending buffer --
//     downstream DB rows should carry the utterance's START time, not the
//     time its LAST buffer-boundary fragment happened to arrive.
//   - Empty-text is_final fragments are skipped (never appended, never
//     start a pending buffer on their own) -- but an empty fragment with
//     speech_final=true still triggers a flush of whatever IS pending. A
//     naive `if (!transcript) return;` guard (the actual pre-fix bug) would
//     eat that flush signal and leave real content stuck in the buffer.
//   - Speaker change (diarize mode only): a new is_final fragment whose
//     speakerId differs from the pending speaker flushes the OLD speaker's
//     pending utterance and starts a fresh pending buffer for the new
//     speaker. KNOWN LIMIT: if the SAME result that changes speaker also
//     carries speech_final=true, only the flushed (old-speaker) utterance is
//     emitted from that handle() call -- the newly-started buffer waits for
//     the next flush signal. This combination is not expected in practice
//     (Deepgram's speech_final reflects endpointing/pause timing, which
//     does not coincide with a mid-result dominant-speaker-index change),
//     and handle() intentionally returns at most one utterance per call.
//   - Safety timeout: measured from the MOST RECENT fragment's nowMs, not
//     the first -- a fragment arriving resets the clock. The host re-arms
//     its real setTimeout on every fragment, but this module re-checks the
//     elapsed time itself so a stale/late-firing timeoutTick can never flush
//     early relative to a fragment that arrived in between.
//   - Partials (isFinal=false) pass through completely unchanged (text,
//     confidence, speakerId) and never touch the pending final buffer --
//     live UI needs the immediate preview; buffering it would only delay
//     what the user sees while they're still mid-sentence.

/**
 * Safety-timeout window (ms): if no new is_final fragment arrives within
 * this many ms of the last one, and something is pending, flush it. Guards
 * against a speaker trailing off without a speech_final/UtteranceEnd ever
 * arriving (e.g. the connection drops, or Deepgram's endpointing logic
 * simply never fires for that gap). 5s is comfortably longer than
 * Deepgram's own ~3-5s buffer-boundary cadence, so it only fires when
 * something has actually gone quiet, not on ordinary chunk boundaries.
 */
export const DEFAULT_UTTERANCE_TIMEOUT_MS = 5000;

/**
 * @typedef {{type: 'result', text: string, isFinal: boolean, speechFinal?: boolean, speakerId?: string, confidence?: number, nowMs: number, audioStartMs?: number, audioEndMs?: number}} ResultEvent
 * @typedef {{type: 'utteranceEnd', nowMs: number}} UtteranceEndEvent
 * @typedef {{type: 'timeoutTick', nowMs: number}} TimeoutTickEvent
 * @typedef {{type: 'flushHard', nowMs?: number}} FlushHardEvent
 * @typedef {ResultEvent | UtteranceEndEvent | TimeoutTickEvent | FlushHardEvent} CoalescerEvent
 *
 * @typedef {{text: string, confidence: number, speakerId?: string}} PartialOutput
 * @typedef {{text: string, confidence: number, speakerId?: string, startedAtMs: number, endedAtMs: number}} UtteranceOutput
 * @typedef {{partial?: PartialOutput, utterance?: UtteranceOutput}} CoalescerOutput
 */

export class UtteranceCoalescer {
  /** @param {{timeoutMs?: number}} [options] */
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_UTTERANCE_TIMEOUT_MS;
    this._resetPending();
  }

  _resetPending() {
    /** @type {string[]} */
    this._pendingTexts = [];
    /** @type {number[]} */
    this._pendingConfidences = [];
    /** @type {string | undefined} */
    this._pendingSpeakerId = undefined;
    /** @type {number | undefined} */
    this._pendingStartedAtMs = undefined;
    /** @type {number | undefined} */
    this._lastFragmentAtMs = undefined;
    // Provider audio-clock offsets (ms) covering the pending utterance:
    // first fragment's first-word start, and the max last-word end seen.
    // Optional -- only set when the provider passes word offsets on results.
    /** @type {number | undefined} */
    this._pendingAudioStartMs = undefined;
    /** @type {number | undefined} */
    this._pendingAudioEndMs = undefined;
  }

  _hasPending() {
    return this._pendingTexts.length > 0;
  }

  /** @returns {UtteranceOutput | undefined} */
  _takeUtterance() {
    if (!this._hasPending()) return undefined;
    const text = this._pendingTexts.join(' ');
    const confidence = this._pendingConfidences.reduce((sum, c) => sum + c, 0) / this._pendingConfidences.length;
    const startedAtMs = /** @type {number} */ (this._pendingStartedAtMs);
    // endedAtMs: prefer real audio duration (last word end - first word start,
    // added onto startedAtMs so start and end share the same receipt-latency
    // bias and the span is a true audio duration). Fall back to the last TEXT
    // fragment's receipt time. Guard against a provider audio-clock reset
    // (mid-utterance reconnect) producing a nonsensical span.
    let endedAtMs = /** @type {number} */ (this._lastFragmentAtMs);
    if (
      this._pendingAudioStartMs !== undefined &&
      this._pendingAudioEndMs !== undefined &&
      this._pendingAudioEndMs > this._pendingAudioStartMs
    ) {
      endedAtMs = startedAtMs + (this._pendingAudioEndMs - this._pendingAudioStartMs);
    }
    if (endedAtMs < startedAtMs) endedAtMs = startedAtMs;
    const utterance = {
      text,
      confidence,
      ...(this._pendingSpeakerId !== undefined ? { speakerId: this._pendingSpeakerId } : {}),
      startedAtMs,
      endedAtMs,
    };
    this._resetPending();
    return utterance;
  }

  _appendFragment(text, confidence, speakerId, nowMs, audioStartMs, audioEndMs) {
    this._pendingTexts.push(text);
    this._pendingConfidences.push(confidence ?? 1.0);
    // Only overwrite the pending speaker when this fragment actually carries
    // one. A fragment with speakerId===undefined (e.g. dominantSpeakerIndex
    // came back undefined for words present in diarize mode) must not erase
    // the speaker already established by an earlier fragment in this buffer.
    this._pendingSpeakerId = speakerId ?? this._pendingSpeakerId;
    if (this._pendingStartedAtMs === undefined) this._pendingStartedAtMs = nowMs;
    this._lastFragmentAtMs = nowMs;
    // Track the audio-clock span across fragments. First usable start wins;
    // end is the LAST usable end seen -- results arrive in audio order, and a
    // value that jumps backwards (provider reconnect reset the audio clock)
    // then trips the span validity guard in _takeUtterance instead of
    // silently keeping a stale pre-reset end.
    if (typeof audioStartMs === 'number' && Number.isFinite(audioStartMs) && this._pendingAudioStartMs === undefined) {
      this._pendingAudioStartMs = audioStartMs;
    }
    if (typeof audioEndMs === 'number' && Number.isFinite(audioEndMs)) {
      this._pendingAudioEndMs = audioEndMs;
    }
  }

  /**
   * @param {CoalescerEvent} event
   * @returns {CoalescerOutput}
   */
  handle(event) {
    switch (event.type) {
      case 'result':
        return this._handleResult(event);
      case 'utteranceEnd':
        return { utterance: this._hasPending() ? this._takeUtterance() : undefined };
      case 'timeoutTick': {
        if (!this._hasPending()) return {};
        const elapsed = event.nowMs - /** @type {number} */ (this._lastFragmentAtMs);
        if (elapsed < this.timeoutMs) return {};
        return { utterance: this._takeUtterance() };
      }
      case 'flushHard':
        return { utterance: this._hasPending() ? this._takeUtterance() : undefined };
      default:
        return {};
    }
  }

  /** @param {ResultEvent} event */
  _handleResult(event) {
    const { text, isFinal, speechFinal, speakerId, confidence, nowMs } = event;

    if (!isFinal) {
      // Partial: pass through unchanged, never touch the pending buffer.
      return { partial: { text, confidence: confidence ?? 1.0, ...(speakerId !== undefined ? { speakerId } : {}) } };
    }

    /** @type {UtteranceOutput | undefined} */
    let flushedFromSpeakerChange;
    if (
      speakerId !== undefined &&
      this._pendingSpeakerId !== undefined &&
      speakerId !== this._pendingSpeakerId &&
      this._hasPending()
    ) {
      flushedFromSpeakerChange = this._takeUtterance();
    }

    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (trimmed.length > 0) {
      this._appendFragment(trimmed, confidence, speakerId, nowMs, event.audioStartMs, event.audioEndMs);
    }

    if (flushedFromSpeakerChange) {
      // Known limit (see module header): a same-result speaker change +
      // speech_final only ever emits the flushed OLD-speaker utterance from
      // this call. The newly-started buffer (if this fragment had text)
      // waits for the next flush signal.
      return { utterance: flushedFromSpeakerChange };
    }

    if (speechFinal) {
      return { utterance: this._hasPending() ? this._takeUtterance() : undefined };
    }

    return {};
  }
}
