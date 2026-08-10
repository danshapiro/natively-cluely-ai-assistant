// Type declarations for elevenLabsCommitGate.mjs (pure committed-transcript
// emit-decision logic for ElevenLabs Scribe v2 Realtime). Hand-written for
// the same reason utteranceCoalescer.d.mts exists: the .mjs's JSDoc types are
// not otherwise visible to TypeScript call sites.

export interface CommitGateEvent {
  kind: 'plain' | 'timestamped';
  text: string;
  /** The raw words[] payload from a *_with_timestamps message, if any. */
  words?: unknown;
  nowMs: number;
}

export interface CommitGateEmit {
  text: string;
  /** Receipt time minus the word-span duration; only set when words were usable. */
  startedAtMs?: number;
  /** Commit receipt time (epoch ms) — the end-of-utterance approximation. */
  endedAtMs: number;
}

export interface CommitGateOutput {
  emit?: CommitGateEmit;
}

export function extractWordSpanMs(words: unknown): { startMs: number; endMs: number } | undefined;

export class ElevenLabsCommitGate {
  constructor();
  handle(event: CommitGateEvent): CommitGateOutput;
}
