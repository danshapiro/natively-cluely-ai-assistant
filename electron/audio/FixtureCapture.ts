import { EventEmitter } from 'events';
import * as fs from 'fs';

// FixtureCapture duck-types the surface of MicrophoneCapture / SystemAudioCapture
// that main.ts actually uses (constructor, getSampleRate, getNativeSampleRate,
// start, stop, disablePreWarm, destroy, plus the 'data'/'start'/'stop'/'error'/
// 'speech_ended' events). It streams a pre-recorded WAV fixture file in place of
// live native audio capture so the real STT/meeting pipeline can be exercised
// end-to-end in dev-only "fixture playback mode" (see FixtureRun.ts /
// captureFactory.ts). It is never constructed unless IAGO_FIXTURE_MIC and
// IAGO_FIXTURE_SPEAKER are both set and the app is unpackaged.

const CANONICAL_SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // s16le
const CHUNK_MS = 20;
const CHUNK_BYTES = (CANONICAL_SAMPLE_RATE * BYTES_PER_SAMPLE * CHUNK_MS) / 1000; // 640

interface ParsedWav {
    sampleRate: number;
    numChannels: number;
    bitsPerSample: number;
    audioFormat: number;
    data: Buffer;
}

/**
 * Minimal RIFF/WAVE parser: walks chunks looking for 'fmt ' and 'data'.
 * Deliberately does not depend on any 3rd-party WAV library — the fixtures
 * are always plain 44-byte-header canonical PCM WAVs produced by
 * tools/audio-fixtures/generate.mjs, but chunk-walking is more robust than
 * assuming a fixed 44-byte offset (e.g. tolerates extra chunks like LIST).
 */
export function parseWavFile(filePath: string): ParsedWav {
    let buf: Buffer;
    try {
        buf = fs.readFileSync(filePath);
    } catch (e) {
        throw new Error(`FixtureCapture: failed to read WAV fixture at "${filePath}": ${(e as Error).message}`);
    }

    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error(`FixtureCapture: "${filePath}" is not a valid RIFF/WAVE file`);
    }

    let offset = 12;
    let fmt: { audioFormat: number; numChannels: number; sampleRate: number; bitsPerSample: number } | null = null;
    let data: Buffer | null = null;

    while (offset + 8 <= buf.length) {
        const chunkId = buf.toString('ascii', offset, offset + 4);
        const chunkSize = buf.readUInt32LE(offset + 4);
        const bodyStart = offset + 8;
        const bodyEnd = Math.min(bodyStart + chunkSize, buf.length);

        if (chunkId === 'fmt ') {
            fmt = {
                audioFormat: buf.readUInt16LE(bodyStart),
                numChannels: buf.readUInt16LE(bodyStart + 2),
                sampleRate: buf.readUInt32LE(bodyStart + 4),
                bitsPerSample: buf.readUInt16LE(bodyStart + 14),
            };
        } else if (chunkId === 'data') {
            data = buf.subarray(bodyStart, bodyEnd);
        }

        // Chunks are word-aligned; odd-sized chunk bodies are padded by 1 byte.
        offset = bodyStart + chunkSize + (chunkSize % 2);
    }

    if (!fmt) {
        throw new Error(`FixtureCapture: "${filePath}" has no 'fmt ' chunk`);
    }
    if (!data) {
        throw new Error(`FixtureCapture: "${filePath}" has no 'data' chunk`);
    }
    // audioFormat 1 = PCM. (65534 = WAVE_FORMAT_EXTENSIBLE is intentionally
    // rejected — fixtures must be plain PCM, never extensible.)
    if (fmt.audioFormat !== 1 || fmt.numChannels !== 1 || fmt.bitsPerSample !== 16 || fmt.sampleRate !== CANONICAL_SAMPLE_RATE) {
        throw new Error(
            `FixtureCapture: "${filePath}" must be PCM16 mono ${CANONICAL_SAMPLE_RATE}Hz ` +
            `(got audioFormat=${fmt.audioFormat}, channels=${fmt.numChannels}, bitsPerSample=${fmt.bitsPerSample}, sampleRate=${fmt.sampleRate})`
        );
    }

    return { ...fmt, data };
}

export interface FixtureCaptureOptions {
    /**
     * Byte offset into the WAV's PCM data to begin streaming from, instead of
     * byte 0. Supports the discovery HANDOFF continuation (design Section 3):
     * the winning candidate's FixtureAudioProbe hands off a pre-roll through
     * its latch sample index via takeBuffered(), then the REAL live capture
     * this class backs must resume from that SAME point -- not replay the
     * WAV from the start -- so the pre-roll + live audio form one contiguous,
     * non-duplicated timeline (the guarantee real hardware gets "for free"
     * because a freshly-opened live capture only ever sees audio happening
     * NOW, never history). Clamped to [0, pcm.length]. Default 0 (existing
     * behavior, unaffected for every non-discovery fixture run).
     */
    startOffsetBytes?: number;
    /**
     * When set (system/speaker label only), a synthetic 'resolved_device'
     * event ({ id, usedFallback: false }) is emitted shortly after start() --
     * mirrors the native SystemAudioDeviceTruth truth event that
     * electron/main.ts's discoveryOpenStt speaker branch awaits
     * (waitForResolvedDeviceTruth) before it will ever dispatch 'resolved'
     * and advance HANDOFF -> LIVE. FixtureCapture never emitted this event
     * before; without it, a fixture-mode discovery run's speaker side would
     * time out (10s) and re-arm forever, since nothing would ever satisfy
     * that awaited truth event. Never set -> never emitted (no behavior
     * change to the existing non-discovery fixture flow).
     */
    resolvedDeviceId?: string;
}

export class FixtureCapture extends EventEmitter {
    private readonly wavPath: string;
    private readonly label: 'mic' | 'system';
    /** Test-only playback speed multiplier (>1 = faster than real time). Never set in production paths. */
    private readonly speedMultiplier: number;
    private readonly startOffsetBytes: number;
    private readonly resolvedDeviceId: string | undefined;

    private pcm: Buffer;
    /** Total duration of the fixture in milliseconds, at 1x (real-time) speed. */
    public readonly durationMs: number;

    private isRunning = false;
    private cursorBytes = 0;
    private chunksEmitted = 0;
    private startedAtMs = 0;
    private timer: NodeJS.Timeout | null = null;

    constructor(wavPath: string, label: 'mic' | 'system', speedMultiplier: number = 1, opts: FixtureCaptureOptions = {}) {
        super();
        this.wavPath = wavPath;
        this.label = label;
        this.speedMultiplier = speedMultiplier > 0 ? speedMultiplier : 1;

        const parsed = parseWavFile(wavPath);
        this.pcm = parsed.data;
        this.durationMs = (this.pcm.length / BYTES_PER_SAMPLE / CANONICAL_SAMPLE_RATE) * 1000;
        this.startOffsetBytes = Math.max(0, Math.min(opts.startOffsetBytes ?? 0, this.pcm.length));
        this.resolvedDeviceId = opts.resolvedDeviceId;
        console.log(`[FixtureCapture:${this.label}] Loaded "${wavPath}" — ${this.durationMs.toFixed(0)}ms of 16kHz PCM.`);
    }

    public getSampleRate(): number {
        return CANONICAL_SAMPLE_RATE;
    }

    public getNativeSampleRate(): number {
        return CANONICAL_SAMPLE_RATE;
    }

    /** Mic-only in the real classes; no-op here since there is no native pre-warm to disable. */
    public disablePreWarm(): void {
        // no-op
    }

    public start(): void {
        if (this.isRunning) return;
        this.isRunning = true;
        this.cursorBytes = this.startOffsetBytes;
        this.chunksEmitted = 0;
        this.startedAtMs = Date.now();
        this.emit('start');
        if (this.label === 'system' && this.resolvedDeviceId) {
            // Async on purpose (see FixtureCaptureOptions.resolvedDeviceId's doc
            // comment): the caller (captureFactory/discoveryOpenStt's speaker
            // branch) attaches its 'resolved_device' listener via a promise
            // continuation AFTER this constructor call returns, so emitting
            // synchronously here would fire before anything is listening.
            // setTimeout(0) reliably lands after that microtask-queued listener
            // attachment, mirroring the real (small but nonzero) async delay
            // before native SystemAudioDeviceTruth reports its first poll.
            const resolvedDeviceId = this.resolvedDeviceId;
            setTimeout(() => {
                if (!this.isRunning) return;
                this.emit('resolved_device', { id: resolvedDeviceId, usedFallback: false });
            }, 0);
        }
        this.scheduleNext();
    }

    /**
     * Drift-corrected playback tick: recomputes the target chunk index from
     * actual wall-clock elapsed time on every invocation (rather than trusting
     * cumulative setTimeout intervals), so a slow event-loop tick catches up
     * by emitting multiple chunks instead of permanently lagging real time.
     */
    private scheduleNext(): void {
        if (!this.isRunning) return;

        const elapsedMs = (Date.now() - this.startedAtMs) * this.speedMultiplier;
        const bytesPerChunkMs = CHUNK_BYTES / CHUNK_MS;
        const targetChunkIndex = Math.floor((elapsedMs * bytesPerChunkMs) / CHUNK_BYTES);

        while (this.chunksEmitted < targetChunkIndex && this.cursorBytes < this.pcm.length) {
            const end = Math.min(this.cursorBytes + CHUNK_BYTES, this.pcm.length);
            const chunk = this.pcm.subarray(this.cursorBytes, end);
            this.cursorBytes = end;
            this.chunksEmitted++;
            if (chunk.length > 0) {
                this.emit('data', chunk);
            }
        }

        if (this.cursorBytes >= this.pcm.length) {
            this.finish();
            return;
        }

        const nextTickMs = Math.max(1, CHUNK_MS / this.speedMultiplier);
        this.timer = setTimeout(() => this.scheduleNext(), nextTickMs);
    }

    private finish(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.isRunning = false;
        console.log(`[FixtureCapture:${this.label}] Playback complete (${this.chunksEmitted} chunks, ${this.cursorBytes} bytes).`);
        // Mirrors the real classes' Rust SilenceSuppressor speech->silence transition
        // so downstream STT.notifySpeechEnded() wiring behaves the same as with live audio.
        this.emit('speech_ended');
        // Fixture-specific signal consumed by FixtureRun to detect end-of-playback.
        this.emit('fixture_complete');
    }

    public stop(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const wasRunning = this.isRunning;
        this.isRunning = false;
        if (wasRunning) {
            this.emit('stop');
        }
        return Promise.resolve();
    }

    public async destroy(): Promise<void> {
        await this.stop();
        this.removeAllListeners();
    }
}
