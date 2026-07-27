// Pure WAV/recording bookkeeping logic for the debug meeting-audio recorder
// (docs/designs/meeting-audio-recording.md). Motivation: on 2026-07-27 a
// Deepgram server-side finalization bug silently deleted ~66 words from a
// meeting transcript; with no source audio there was no way to re-transcribe
// or build a regression eval. With debugRecordMeetings on, every meeting
// produces per-channel WAVs that plug directly into the fixture/eval harness
// (IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER).
//
// THIS MODULE owns ONLY pure computation -- header bytes, header length-field
// patches, per-channel chunk accounting, recording-directory naming, and
// meta.json assembly. MeetingAudioRecorder.ts owns all fs I/O. Mirrors the
// utteranceCoalescer.mjs precedent: a pure module, unit-tested in isolation
// (no build step), imported directly by the TS class and its tests.
//
// Format: the canonical 44-byte RIFF header for PCM16 mono (audioFormat=1),
// the exact layout parseWavFile (FixtureCapture.ts) accepts and the same
// byte offsets used by the repo's one-shot writers (RestSTT.ts,
// OpenAIStreamingSTT.ts, ipcHandlers.ts). The recorder writes the header
// with dataBytes=0 up front and patches offsets 4 and 40 on stop, so a
// crash mid-meeting leaves a recoverable file (all PCM bytes present).

export const WAV_HEADER_BYTES = 44;

/**
 * Build a canonical 44-byte PCM16 mono WAV header.
 * @param {{sampleRate: number, dataBytes?: number}} opts
 * @returns {Buffer}
 */
export function buildWavHeader({ sampleRate, dataBytes = 0 }) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error(`buildWavHeader: invalid sampleRate ${sampleRate}`);
  }
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // fmt chunk size (plain PCM)
  header.writeUInt16LE(1, 20); // audioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // numChannels = 1 (mono)
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byteRate = sampleRate * blockAlign
  header.writeUInt16LE(2, 32); // blockAlign = 1 channel * 16 bits / 8
  header.writeUInt16LE(16, 34); // bitsPerSample (s16le)
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * The two length-field patches stop() must apply once total data bytes are
 * known. Pure computation so the offsets/values are unit-testable; the
 * caller performs the positioned writes.
 * @param {number} dataBytes
 * @returns {{offset: number, value: number}[]}
 */
export function buildHeaderPatches(dataBytes) {
  return [
    { offset: 4, value: 36 + dataBytes },
    { offset: 40, value: dataBytes },
  ];
}

/**
 * @typedef {{bytesWritten: number, sampleRate: number | null, firstChunkAtMs: number | null}} ChannelState
 */

/** @returns {ChannelState} */
export function initChannelState() {
  return { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null };
}

/**
 * Account for one written chunk. Returns a NEW state (reducer style);
 * sampleRate and firstChunkAtMs latch on the channel's first chunk only.
 * @param {ChannelState} state
 * @param {number} chunkByteLength
 * @param {number} sampleRate
 * @param {number} nowMs
 * @returns {ChannelState}
 */
export function noteChunk(state, chunkByteLength, sampleRate, nowMs) {
  return {
    bytesWritten: state.bytesWritten + chunkByteLength,
    sampleRate: state.sampleRate ?? sampleRate,
    firstChunkAtMs: state.firstChunkAtMs ?? nowMs,
  };
}

/**
 * Recording directory name, per the design doc: <yyyy-MM-dd-HHmmss> local time.
 * @param {Date} date
 * @returns {string}
 */
export function formatRecordingDirName(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

/**
 * Assemble the meta.json object: meeting id (null until MeetingPersistence
 * mints one at meeting stop), plus per-channel sample rate and first-chunk
 * wall-clock timestamp (ISO). bytesWritten is included so evals can
 * sanity-check truncated (crashed) recordings.
 * @param {{meetingId: string | null, channels: {system: ChannelState | null, mic: ChannelState | null}}} opts
 */
export function buildMeta({ meetingId, channels }) {
  const channelMeta = (state) =>
    state === null
      ? null
      : {
          sampleRate: state.sampleRate,
          firstChunkAt:
            state.firstChunkAtMs === null ? null : new Date(state.firstChunkAtMs).toISOString(),
          bytesWritten: state.bytesWritten,
        };
  return {
    meetingId,
    channels: {
      system: channelMeta(channels.system),
      mic: channelMeta(channels.mic),
    },
  };
}
