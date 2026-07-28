// Type declarations for finalizationGuard.mjs (pure finalization-stall/loss
// decision logic for streaming STT providers, starting with Deepgram).
// Hand-written for the same reason utteranceCoalescer.d.mts and
// systemAudioHealthClassifier.d.mts exist: the .mjs's JSDoc types are not
// otherwise visible to TypeScript call sites without unverified `as` casts.

export interface InterimEvent {
  type: 'interim';
  text: string;
  nowMs: number;
}

export interface FinalEvent {
  type: 'final';
  text: string;
  nowMs: number;
}

export interface GuardTimeoutTickEvent {
  type: 'timeoutTick';
  nowMs: number;
}

export type GuardEvent = InterimEvent | FinalEvent | GuardTimeoutTickEvent;

export interface GuardDecision {
  /** Layer 1: the host should call finalize() to force the server to flush its buffer. */
  forceFinalize?: boolean;
  /** How long the window had been stalled when forceFinalize was decided (for the host's log line). */
  stalledForMs?: number;
  /** Layer 2: the final demonstrably dropped content its own interims contained -- feed THIS text to the coalescer instead. */
  substituteText?: string;
}

export interface FinalizationGuardOptions {
  /** Stall window (ms) before a forced finalize is requested. Defaults to DEFAULT_FINALIZE_WATCHDOG_MS. */
  watchdogMs?: number;
  /** A final below this fraction of maxInterim is a shrink candidate. Defaults to FINAL_SHRINK_RATIO. */
  shrinkRatio?: number;
  /** Minimum absolute content drop (chars) for substitution. Defaults to FINAL_SHRINK_MIN_DROP_CHARS. */
  minDropChars?: number;
}

export const DEFAULT_FINALIZE_WATCHDOG_MS: number;
export const FINAL_SHRINK_RATIO: number;
export const FINAL_SHRINK_MIN_DROP_CHARS: number;

export class FinalizationGuard {
  constructor(options?: FinalizationGuardOptions);
  handle(event: GuardEvent): GuardDecision;
}
