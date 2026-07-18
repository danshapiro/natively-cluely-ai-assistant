// Regression test for the fixture-smoke "tail-segment loss" bug (2026-07-17,
// dnd-smoke fixture: interviewer/user finals for the LAST speech segment(s)
// per channel never fired the dm_rules_question dynamic action).
//
// ROOT CAUSE: LocalWhisperSTT.stop() already correctly keeps its per-channel
// worker alive until outstandingFinalCount/pendingAudio drain to zero (see
// LocalWhisperStopFlush.test.mjs) -- but nothing upstream AWAITED that drain.
// main.ts's endMeeting() called stt.stop() then, essentially immediately,
// intelligenceManager.stopMeeting() -- which synchronously snapshots the
// transcript and resets the session. Whisper-small.en finals routinely take
// 6-15s+ (serial per-channel FIFO, further backed up by interleaved
// streaming-partial ticks), so the last 1-2 segments' 'result' messages
// arrive AFTER stopMeeting()'s snapshot -- and, worse, after `_isDraining`
// flips back to false once the (much faster) snapshot+RAG teardown
// completes, at which point the main.ts transcript handler drops them
// entirely (see the `!this.isMeetingActive && !this._isDraining` guard),
// so they never even reach the fixture JSONL log or the persisted meeting.
//
// THE FIX: LocalWhisperSTT.waitForDrain(maxWaitMs) lets a caller await the
// SAME outstandingFinalCount/pendingAudio state stop() already tracks,
// resolving the instant a 'drained' event fires (emitted from
// beginWorkerTermination, the single convergence point for "no more
// outstanding final work"). main.ts's endMeeting() now awaits this (capped
// at STT_DRAIN_MAX_MS) between stt.stop() and intelligenceManager.stopMeeting()
// -- for BOTH the fixture harness and live meetings, since both flow through
// the same endMeeting(). Cloud STT providers don't implement waitForDrain,
// so the optional-chained call site is a no-op for them.
//
// Exercises the REAL compiled production class (dist-electron), not a
// reimplementation -- following the WhisperTranscribeTimeoutUnwedgesQueue.test.mjs
// precedent. beginWorkerTermination/outstandingFinalCount are only
// TypeScript-`private` (erased at compile time), so they're reachable as
// plain properties/methods on the compiled instance for direct testing
// without spinning up a real worker_threads Worker + @huggingface/transformers.
//
// Run via: npm run build:electron && node --test electron/services/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveCompiled(relPath) {
    const compiledPath = path.resolve(__dirname, relPath);
    if (!fs.existsSync(compiledPath)) {
        throw new Error(
            `Compiled file not found: ${compiledPath}\n` +
            `Run 'npm run build:electron' before this test suite.`
        );
    }
    return compiledPath;
}

const { LocalWhisperSTT } = await import(
    pathToFileURL(resolveCompiled('../../../dist-electron/electron/audio/LocalWhisperSTT.js')).href
);

// Minimal stand-in for the worker_threads Worker instance beginWorkerTermination
// tears down -- only the two methods it actually calls.
function fakeWorker() {
    return {
        removeAllListeners: () => {},
        terminate: () => {},
    };
}

describe('LocalWhisperSTT.waitForDrain (fixture-smoke tail-segment-loss fix)', () => {
    test('resolves immediately when nothing is outstanding', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        const start = Date.now();
        await stt.waitForDrain(5000);
        assert.ok(Date.now() - start < 100, 'should not wait when outstandingFinalCount and pendingAudio are both empty');
    });

    test('waits for the drained event instead of resolving early', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        // Simulate: stop() found queued/in-flight final work.
        stt.outstandingFinalCount = 1;

        let resolved = false;
        const p = stt.waitForDrain(5000).then(() => { resolved = true; });

        // Give the event loop a couple ticks -- must NOT have resolved yet.
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(resolved, false, 'must not resolve while outstanding work remains and no drained event has fired');

        // The real convergence point: beginWorkerTermination always emits
        // 'drained', whether draining was in progress or not.
        stt.beginWorkerTermination(fakeWorker());
        await p;
        assert.strictEqual(resolved, true, 'must resolve once beginWorkerTermination fires the drained event');
    });

    test('is bounded by maxWaitMs as a safety net if drained never fires', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.outstandingFinalCount = 1; // never cleared -- simulates a stuck backlog
        const start = Date.now();
        // waitForDrain's own internal safety timer is unref()'d (by design --
        // in the real app it must not pin the process during quit). In this
        // bare test process that can leave nothing else referenced to keep
        // the event loop alive long enough for it to fire, so race it
        // alongside a plain (ref'd) setTimeout as a keep-alive.
        await Promise.all([
            stt.waitForDrain(50),
            new Promise((r) => setTimeout(r, 60)),
        ]);
        const elapsed = Date.now() - start;
        assert.ok(elapsed >= 45 && elapsed < 500, `expected to resolve near the 50ms safety cap, took ${elapsed}ms`);
    });

    test('pendingAudio alone (worker not yet ready) also counts as outstanding', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.pendingAudio.push(new Float32Array(10));

        let resolved = false;
        const p = stt.waitForDrain(5000).then(() => { resolved = true; });
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(resolved, false);

        stt.beginWorkerTermination(fakeWorker());
        await p;
        assert.strictEqual(resolved, true);
    });
});

describe('main.ts STT-drain seam (static source check)', () => {
    const mainSourcePath = path.resolve(__dirname, '../../main.ts');
    const mainSource = fs.readFileSync(mainSourcePath, 'utf8');

    test('endMeeting awaits waitForDrain on both channels before stopMeeting snapshots the transcript', () => {
        const stopIdx = mainSource.indexOf('this.googleSTT?.stop();');
        const drainIdx = mainSource.indexOf('waitForDrain?.(STT_DRAIN_MAX_MS)', stopIdx);
        const stopMeetingIdx = mainSource.indexOf('this.intelligenceManager.stopMeeting()', stopIdx);
        assert.ok(stopIdx >= 0 && drainIdx >= 0 && stopMeetingIdx >= 0, 'all three markers must be present');
        assert.ok(
            stopIdx < drainIdx && drainIdx < stopMeetingIdx,
            'ordering must be: stt.stop() -> await waitForDrain() -> stopMeeting()'
        );
        assert.match(mainSource, /await Promise\.all\(\[\s*this\.googleSTT\?\.waitForDrain\?\.\(STT_DRAIN_MAX_MS\),\s*this\.googleSTT_User\?\.waitForDrain\?\.\(STT_DRAIN_MAX_MS\),\s*\]\);/);
    });
});
