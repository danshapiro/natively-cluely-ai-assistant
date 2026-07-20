// Unit tests for FixtureCapture — the dev-only "fixture playback mode" WAV
// streamer that duck-types MicrophoneCapture/SystemAudioCapture so the real
// STT/meeting pipeline can run against pre-recorded audio instead of live
// native capture (see electron/audio/captureFactory.ts and
// electron/FixtureRun.ts). No Electron/native-module dependency, so this
// test needs no `electron` require() shim (unlike CaptureStopAwaitable etc.).
//
// Runs against the tsc-compiled module in dist-electron/. Run via:
//   npm run build:electron && node --test electron/audio/__tests__/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distRoot = path.resolve(__dirname, '../../../dist-electron/electron/audio');

const { FixtureCapture, parseWavFile } = await import(path.join(distRoot, 'FixtureCapture.js'));

const SAMPLE_RATE = 16000;
const CHUNK_BYTES = 640; // 20ms @ 16kHz mono s16le

/**
 * Builds a minimal 44-byte-header canonical PCM WAV buffer.
 * @param {object} opts
 * @param {number} opts.durationMs
 * @param {number} [opts.sampleRate]
 * @param {number} [opts.numChannels]
 * @param {number} [opts.bitsPerSample]
 * @param {number} [opts.audioFormat]
 */
function buildWav({ durationMs, sampleRate = SAMPLE_RATE, numChannels = 1, bitsPerSample = 16, audioFormat = 1 }) {
    const numSamples = Math.round((durationMs / 1000) * sampleRate);
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = numSamples * blockAlign;
    const byteRate = sampleRate * blockAlign;

    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16); // fmt chunk size
    buf.writeUInt16LE(audioFormat, 20);
    buf.writeUInt16LE(numChannels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataSize, 40);

    // Deterministic, non-zero content: a counting ramp so we can verify
    // byte-for-byte fidelity of the emitted chunks if ever needed.
    for (let i = 0; i < numSamples; i++) {
        const value = (i % 32767) - 16000;
        buf.writeInt16LE(value, 44 + i * bytesPerSample);
    }
    return buf;
}

function tmpWavPath(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-capture-test-'));
    return path.join(dir, name);
}

test('parseWavFile extracts canonical 16kHz mono PCM16 data', () => {
    const durationMs = 500;
    const wavPath = tmpWavPath('valid.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs }));

    const parsed = parseWavFile(wavPath);
    assert.equal(parsed.sampleRate, SAMPLE_RATE);
    assert.equal(parsed.numChannels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(parsed.audioFormat, 1);
    assert.equal(parsed.data.length, Math.round((durationMs / 1000) * SAMPLE_RATE) * 2);
});

test('constructor throws a clear error for non-16kHz-mono-PCM16 WAV (bad sample rate)', () => {
    const wavPath = tmpWavPath('bad-rate.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 200, sampleRate: 8000 }));

    assert.throws(
        () => new FixtureCapture(wavPath, 'mic'),
        /PCM16 mono 16000Hz/,
        'must throw a clear format-mismatch error, not a generic parse failure',
    );
});

test('constructor throws for stereo WAV', () => {
    const wavPath = tmpWavPath('bad-channels.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 200, numChannels: 2 }));

    assert.throws(() => new FixtureCapture(wavPath, 'mic'), /PCM16 mono 16000Hz/);
});

test('constructor throws for non-PCM (extensible) format', () => {
    const wavPath = tmpWavPath('bad-format.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 200, audioFormat: 0xfffe }));

    assert.throws(() => new FixtureCapture(wavPath, 'mic'), /PCM16 mono 16000Hz/);
});

test('constructor throws for a non-WAV file', () => {
    const notWavPath = tmpWavPath('not-a-wav.wav');
    fs.writeFileSync(notWavPath, Buffer.from('this is definitely not a RIFF file'));

    assert.throws(() => new FixtureCapture(notWavPath, 'mic'), /not a valid RIFF\/WAVE file/);
});

test('getSampleRate() always returns 16000, exposes durationMs from the parsed WAV', () => {
    const durationMs = 750;
    const wavPath = tmpWavPath('duration.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs }));

    const cap = new FixtureCapture(wavPath, 'system');
    assert.equal(cap.getSampleRate(), SAMPLE_RATE);
    assert.equal(cap.getNativeSampleRate(), SAMPLE_RATE);
    // Allow for the durationMs computed via Math.round(...) vs raw sample count.
    assert.ok(Math.abs(cap.durationMs - durationMs) < 5, `durationMs=${cap.durationMs} expected ~${durationMs}`);
});

test('streams full PCM payload as 640-byte chunks and fires fixture_complete', async () => {
    const durationMs = 205; // deliberately not a multiple of 20ms -> exercises a short final chunk
    const wavPath = tmpWavPath('stream.wav');
    const wavBuf = buildWav({ durationMs });
    fs.writeFileSync(wavPath, wavBuf);
    const expectedPcmBytes = wavBuf.length - 44;

    // High speed multiplier so the real-time streaming loop completes almost
    // instantly in the test (constructor's 3rd arg is test-only, per FixtureCapture.ts).
    const cap = new FixtureCapture(wavPath, 'mic', 200);

    const chunks = [];
    let sawStart = false;
    let sawSpeechEnded = false;
    let sawFixtureComplete = false;
    cap.on('start', () => { sawStart = true; });
    cap.on('data', (chunk) => chunks.push(chunk));
    cap.on('speech_ended', () => { sawSpeechEnded = true; });

    const completed = new Promise((resolve) => {
        cap.on('fixture_complete', () => { sawFixtureComplete = true; resolve(); });
    });

    cap.start();
    await completed;

    assert.equal(sawStart, true, 'must emit start');
    assert.equal(sawSpeechEnded, true, 'must emit speech_ended on natural completion');
    assert.equal(sawFixtureComplete, true, 'must emit fixture_complete on natural completion');

    const totalBytes = chunks.reduce((sum, c) => sum + c.length, 0);
    assert.equal(totalBytes, expectedPcmBytes, 'total emitted bytes must equal the PCM payload size');

    for (let i = 0; i < chunks.length - 1; i++) {
        assert.equal(chunks[i].length, CHUNK_BYTES, `chunk ${i} must be exactly ${CHUNK_BYTES} bytes`);
    }
    const lastChunk = chunks[chunks.length - 1];
    assert.ok(lastChunk.length > 0 && lastChunk.length <= CHUNK_BYTES, 'last chunk must be non-empty and <= 640 bytes');

    await cap.destroy();
});

test('stop() cancels playback and emits stop (no fixture_complete)', async () => {
    const wavPath = tmpWavPath('stop.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 5000 }));

    // Slow (1x) speed so we can reliably stop it mid-flight.
    const cap = new FixtureCapture(wavPath, 'mic');
    let sawStop = false;
    let sawFixtureComplete = false;
    cap.on('stop', () => { sawStop = true; });
    cap.on('fixture_complete', () => { sawFixtureComplete = true; });

    cap.start();
    await new Promise((r) => setTimeout(r, 50));
    await cap.stop();

    assert.equal(sawStop, true, 'stop() must emit stop');
    assert.equal(sawFixtureComplete, false, 'stop() must not fire fixture_complete');
});

test('disablePreWarm() is a harmless no-op (mic duck-type parity)', () => {
    const wavPath = tmpWavPath('prewarm.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 100 }));
    const cap = new FixtureCapture(wavPath, 'mic');
    assert.doesNotThrow(() => cap.disablePreWarm());
});

// ─── Task 4.6: N racing discovery candidates (FixtureAudioProbe) ──────────
//
// Discovery drives native AudioProbe objects (openAudioProbe), NOT the
// capture classes FixtureCapture substitutes -- see electron/main.ts's
// discoveryOpenCandidates/discoveryOpenStt, which call probe.energyRecent(),
// probe.getSampleIndex(), probe.takeBuffered(), probe.getResolvedDeviceId().
// FixtureAudioProbe duck-types that surface, fed by scripted PCM per
// candidate, so the ARMED->CONFIRMING->HANDOFF race (winner selection,
// loser silence) can run headlessly under regression tests instead of only
// manual Windows verification.

const {
    FixtureAudioProbe,
    loadCandidateSamples,
    DISCOVERY_FIXTURE_SAMPLE_RATE,
    PRE_ROLL_SAMPLES,
} = await import(path.join(distRoot, 'FixtureAudioProbe.js'));

// Mirrors discoveryPollPlanner.mjs's ENERGY_WINDOW_SAMPLES (main.ts always
// calls probe.energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES) = energyRecent(4800)
// uniformly for both native and fixture probes).
const ENERGY_WINDOW_SAMPLES = 4800;
// Matches audioDiscoveryCore.mjs's DEFAULT_CONFIG.energyFloor.
const ENERGY_FLOOR = 0.02;

function loudFloat32(durationMs) {
    const n = Math.round((durationMs / 1000) * DISCOVERY_FIXTURE_SAMPLE_RATE);
    const out = new Float32Array(n);
    // Sine wave well above the 0.02 RMS floor (amplitude 0.5 -> RMS ~0.35).
    for (let i = 0; i < n; i++) {
        out[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / DISCOVERY_FIXTURE_SAMPLE_RATE);
    }
    return out;
}

function silentFloat32(durationMs) {
    return new Float32Array(Math.round((durationMs / 1000) * DISCOVERY_FIXTURE_SAMPLE_RATE));
}

test('FixtureAudioProbe: winner candidate crosses the energy floor once playing', async () => {
    const probe = new FixtureAudioProbe('winner-device', loudFloat32(2000));
    probe.play();
    // Let enough wall-clock time pass for getSampleIndex()'s elapsed-time
    // math to have advanced past ENERGY_WINDOW_SAMPLES worth of audio
    // (4800 samples @ 16kHz = 300ms).
    await new Promise((r) => setTimeout(r, 400));
    const level = probe.energyRecent(ENERGY_WINDOW_SAMPLES);
    assert.ok(level >= ENERGY_FLOOR, `winner energyRecent()=${level} must cross the ${ENERGY_FLOOR} floor`);
    probe.pause();
});

test('FixtureAudioProbe: silent loser candidate never crosses the energy floor', async () => {
    const probe = new FixtureAudioProbe('loser-device', silentFloat32(2000));
    probe.play();
    await new Promise((r) => setTimeout(r, 400));
    const level = probe.energyRecent(ENERGY_WINDOW_SAMPLES);
    assert.ok(level < ENERGY_FLOOR, `silent loser energyRecent()=${level} must stay below the ${ENERGY_FLOOR} floor`);
    probe.pause();
});

test('FixtureAudioProbe: getSampleIndex() advances while playing and holds after pause', async () => {
    const probe = new FixtureAudioProbe('dev-a', loudFloat32(3000));
    assert.equal(probe.getSampleIndex(), 0, 'must not advance before play()');
    probe.play();
    await new Promise((r) => setTimeout(r, 200));
    const midIndex = probe.getSampleIndex();
    assert.ok(midIndex > 0, 'must advance once playing');
    probe.pause();
    const pausedIndex = probe.getSampleIndex();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(probe.getSampleIndex(), pausedIndex, 'must hold steady once paused');
});

test('FixtureAudioProbe: takeBuffered(latchIndex) returns the scripted PCM as f32 LE, pre-roll bounded', () => {
    const samples = loudFloat32(2000); // 32000 samples @ 16kHz
    const probe = new FixtureAudioProbe('dev-b', samples);
    const latchIndex = 10000; // well past PRE_ROLL_SAMPLES
    const { samples: buf } = probe.takeBuffered(latchIndex);
    assert.ok(Buffer.isBuffer(buf), 'takeBuffered().samples must be a Buffer');
    const expectedSampleCount = Math.min(PRE_ROLL_SAMPLES, latchIndex);
    assert.equal(buf.length, expectedSampleCount * 4, 'f32 LE -> 4 bytes/sample');
    // Spot-check the first returned sample matches the scripted source at
    // (latchIndex - expectedSampleCount).
    const startIdx = latchIndex - expectedSampleCount;
    assert.ok(Math.abs(buf.readFloatLE(0) - samples[startIdx]) < 1e-6, 'buffered PCM must match the scripted source');
});

test('FixtureAudioProbe: takeBuffered near the start clamps to available samples (no negative slice)', () => {
    const probe = new FixtureAudioProbe('dev-c', loudFloat32(2000));
    const { samples: buf } = probe.takeBuffered(100); // less than PRE_ROLL_SAMPLES
    assert.equal(buf.length, 100 * 4, 'must clamp to [0, latchIndex), not underflow');
});

test('FixtureAudioProbe: getResolvedDeviceId() returns the scripted candidate device id', () => {
    const probe = new FixtureAudioProbe('candidate-xyz', silentFloat32(500));
    assert.equal(probe.getResolvedDeviceId(), 'candidate-xyz');
});

test('loadCandidateSamples: loads a WAV candidate and normalizes int16 -> float32 [-1,1]', () => {
    const wavPath = tmpWavPath('candidate.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 100 }));
    const samples = loadCandidateSamples({ wav: wavPath });
    assert.ok(samples instanceof Float32Array);
    assert.equal(samples.length, Math.round((100 / 1000) * SAMPLE_RATE));
    for (const s of samples) {
        assert.ok(s >= -1 && s <= 1, `sample ${s} must be normalized to [-1,1]`);
    }
});

test('loadCandidateSamples: a silent candidate (no wav) generates zero-filled PCM', () => {
    const samples = loadCandidateSamples({ silentMs: 250 });
    assert.ok(samples instanceof Float32Array);
    assert.equal(samples.length, Math.round((250 / 1000) * DISCOVERY_FIXTURE_SAMPLE_RATE));
    assert.ok(samples.every((s) => s === 0), 'silent candidate must be all zeros');
});

// ─── Task 4.6: FixtureCapture start-offset + resolved_device opts ─────────
//
// These support the discovery HANDOFF continuation: the winner's probe
// hands off a pre-roll via takeBuffered(), then the REAL live capture must
// resume from that same latch point (not replay the WAV from byte 0) so the
// pre-roll + live audio form one contiguous, non-duplicated timeline -- the
// same guarantee real hardware gets "for free" because a freshly-opened
// live capture only ever sees audio happening NOW, not history.

test('FixtureCapture: startOffsetBytes opt begins streaming mid-file, not from byte 0', async () => {
    const durationMs = 500;
    const wavPath = tmpWavPath('offset.wav');
    const wavBuf = buildWav({ durationMs });
    fs.writeFileSync(wavPath, wavBuf);
    const fullPcm = wavBuf.subarray(44);

    const offsetBytes = 3200; // 100ms in @ 16kHz mono s16le
    const cap = new FixtureCapture(wavPath, 'mic', 200, { startOffsetBytes: offsetBytes });

    const chunks = [];
    cap.on('data', (chunk) => chunks.push(chunk));
    const completed = new Promise((resolve) => cap.on('fixture_complete', resolve));
    cap.start();
    await completed;

    const totalBytes = chunks.reduce((sum, c) => sum + c.length, 0);
    assert.equal(totalBytes, fullPcm.length - offsetBytes, 'must stream only the remainder after the offset');
    assert.equal(chunks[0][0], fullPcm[offsetBytes], 'first emitted byte must match the source at the offset, not byte 0');
    await cap.destroy();
});

test('FixtureCapture: resolvedDeviceId opt emits resolved_device (system label only) for discovery HANDOFF truth', async () => {
    const wavPath = tmpWavPath('resolved.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 200 }));
    const cap = new FixtureCapture(wavPath, 'system', 1, { resolvedDeviceId: 'fixture-speaker-winner' });

    const resolved = await new Promise((resolve) => {
        cap.once('resolved_device', resolve);
        cap.start();
    });
    assert.deepEqual(resolved, { id: 'fixture-speaker-winner', usedFallback: false });
    await cap.destroy();
});

test('FixtureCapture: without resolvedDeviceId opt, resolved_device is never emitted (no regression to the base fixture flow)', async () => {
    const wavPath = tmpWavPath('no-resolved.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 100 }));
    const cap = new FixtureCapture(wavPath, 'system', 200);
    let sawResolved = false;
    cap.on('resolved_device', () => { sawResolved = true; });
    const completed = new Promise((resolve) => cap.on('fixture_complete', resolve));
    cap.start();
    await completed;
    assert.equal(sawResolved, false);
    await cap.destroy();
});
