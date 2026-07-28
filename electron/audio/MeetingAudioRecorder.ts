// Debug meeting-audio recorder (docs/designs/meeting-audio-recording.md).
//
// With "debugRecordMeetings": true in settings.json, streams the exact bytes
// handed to stt.write() into two per-channel mono WAVs (system.wav / mic.wav)
// plus a meta.json, so a meeting can be replayed through the STT pipeline as
// a local eval via IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER (FixtureRun.ts).
//
// THIS MODULE owns all fs I/O and the recorder lifecycle. All pure logic --
// WAV header construction, length-field patching, per-channel chunk
// accounting, directory naming, meta.json assembly -- lives in
// wavRecorderCore.mjs (unit-tested with no build step), mirroring the
// utteranceCoalescer.mjs / DeepgramStreamingSTT.ts ownership split.
//
// Strictly best-effort: any fs failure logs loudly, tears the recorder down,
// fires onFailure once (so main.ts can clear the UI indicator), and never
// throws into the audio path.
//
// Deliberately imports nothing from 'electron' so the compiled dist-electron
// output stays loadable from plain `node --test`
// (see __tests__/MeetingAudioRecorder.test.mjs).

import * as fs from 'fs';
import * as path from 'path';
import {
  buildWavHeader,
  buildHeaderPatches,
  initChannelState,
  noteChunk,
  formatRecordingDirName,
  buildMeta,
} from './wavRecorderCore.mjs';
import type { ChannelState } from './wavRecorderCore.mjs';

export type RecordingChannel = 'system' | 'mic';

export interface MeetingAudioRecorderOptions {
  /** Parent directory; the recorder creates <baseDir>/<yyyy-MM-dd-HHmmss>/ inside it. */
  baseDir: string;
  /** Fired at most once, after the recorder has torn itself down following an fs failure. */
  onFailure?: (err: Error) => void;
}

interface ChannelFile {
  fd: number;
  state: ChannelState;
}

const CHANNEL_FILENAMES: Record<RecordingChannel, string> = {
  system: 'system.wav',
  mic: 'mic.wav',
};

export class MeetingAudioRecorder {
  private readonly baseDir: string;
  private readonly onFailure?: (err: Error) => void;
  private _directory: string | null = null;
  private channels: Partial<Record<RecordingChannel, ChannelFile>> = {};
  private meetingId: string | null = null;
  private _active = false;
  private failed = false;
  // One loud log per channel when a rate-mismatched chunk is dropped -- the
  // condition persists for a whole capture instance, so per-chunk logging
  // would flood at ~50 lines/s.
  private rateMismatchWarned: Partial<Record<RecordingChannel, boolean>> = {};

  constructor(options: MeetingAudioRecorderOptions) {
    this.baseDir = options.baseDir;
    this.onFailure = options.onFailure;
  }

  public get directory(): string | null {
    return this._directory;
  }

  public get active(): boolean {
    return this._active;
  }

  /**
   * Create the recording directory and initial meta.json. Returns false
   * (after logging + onFailure) on any error -- never throws.
   *
   * Collision-proof directory creation (ledger A13): startMeeting has NO
   * re-entrancy guard, so two starts can land in the same wall-clock second.
   * The timestamp dir is created with a NON-recursive mkdirSync (recursive
   * mode silently "succeeds" on an existing dir, and the channel files'
   * 'w' opens would then truncate the first meeting's WAVs); on EEXIST we
   * retry with a -2 .. -9 suffix, then give up (best-effort ethos).
   */
  public start(): boolean {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const baseName = formatRecordingDirName(new Date());
      let dir: string | null = null;
      for (let attempt = 1; attempt <= 9; attempt++) {
        const candidate =
          attempt === 1
            ? path.join(this.baseDir, baseName)
            : path.join(this.baseDir, `${baseName}-${attempt}`);
        try {
          fs.mkdirSync(candidate); // non-recursive: throws EEXIST instead of reusing
          dir = candidate;
          break;
        } catch (e: any) {
          if (e?.code !== 'EEXIST') throw e;
          console.warn(
            `[MeetingAudioRecorder] Recording dir already exists (${candidate}) -- retrying with a suffix so the existing recording is never truncated.`,
          );
        }
      }
      if (!dir) {
        throw new Error(
          `all recording dirs ${baseName} .. ${baseName}-9 already exist -- giving up (best-effort)`,
        );
      }
      this._directory = dir;
      this._active = true;
      this.writeMeta();
      console.log(`[MeetingAudioRecorder] Recording meeting audio to ${dir}`);
      return true;
    } catch (e: any) {
      this.fail(e);
      return false;
    }
  }

  /**
   * Append one PCM16 mono chunk (the exact Buffer handed to stt.write()).
   * Lazily opens the channel's WAV -- placeholder header first -- on the
   * channel's first chunk, using that chunk's reported sample rate (the rate
   * is only known once the capture produces audio; mirrors the STT rate-lock).
   * The channel's rate is LATCHED from that first chunk; a later chunk at a
   * different rate (capture recreation on HFP auto-switch/recovery -- ledger
   * A3) is DROPPED with one loud log per channel, because a WAV cannot
   * change rate mid-file and writing it would embed time-distorted audio.
   * Synchronous write, so the caller's Buffer is never retained. Never
   * throws; a no-op once stopped or failed.
   */
  public writeChunk(channel: RecordingChannel, chunk: Buffer, sampleRate: number): void {
    if (!this._active || !this._directory) return;
    try {
      let ch = this.channels[channel];
      if (!ch) {
        // The fd is opened ONCE per channel here and HELD for the whole
        // meeting (writeSync appends to the held fd; stop() patches+closes).
        // Load-bearing (ledger A2/A2a): the sync-write latency verdict
        // (~340x p99 headroom) assumed a held fd -- open-per-chunk would
        // re-pay file-open + AV-scan costs on every ~20ms chunk.
        const fd = fs.openSync(path.join(this._directory, CHANNEL_FILENAMES[channel]), 'w');
        fs.writeSync(fd, buildWavHeader({ sampleRate }));
        ch = { fd, state: initChannelState() };
        this.channels[channel] = ch;
      }
      if (ch.state.sampleRate !== null && sampleRate !== ch.state.sampleRate) {
        if (!this.rateMismatchWarned[channel]) {
          this.rateMismatchWarned[channel] = true;
          console.warn(
            `[MeetingAudioRecorder] Dropping ${channel} chunk at ${sampleRate}Hz -- channel latched at ${ch.state.sampleRate}Hz (mid-meeting capture recreation changed the emitted rate); further drops on this channel are silent.`,
          );
        }
        return;
      }
      fs.writeSync(ch.fd, chunk);
      const hadFirstChunk = ch.state.firstChunkAtMs !== null;
      ch.state = noteChunk(ch.state, chunk.length, sampleRate, Date.now());
      if (!hadFirstChunk) {
        // First chunk on this channel: stamp its wall-clock time + rate into meta.json.
        this.writeMeta();
      }
    } catch (e: any) {
      this.fail(e);
    }
  }

  /**
   * Record the persisted meeting id into meta.json. Safe to call after
   * stop() -- endMeeting only learns the id during background teardown.
   */
  public setMeetingId(meetingId: string): void {
    this.meetingId = meetingId;
    try {
      this.writeMeta();
    } catch (e) {
      console.error('[MeetingAudioRecorder] Failed to update meta.json with meeting id:', e);
    }
  }

  /**
   * Patch the RIFF/data length header fields, close files, and write the
   * final meta.json. Idempotent; never throws.
   */
  public stop(): void {
    if (!this._active) return;
    this._active = false;
    for (const channel of Object.keys(this.channels) as RecordingChannel[]) {
      const ch = this.channels[channel];
      if (!ch) continue;
      try {
        for (const patch of buildHeaderPatches(ch.state.bytesWritten)) {
          const buf = Buffer.alloc(4);
          buf.writeUInt32LE(patch.value, 0);
          fs.writeSync(ch.fd, buf, 0, 4, patch.offset);
        }
      } catch (e) {
        console.error(`[MeetingAudioRecorder] Failed to patch ${channel} WAV header:`, e);
      }
      try {
        fs.closeSync(ch.fd);
      } catch {
        /* already closed */
      }
    }
    try {
      this.writeMeta();
    } catch (e) {
      console.error('[MeetingAudioRecorder] Failed to write final meta.json:', e);
    }
    console.log(`[MeetingAudioRecorder] Recording stopped: ${this._directory}`);
  }

  private writeMeta(): void {
    if (!this._directory) return;
    const meta = buildMeta({
      meetingId: this.meetingId,
      channels: {
        system: this.channels.system?.state ?? null,
        mic: this.channels.mic?.state ?? null,
      },
    });
    fs.writeFileSync(path.join(this._directory, 'meta.json'), JSON.stringify(meta, null, 2));
  }

  /** Loud teardown; fires onFailure at most once. Never throws. */
  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this._active = false;
    console.error(
      '[MeetingAudioRecorder] Recording failed -- tearing down (capture/STT unaffected):',
      err,
    );
    for (const ch of Object.values(this.channels)) {
      try {
        if (ch) fs.closeSync(ch.fd);
      } catch {
        /* best-effort */
      }
    }
    try {
      this.onFailure?.(err);
    } catch {
      /* listener errors must not propagate into the audio path */
    }
  }
}
