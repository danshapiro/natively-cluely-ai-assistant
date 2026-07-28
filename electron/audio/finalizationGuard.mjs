// Pure finalization-stall/loss decision logic for streaming STT providers
// (2026-07-27 silent-transcript-deletion investigation).
//
// THE BUG: during a real meeting, Deepgram (nova-3 streaming) stopped
// emitting is_final results for ~35s of continuous speech while its INTERIM
// results kept growing (35 -> 445 chars -- the words WERE transcribed and
// shown live in the UI). It then silently reset its interim window and
// emitted a single 106-char is_final covering the entire ~34s audio window:
// the head and tail of the window spliced across two acoustically similar
// anchors ("customers" / "40 customers"), with ~66 words of the middle
// dropped. DeepgramStreamingSTT persists is_final text exclusively (partials
// are display-only), so the loss propagated silently to the transcript.
//
// The client cannot fix Deepgram's server-side re-decode, but it CAN:
//
//   Layer 1 -- FINALIZE WATCHDOG (prevention): while non-empty interims keep
//   a window "pending" but no is_final has arrived for DEFAULT_FINALIZE_
//   WATCHDOG_MS, request a forced finalize (Deepgram's Finalize message
//   flushes the server buffer while its hypothesis still contains the
//   words). At most ONE forced finalize per stalled window -- re-armed only
//   when an is_final arrives.
//
//   Layer 2 -- FINAL-SHRINK GUARD (detection + recovery): track the LONGEST
//   non-empty interim since the last is_final ("maxInterim"). If an is_final
//   arrives that is < FINAL_SHRINK_RATIO of maxInterim AND drops more than
//   FINAL_SHRINK_MIN_DROP_CHARS, the server has demonstrably discarded
//   content its own interims contained -- substitute the maxInterim text
//   (lower polish, but complete; losing 66 words is strictly worse).
//
// THIS MODULE owns ONLY the decisions -- no EventEmitter, no SDK, no real
// timers. DeepgramStreamingSTT.ts owns all I/O: feeding Transcript events
// in, running the real watchdog interval that produces `timeoutTick`,
// calling live.finalize(), and swapping the fragment text it feeds the
// coalescer. Mirrors the utteranceCoalescer.mjs precedent: a pure
// classifier/reducer, unit-tested in isolation, imported directly (no build
// step) by both the TS class and its tests.
//
// Design decisions (see electron/audio/__tests__/finalizationGuard.test.mjs
// for the incident replay and worked examples):
//
//   - Empty/whitespace interims are IGNORED entirely (they're routine during
//     silence): they neither start a stall window nor disturb maxInterim.
//   - Every is_final -- empty or not, substituted or not -- closes the
//     window: resets maxInterim AND re-arms the watchdog. The mic channel
//     emits many empty is_finals; each one is a genuine server finalization.
//   - An EMPTY is_final after a large interim window (> the min-drop floor)
//     DOES trigger substitution: 445 chars of transcribed interim finalizing
//     to nothing is exactly the loss case.
//   - The min-drop floor (80 chars) means short windows (silence/noise
//     scale, maxInterim <= 80) can never trigger recovery, no matter the
//     ratio.
//   - The watchdog clock starts at the FIRST non-empty interim after the
//     last is_final. Idle ticks (nothing pending) are always no-ops.

/**
 * Watchdog window (ms): if a window has been pending (non-empty interims,
 * no is_final) for at least this long, request a forced finalize. In the
 * incident this would have fired ~10s into the 30s stall, while Deepgram's
 * hypothesis still contained the words. Comfortably above Deepgram's normal
 * 3-5s is_final cadence, so it only fires on genuine stalls.
 */
export const DEFAULT_FINALIZE_WATCHDOG_MS = 10_000;

/**
 * A final shorter than this fraction of its window's maxInterim is a shrink
 * candidate. Incident: 106/445 = 24% -- far below. Normal finals run at or
 * near 100% of the last interim.
 */
export const FINAL_SHRINK_RATIO = 0.6;

/**
 * Minimum absolute content drop (chars) for substitution. Also acts as the
 * small-window floor: with maxInterim <= 80 the drop can never exceed 80,
 * so silence/noise-scale windows never trigger recovery.
 */
export const FINAL_SHRINK_MIN_DROP_CHARS = 80;

/**
 * @typedef {{type: 'interim', text: string, nowMs: number}} InterimEvent
 * @typedef {{type: 'final', text: string, nowMs: number}} FinalEvent
 * @typedef {{type: 'timeoutTick', nowMs: number}} GuardTimeoutTickEvent
 * @typedef {InterimEvent | FinalEvent | GuardTimeoutTickEvent} GuardEvent
 *
 * @typedef {{forceFinalize?: boolean, stalledForMs?: number, substituteText?: string}} GuardDecision
 */

export class FinalizationGuard {
  /** @param {{watchdogMs?: number, shrinkRatio?: number, minDropChars?: number}} [options] */
  constructor(options = {}) {
    this.watchdogMs = options.watchdogMs ?? DEFAULT_FINALIZE_WATCHDOG_MS;
    this.shrinkRatio = options.shrinkRatio ?? FINAL_SHRINK_RATIO;
    this.minDropChars = options.minDropChars ?? FINAL_SHRINK_MIN_DROP_CHARS;
    this._resetWindow();
  }

  _resetWindow() {
    /** @type {string} Longest non-empty (trimmed) interim text since the last final. */
    this._maxInterimText = '';
    /** @type {number | undefined} nowMs of the first non-empty interim since the last final. */
    this._windowStartedAtMs = undefined;
    /** @type {boolean} One forced finalize per stalled window. */
    this._finalizeForced = false;
  }

  /**
   * @param {GuardEvent} event
   * @returns {GuardDecision}
   */
  handle(event) {
    switch (event.type) {
      case 'interim':
        return this._handleInterim(event);
      case 'final':
        return this._handleFinal(event);
      case 'timeoutTick':
        return this._handleTick(event);
      default:
        return {};
    }
  }

  /** @param {InterimEvent} event */
  _handleInterim(event) {
    const trimmed = typeof event.text === 'string' ? event.text.trim() : '';
    if (trimmed.length === 0) return {}; // routine silence -- never starts/poisons a window
    if (this._windowStartedAtMs === undefined) this._windowStartedAtMs = event.nowMs;
    if (trimmed.length > this._maxInterimText.length) this._maxInterimText = trimmed;
    return {};
  }

  /** @param {FinalEvent} event */
  _handleFinal(event) {
    const finalTrimmed = typeof event.text === 'string' ? event.text.trim() : '';
    const maxInterim = this._maxInterimText;

    /** @type {GuardDecision} */
    const decision = {};
    const drop = maxInterim.length - finalTrimmed.length;
    if (
      maxInterim.length > 0 &&
      finalTrimmed.length < this.shrinkRatio * maxInterim.length &&
      drop > this.minDropChars
    ) {
      decision.substituteText = maxInterim;
    }

    // EVERY final closes the window: next window is judged independently,
    // and the watchdog re-arms.
    this._resetWindow();
    return decision;
  }

  /** @param {GuardTimeoutTickEvent} event */
  _handleTick(event) {
    if (this._windowStartedAtMs === undefined) return {}; // idle -- nothing pending
    if (this._finalizeForced) return {}; // already forced this window
    const stalledForMs = event.nowMs - this._windowStartedAtMs;
    if (stalledForMs < this.watchdogMs) return {};
    this._finalizeForced = true;
    return { forceFinalize: true, stalledForMs };
  }
}
