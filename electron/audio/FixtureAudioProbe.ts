import { parseWavFile } from './FixtureCapture';

// FixtureAudioProbe duck-types the surface of the native AudioProbe object
// (native-module/src/lib.rs's open_audio_probe) that electron/main.ts's
// discovery path actually calls -- play(), pause(), energyRecent(frames),
// getSampleIndex(), takeBuffered(latchIndex), getResolvedDeviceId(). It is
// fed pre-scripted PCM (one sounding "winner" candidate, silent "loser"
// candidates) so the ARMED -> CONFIRMING -> HANDOFF race that
// AudioDiscoveryCoordinator/audioDiscoveryCore.mjs drive can run headlessly
// under regression tests, instead of only on manual Windows hardware
// verification (design doc Section 8's "fixture harness -- N racing
// candidates" gap).
//
// Deliberate simplification vs. the real native probes (documented, not
// hidden): real hardware probes run at the device's native sample rate
// (commonly ~48kHz -- see native-module/src/audio_config.rs's
// PROBE_RING_BUFFER_SAMPLES sizing comment, which discoveryPollPlanner.mjs's
// ENERGY_WINDOW_SAMPLES=4800 assumes for its ~100ms polling window). This
// fixture probe instead operates at CANONICAL_SAMPLE_RATE (16kHz), the same
// rate FixtureCapture's WAV fixtures use -- so a candidate's scripted PCM and
// the WAV later used for the post-HANDOFF live capture (via captureFactory's
// IAGO_FIXTURE_MIC/IAGO_FIXTURE_SPEAKER substitution) share ONE sample
// domain with no resampling step. The only practical effect is that
// energyRecent(4800) integrates a ~300ms trailing window here instead of
// ~100ms -- harmless for exercising the sustained-energy gate (still well
// under audioDiscoveryCore.mjs's sustainFrames=3 * ~100ms poll cadence
// needed to confirm), and irrelevant to loser candidates (which never cross
// the floor regardless of window size).

/** Sample rate this fixture probe operates at -- matches FixtureCapture's CANONICAL_SAMPLE_RATE. */
export const DISCOVERY_FIXTURE_SAMPLE_RATE = 16000;

/**
 * Pre-roll retention window for takeBuffered(), in samples: ~500ms @ 16kHz,
 * matching the design's "~500ms pre-onset" pre-roll (docs/designs/
 * audio-device-auto-selection.md Section 3).
 */
export const PRE_ROLL_SAMPLES = Math.round(0.5 * DISCOVERY_FIXTURE_SAMPLE_RATE);

/** Default duration for a silent (loser) candidate with no explicit silentMs. */
const DEFAULT_SILENT_MS = 20000;

export interface DiscoveryFixtureCandidateSpec {
  /** Absolute path to a 16kHz mono PCM16 WAV fixture (reuses FixtureCapture's parseWavFile). */
  wav?: string;
  /** Duration (ms) of generated silence, when `wav` is omitted. Default 20000ms. */
  silentMs?: number;
}

/**
 * Loads (or generates) one candidate's scripted PCM as a Float32Array
 * normalized to [-1, 1] -- the same normalization native probes report via
 * energyRecent()/take_buffered() (raw i16 sample / 32768.0).
 */
export function loadCandidateSamples(spec: DiscoveryFixtureCandidateSpec): Float32Array {
  if (spec.wav) {
    const parsed = parseWavFile(spec.wav);
    const sampleCount = Math.floor(parsed.data.length / 2);
    const out = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      out[i] = parsed.data.readInt16LE(i * 2) / 32768;
    }
    return out;
  }
  const durationMs = spec.silentMs ?? DEFAULT_SILENT_MS;
  return new Float32Array(Math.round((durationMs / 1000) * DISCOVERY_FIXTURE_SAMPLE_RATE));
}

/**
 * Fixture stand-in for a native AudioProbe. PULL-based (unlike FixtureCapture,
 * which PUSHES 'data' events on a timer) -- main.ts's energy-polling loop
 * (pollDiscoveryEnergy) periodically calls energyRecent()/getSampleIndex()
 * itself, so this class needs no internal setInterval/setTimeout; play()/
 * pause() just bookend the wall-clock window energyRecent()/getSampleIndex()
 * compute against, exactly mirroring how the poll loop drives real probes.
 */
export class FixtureAudioProbe {
  private readonly deviceId: string;
  private readonly samples: Float32Array;

  private playing = false;
  private startedAtMs = 0;
  /** Elapsed ms accumulated across any prior play()/pause() cycles (supports multiple play() calls). */
  private accumulatedElapsedMs = 0;
  /** Last computed sample index -- held steady while paused. */
  private lastIndex = 0;

  constructor(deviceId: string, samples: Float32Array) {
    this.deviceId = deviceId;
    this.samples = samples;
  }

  play(): void {
    if (this.playing) return;
    this.playing = true;
    this.startedAtMs = Date.now();
  }

  pause(): void {
    if (!this.playing) return;
    this.accumulatedElapsedMs += Date.now() - this.startedAtMs;
    this.playing = false;
  }

  /**
   * Current elapsed-time-derived sample index, clamped to the scripted
   * buffer's length. Advances only while playing (mirrors real hardware:
   * a paused/closed probe stops accumulating samples); holds its last value
   * once paused rather than resetting to 0, so a caller that reads it right
   * after pause() (as discoveryOpenStt's latchIndex/getSampleIndex() does)
   * still sees the true latch point.
   */
  getSampleIndex(): number {
    const elapsedMs = this.playing
      ? this.accumulatedElapsedMs + (Date.now() - this.startedAtMs)
      : this.accumulatedElapsedMs;
    const idx = Math.floor((elapsedMs / 1000) * DISCOVERY_FIXTURE_SAMPLE_RATE);
    this.lastIndex = Math.min(idx, this.samples.length);
    return this.lastIndex;
  }

  /**
   * RMS over the most recent `frames` samples ending at the current sample
   * index -- same contract as native-module's energy_recent(frames): an RMS
   * over the probe ring's most recent `frames` samples, normalized to
   * roughly [-1,1] (see audioDiscoveryCore.mjs's DEFAULT_CONFIG.energyFloor
   * doc comment). Returns 0 before any samples have elapsed.
   */
  energyRecent(frames: number): number {
    const idx = this.getSampleIndex();
    if (idx <= 0) return 0;
    const start = Math.max(0, idx - frames);
    let sumSquares = 0;
    for (let i = start; i < idx; i++) {
      const s = this.samples[i];
      sumSquares += s * s;
    }
    const n = idx - start;
    return n > 0 ? Math.sqrt(sumSquares / n) : 0;
  }

  /**
   * Hands off the retained pre-roll through `latchIndex` as one contiguous
   * f32 LE PCM run -- same shape as native take_buffered() ({ samples: Buffer
   * }), which main.ts's convertProbeSamplesToPcm16 already knows how to
   * convert. Retains PRE_ROLL_SAMPLES immediately before latchIndex (clamped
   * to [0, latchIndex) so a latch very close to the start never underflows).
   */
  takeBuffered(latchIndex: number): { samples: Buffer } {
    const end = Math.max(0, Math.min(latchIndex, this.samples.length));
    const start = Math.max(0, end - PRE_ROLL_SAMPLES);
    const slice = this.samples.subarray(start, end);
    const buf = Buffer.alloc(slice.length * 4);
    for (let i = 0; i < slice.length; i++) {
      buf.writeFloatLE(slice[i], i * 4);
    }
    return { samples: buf };
  }

  /**
   * Fixture probes always "resolve" to the candidate they were scripted for
   * -- there is no fixture equivalent of a native fallback/rename, so this
   * simply echoes the constructed deviceId (mirrors the real Windows
   * SpeakerProbe's get_resolved_device_id(); the MicProbe backend has no
   * separate resolution step in production, but returning it here is
   * harmless -- main.ts only reads it when the function exists).
   */
  getResolvedDeviceId(): string {
    return this.deviceId;
  }
}
