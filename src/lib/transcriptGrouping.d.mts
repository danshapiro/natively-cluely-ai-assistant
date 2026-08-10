export const GROUP_GAP_MS: number;

export interface TranscriptGroupEntry<S = string> {
  speaker: S;
  text: string;
  timestamp: number;
  /** End of utterance (epoch ms); absent on legacy rows. */
  endTimestamp?: number;
}

export interface TranscriptGroupBlock<S = string> {
  speaker: S;
  timestamp: number;
  endTimestamp: number;
  text: string;
}

export function groupTranscriptEntries<S = string>(
  entries: TranscriptGroupEntry<S>[],
  opts?: { groupGapMs?: number },
): TranscriptGroupBlock<S>[];

export function findNearestBlockIndex(
  blocks: { timestamp: number; endTimestamp: number }[],
  ts: number | null | undefined,
): number;
