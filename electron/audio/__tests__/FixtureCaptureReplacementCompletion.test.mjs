// Regression test for the discovery-fixture-smoke "no run_end line found" hang
// (first real Windows run, discovery scenario): the three feature assertions
// all passed (latches, opening words across the pre-roll seam, no ARMED
// warning), but the run hung 8 minutes and the JSONL had ZERO end-of-run
// chain events (capture_complete/playback_complete/drain_complete/
// meeting_ended/run_end) even though the dev console showed BOTH fixture
// channels reporting "Playback complete".
//
// Root cause: electron/FixtureRun.ts's waitForFixtureCompletion() reads
// captureFactory.getLastFixtureCaptures() ONCE (right after startMeeting()
// resolves) and attaches a ONE-TIME 'fixture_complete' listener to whatever
// FixtureCapture instance is current at that moment. The normal (non-
// discovery) dnd-smoke flow constructs exactly one FixtureCapture per
// channel for the whole meeting, so this works. But discoveryOpenStt's
// HANDOFF continuation (electron/main.ts) rebinds BOTH channels post-
// discovery: rebindMicrophoneCapture/rebindSystemAudioCapture destroy the
// initial capture and construct a NEW one (with the resolved pre-roll
// startOffsetBytes) via captureFactory. The destroyed original's listener is
// stripped by destroy()'s removeAllListeners() without ever firing
// 'fixture_complete' -- so FixtureRun's promise for that channel hangs
// forever, even though the REPLACEMENT capture goes on to finish playback
// with nothing listening to it.
//
// Fix: captureFactory now exposes onFixtureCaptureCreated (a subscription
// fired for every FixtureCapture construction, initial AND replacement) and
// waitForFixtureChannelCompletion(channel) (a completion wait that always
// tracks the CURRENTLY ACTIVE capture for a channel, re-pointing itself on
// every replacement notification, so completion == "the currently-active
// capture for this channel finished playback" -- never a torn-down
// original's promise). FixtureRun.ts's waitForFixtureCompletion() is built
// on top of this per-channel primitive instead of one-shot direct listeners.
//
// Strategy (matches this directory's convention -- see FixtureCapture.test.mjs
// and CaptureRestartRegression.test.mjs): executable tests against the
// compiled captureFactory.js/FixtureCapture.js (headless-constructable, no
// Electron dependency beyond the isPackaged check, stubbed via Module._load
// exactly like CaptureRestartRegression.test.mjs). A companion static-source
// check confirms FixtureRun.ts's waitForFixtureCompletion is actually wired
// to the new per-channel primitive (FixtureRun.ts itself imports Electron's
// `app` at module scope and drives real timers/IPC, so it is not practically
// importable headless -- same limitation documented in
// PendingFixtureOptionsCleanup.test.mjs for main.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distRoot = path.resolve(__dirname, '../../../dist-electron/electron/audio');

// --- Module._load patching: force isAppPackaged() -> false so isFixtureMode()
// evaluates the two env vars below, mirroring CaptureRestartRegression.test.mjs.
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
        return { app: { isPackaged: false } };
    }
    return origLoad.apply(this, arguments);
};

const {
    createMicrophoneCapture,
    createSystemAudioCapture,
    onFixtureCaptureCreated,
    waitForFixtureChannelCompletion,
} = await import(path.join(distRoot, 'captureFactory.js'));

const SAMPLE_RATE = 16000;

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
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(audioFormat, 20);
    buf.writeUInt16LE(numChannels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(byteRate, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < numSamples; i++) {
        const value = (i % 32767) - 16000;
        buf.writeInt16LE(value, 44 + i * bytesPerSample);
    }
    return buf;
}

function tmpWavPath(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-replacement-test-'));
    return path.join(dir, name);
}

function setFixtureEnv(wavPath) {
    process.env.IAGO_FIXTURE_MIC = wavPath;
    process.env.IAGO_FIXTURE_SPEAKER = wavPath;
}

// ─── Part 1: onFixtureCaptureCreated notification wiring ────────────────

test('onFixtureCaptureCreated notifies subscribers for every FixtureCapture construction (initial AND replacement), per channel, in order', () => {
    const wavPath = tmpWavPath('notify.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 40 }));
    setFixtureEnv(wavPath);

    const events = [];
    const unsubscribe = onFixtureCaptureCreated((channel, capture) => {
        events.push({ channel, capture });
    });

    const cap1 = createMicrophoneCapture();
    const capA = createSystemAudioCapture();
    const cap2 = createMicrophoneCapture(); // simulates discoveryOpenStt's HANDOFF rebind replacement

    assert.equal(events.length, 3, 'must notify once per construction, including the replacement');
    assert.equal(events[0].channel, 'mic');
    assert.equal(events[0].capture, cap1);
    assert.equal(events[1].channel, 'system');
    assert.equal(events[1].capture, capA);
    assert.equal(events[2].channel, 'mic');
    assert.equal(events[2].capture, cap2, 'the replacement construction must notify with the NEW instance');

    unsubscribe();
    createMicrophoneCapture();
    assert.equal(events.length, 3, 'unsubscribe must stop further notifications');
});

// ─── Part 2: the core regression -- completion tracking survives replacement ───

test('waitForFixtureChannelCompletion resolves once the single capture (no replacement) finishes naturally -- normal non-discovery fixture flow is unaffected', async () => {
    const wavPath = tmpWavPath('single.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 60 }));
    setFixtureEnv(wavPath);

    const cap = createMicrophoneCapture();
    const completion = waitForFixtureChannelCompletion('mic');
    cap.start();
    await completion; // must not hang -- this is the dnd-smoke shape (one capture per channel)
});

test('waitForFixtureChannelCompletion follows the CURRENTLY ACTIVE capture across a mid-playback replacement (discovery HANDOFF rebind), not the destroyed original', async () => {
    const wavPath = tmpWavPath('replace.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 300 }));
    setFixtureEnv(wavPath);

    // Simulates the initial capture built at meeting start.
    const cap1 = createMicrophoneCapture();
    cap1.start();

    let resolveCount = 0;
    const completion = waitForFixtureChannelCompletion('mic').then(() => { resolveCount++; });

    // Simulates rebindMicrophoneCapture's destroy+recreate mid-playback --
    // cap1 never reaches fixture_complete (destroy() strips its listeners).
    await new Promise((r) => setTimeout(r, 40));
    await cap1.destroy();

    const cap2 = createMicrophoneCapture(); // the HANDOFF replacement
    cap2.start();

    // Must not have resolved yet -- proves it isn't just racing a stale
    // 'fixture_complete' that could never fire from the destroyed original.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resolveCount, 0, 'must not resolve before the REPLACEMENT capture finishes playback');

    // A stray fixture_complete from the torn-down original (should never
    // happen post-destroy(), but guarded against explicitly per the fix's
    // requirement that a destroyed instance cannot emit a premature
    // completion) must be ignored -- only the currently-active capture counts.
    cap1.emit('fixture_complete');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resolveCount, 0, 'a stray fixture_complete from the destroyed original must not resolve completion');

    await completion; // must resolve once cap2 (the replacement) naturally finishes
    assert.equal(resolveCount, 1, 'must resolve exactly once, driven by the replacement capture');
});

test('waitForFixtureChannelCompletion called BEFORE any capture exists still resolves once the first-constructed capture for that channel finishes (async pipeline-init race)', async () => {
    const wavPath = tmpWavPath('late.wav');
    fs.writeFileSync(wavPath, buildWav({ durationMs: 50 }));
    // Deliberately reset env + rely on a fresh channel name pairing: system
    // channel has had no capture constructed in this test yet.
    setFixtureEnv(wavPath);

    const completion = waitForFixtureChannelCompletion('system');
    const cap = createSystemAudioCapture(); // constructed AFTER the wait began
    cap.start();
    await completion;
});

// ─── Part 3: static-source wiring assertion on FixtureRun.ts ───────────────
//
// FixtureRun.ts imports Electron's `app` at module scope and drives real
// process-lifetime concerns (app.exit, write streams, IPC-adjacent state) --
// not practically importable headless, matching the documented limitation in
// PendingFixtureOptionsCleanup.test.mjs for main.ts. Assert statically that
// its completion wait is built on the new per-channel primitive rather than
// the old one-shot getLastFixtureCaptures() + direct listener pattern.

const fixtureRunPath = path.resolve(__dirname, '../../FixtureRun.ts');
const fixtureRunSrc = readFileSync(fixtureRunPath, 'utf8');

test('FixtureRun.ts imports waitForFixtureChannelCompletion from captureFactory', () => {
    assert.match(
        fixtureRunSrc,
        /import\s*\{[^}]*waitForFixtureChannelCompletion[^}]*\}\s*from\s*'\.\/audio\/captureFactory'/,
        'FixtureRun.ts must import waitForFixtureChannelCompletion from ./audio/captureFactory',
    );
});

test('waitForFixtureCompletion (FixtureRun.ts) drives its mic/system wait through waitForFixtureChannelCompletion, not a one-shot direct capture.once listener', () => {
    const fnMatch = /function\s+waitForFixtureCompletion\s*\([^)]*\)\s*:\s*Promise<void>\s*\{([\s\S]*?)\n\}/.exec(fixtureRunSrc);
    assert.ok(fnMatch, 'could not locate waitForFixtureCompletion in FixtureRun.ts');
    const body = fnMatch[1];

    assert.match(
        body,
        /waitForFixtureChannelCompletion\s*\(\s*'mic'\s*\)/,
        'waitForFixtureCompletion must wait on waitForFixtureChannelCompletion(\'mic\')',
    );
    assert.match(
        body,
        /waitForFixtureChannelCompletion\s*\(\s*'system'\s*\)/,
        'waitForFixtureCompletion must wait on waitForFixtureChannelCompletion(\'system\')',
    );
});
