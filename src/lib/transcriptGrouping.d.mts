export const GROUP_GAP_MS: number;

export interface TranscriptGroupEntry<S = string> {
  speaker: S;
  text: string;
  timestamp: number;
}

export interface TranscriptGroupBlock<S = string> {
  speaker: S;
  timestamp: number;
  text: string;
}

export function groupTranscriptEntries<S = string>(
  entries: TranscriptGroupEntry<S>[],
  opts?: { groupGapMs?: number },
): TranscriptGroupBlock<S>[];
