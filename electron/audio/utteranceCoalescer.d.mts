// Type declarations for utteranceCoalescer.mjs (pure is_final-fragment
// coalescing decision logic for streaming STT providers, starting with
// Deepgram). Hand-written for the same reason systemAudioHealthClassifier.d.mts
// and discoveryPollPlanner.d.mts exist: the .mjs's JSDoc types are not
// otherwise visible to TypeScript call sites without unverified `as` casts.

export interface ResultEvent {
  type: 'result';
  text: string;
  isFinal: boolean;
  /** Deepgram's real end-of-utterance signal on a result (vs. is_final's arbitrary buffer-boundary signal). */
  speechFinal?: boolean;
  speakerId?: string;
  confidence?: number;
  nowMs: number;
  /** Provider audio-clock offset (ms) of this fragment's first word. Optional; used to derive a real utterance duration. */
  audioStartMs?: number;
  /** Provider audio-clock offset (ms) of this fragment's last word. Optional; used to derive a real utterance duration. */
  audioEndMs?: number;
}

export interface UtteranceEndEvent {
  type: 'utteranceEnd';
  nowMs: number;
}

export interface TimeoutTickEvent {
  type: 'timeoutTick';
  nowMs: number;
}

export interface FlushHardEvent {
  type: 'flushHard';
  nowMs?: number;
}

export type CoalescerEvent = ResultEvent | UtteranceEndEvent | TimeoutTickEvent | FlushHardEvent;

export interface PartialOutput {
  text: string;
  confidence: number;
  speakerId?: string;
}

export interface UtteranceOutput {
  text: string;
  confidence: number;
  speakerId?: string;
  startedAtMs: number;
  /**
   * End of the utterance (epoch ms). Word-offset-derived audio duration added
   * to startedAtMs when the provider supplied offsets; otherwise the receipt
   * time of the last text-bearing fragment. Never less than startedAtMs.
   */
  endedAtMs: number;
}

export interface CoalescerOutput {
  partial?: PartialOutput;
  utterance?: UtteranceOutput;
}

export interface UtteranceCoalescerOptions {
  /** Safety-timeout window (ms), measured from the most recent fragment. Defaults to DEFAULT_UTTERANCE_TIMEOUT_MS. */
  timeoutMs?: number;
}

export const DEFAULT_UTTERANCE_TIMEOUT_MS: number;

export class UtteranceCoalescer {
  constructor(options?: UtteranceCoalescerOptions);
  handle(event: CoalescerEvent): CoalescerOutput;
}
