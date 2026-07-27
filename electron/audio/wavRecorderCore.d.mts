// Type declarations for wavRecorderCore.mjs (pure WAV-header / chunk-accounting
// logic for the debug meeting-audio recorder). Hand-written for the same reason
// utteranceCoalescer.d.mts and systemAudioHealthClassifier.d.mts exist: the
// .mjs's JSDoc types are not otherwise visible to TypeScript call sites
// without unverified `as` casts.

export interface ChannelState {
  bytesWritten: number;
  sampleRate: number | null;
  firstChunkAtMs: number | null;
}

export interface HeaderPatch {
  offset: number;
  value: number;
}

export interface ChannelMeta {
  sampleRate: number | null;
  firstChunkAt: string | null;
  bytesWritten: number;
}

export interface RecordingMeta {
  meetingId: string | null;
  channels: {
    system: ChannelMeta | null;
    mic: ChannelMeta | null;
  };
}

export const WAV_HEADER_BYTES: number;
export function buildWavHeader(opts: { sampleRate: number; dataBytes?: number }): Buffer;
export function buildHeaderPatches(dataBytes: number): HeaderPatch[];
export function initChannelState(): ChannelState;
export function noteChunk(
  state: ChannelState,
  chunkByteLength: number,
  sampleRate: number,
  nowMs: number,
): ChannelState;
export function formatRecordingDirName(date: Date): string;
export function buildMeta(opts: {
  meetingId: string | null;
  channels: { system: ChannelState | null; mic: ChannelState | null };
}): RecordingMeta;
