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
