export type SystemAudioHealthEvent =
  | { kind: 'capture-started'; nowMs: number }
  | { kind: 'capture-stopped'; nowMs: number }
  | { kind: 'chunk'; nowMs: number; chunk: Buffer }
  | { kind: 'watchdog-tick'; nowMs: number }
  | { kind: 'same-device-route-detected'; nowMs: number; device: string }
  | { kind: 'open-failed'; nowMs: number; message?: string };

export type SystemAudioHealthDecision =
  | { type: 'none' }
  | { type: 'log'; level: 'warn' | 'info'; reason: string; message: string; gapMs?: number }
  | {
      type: 'warn-user';
      reason: 'same-device-input-output';
      device: string;
      terminal: false;
      stuck: true;
    }
  | {
      type: 'warn-user';
      reason: 'failed-to-open';
      terminal: true;
      stuck: false;
      message: string;
    }
  | {
      type: 'warn-user';
      reason: 'no-chunks-ever-received';
      terminal: false;
      stuck: true;
      message: string;
    }
  | {
      type: 'warn-user';
      reason: 'sustained-zero-valued-silence';
      terminal: false;
      stuck: true;
      message: string;
    };

export interface SystemAudioHealthClassifierOptions {
  watchdogMs?: number;
  zeroObservationMs?: number;
  meaningfulPeakToPeak?: number;
  interChunkGapLogMs?: number;
  stuckEscalationMs?: number;
  /**
   * Pre-proven start state (design Section 5): a side proven in a previous
   * session (persisted per-side, Task 3.9) skips all pre-first-sound
   * silence monitoring from construction onward.
   */
  proven?: boolean;
}

export class SystemAudioHealthClassifier {
  static supportedEventKinds: readonly string[];
  constructor(options?: SystemAudioHealthClassifierOptions);
  /**
   * True once this side has heard real (non-zero) sound, this session or
   * pre-proven via constructor options. Read-only from callers' perspective;
   * the classifier itself flips it internally on first meaningful signal.
   */
  readonly proven: boolean;
  reset(): void;
  handle(event: SystemAudioHealthEvent): SystemAudioHealthDecision;
}

export function peakToPeakInt16LE(chunk: Buffer): number;
