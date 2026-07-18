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
import { EventEmitter } from 'node:events';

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

// Real EventEmitter-backed stand-in for worker recycle tests -- unlike
// fakeWorker() above, this one needs to actually deliver 'message' events
// so attachWorkerListeners' real handler logic runs.
function fakeEmitterWorker() {
    const w = new EventEmitter();
    w.posted = [];
    w.terminated = 0;
    w.postMessage = (msg) => w.posted.push(msg);
    w.terminate = () => { w.terminated++; };
    return w;
}

// Wires stt.spawnWorker (private, erased at compile time) to hand out
// fakeEmitterWorker() instances and drive them through the REAL
// attachWorkerListeners()/'ready' path, instead of constructing a real
// worker_threads Worker (which would try to load an actual model).
function installFakeSpawn(stt) {
    const workers = [];
    stt.spawnWorker = () => {
        const w = fakeEmitterWorker();
        workers.push(w);
        stt.worker = w;
        stt.attachWorkerListeners();
        w.emit('message', { type: 'ready' });
    };
    return workers;
}

const TIMEOUT_ERROR_MESSAGE = 'Transcription failed: pipe() timed out after 20000ms';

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

// Regression coverage for the fixture-smoke "run ends before whisper's tail
// backlog clears" bug (2026-07-17, dnd-smoke: system t5/t6 and mic t3/t4
// finals were still queued/in-flight when the old fixed-quiescence drain
// declared the run done). getPendingFinalCount() is the accessor
// FixtureRun.ts's drain loop polls -- it must report the SAME outstanding
// work waitForDrain() above already awaits (same fields, no duplicated
// bookkeeping), zero when idle, and never negative.
describe('LocalWhisperSTT.getPendingFinalCount (fixture drain accessor)', () => {
    test('is zero when nothing outstanding', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        assert.strictEqual(stt.getPendingFinalCount(), 0);
    });

    test('reflects outstandingFinalCount (dispatched-to-worker finals)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.outstandingFinalCount = 3;
        assert.strictEqual(stt.getPendingFinalCount(), 3);
    });

    test('reflects pendingAudio (worker-not-ready queue) even if outstandingFinalCount is understated', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        // dispatchFinal always increments outstandingFinalCount before queuing,
        // so pendingAudio.length should never exceed it in practice -- but the
        // accessor takes the max defensively, and this proves that guard works.
        stt.pendingAudio.push(new Float32Array(10), new Float32Array(10));
        assert.strictEqual(stt.getPendingFinalCount(), 2);
    });

    test('drops to zero once beginWorkerTermination fires (mirrors waitForDrain convergence)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.outstandingFinalCount = 2;
        assert.strictEqual(stt.getPendingFinalCount(), 2);
        stt.beginWorkerTermination(fakeWorker());
        assert.strictEqual(stt.getPendingFinalCount(), 0);
    });
});

// Regression coverage for the "poisoned worker" bug (2026-07-17 Windows
// fixture trace): whisper inference on a channel worker degrades and then
// hangs PERMANENTLY -- every subsequent transcribe on that same worker also
// times out (mic t3/t4, system s4/t5 -- 4 consecutive hangs). The old
// pipe()-timeout handling (16a1dcb) correctly unwedged the FIFO by making
// the timeout reject, but never replaced the poisoned worker object itself,
// so every later segment on that channel was lost with no error visible
// anywhere but the timeout log line.
//
// THE FIX: attachWorkerListeners' 'error' handler now detects the
// pipe()-timeout message (`*timed out after*`, from whisperWorker.ts's
// raceWithTimeout) and calls recycleWorker(): terminate the poisoned worker
// immediately and cold-start a fresh one via the existing spawnWorker()
// path. Segments dispatched before the fresh worker reports 'ready' queue
// into pendingAudio via dispatchFinal's existing !workerReady branch and
// are flushed to the NEW worker by flushPending() -- no separate
// re-dispatch machinery needed. Capped at MAX_WORKER_RECYCLES (3) per
// session/channel; past the cap, falls back to the pre-fix
// timeout-and-drop behavior (worker left in place, no further recycling).
describe('LocalWhisperSTT worker recycle on transcribe-timeout (poisoned-pipeline fix)', () => {
    test('a pipe()-timeout error terminates the poisoned worker and spawns a fresh one', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);

        stt.spawnWorker(); // simulates the initial spawnWorker() call from start()
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't7', message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(original.terminated, 1, 'the poisoned worker must be terminated');
        assert.notStrictEqual(stt.worker, original, 'stt.worker must now point at a fresh worker instance');
        assert.strictEqual(stt.workerReady, true, 'fresh worker in this test reports ready synchronously');
    });

    test('a final segment dispatched after recycle goes to the fresh worker, never the poisoned one', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't1', message: TIMEOUT_ERROR_MESSAGE });
        const fresh = stt.worker;
        assert.notStrictEqual(fresh, original);

        stt.dispatchFinal(new Float32Array(10));

        assert.strictEqual(fresh.posted.length, 1, 'the next final segment must be sent to the fresh worker');
        assert.strictEqual(original.posted.length, 0, 'the poisoned worker must receive no further work');
    });

    test('a streaming-tick timeout also triggers recycle (poisoning is not final-only)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        // 's'-prefixed taskId: a streaming partial, not a final.
        original.emit('message', { type: 'error', taskId: 's4', message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(original.terminated, 1);
        assert.notStrictEqual(stt.worker, original);
    });

    test('recycling is capped at 3 per session -- the 4th timeout falls back to timeout-and-drop', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        const workers = installFakeSpawn(stt);
        stt.spawnWorker();

        for (let i = 0; i < 3; i++) {
            stt.worker.emit('message', { type: 'error', taskId: `t${i}`, message: TIMEOUT_ERROR_MESSAGE });
        }
        assert.strictEqual(workers.length, 4, '1 initial worker + 3 recycles = 4 workers total');
        const exhaustedWorker = stt.worker;

        exhaustedWorker.emit('message', { type: 'error', taskId: 't99', message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(workers.length, 4, 'no additional worker is spawned once the recycle cap is reached');
        assert.strictEqual(stt.worker, exhaustedWorker, 'the exhausted worker remains in place (current timeout-and-drop behavior)');
        assert.strictEqual(exhaustedWorker.terminated, 0, 'the worker at the cap is not torn down by recycle logic');
    });

    test('workerRecycleCount resets to zero on a new session start()', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.workerRecycleCount = 3; // simulate an exhausted previous session
        // Avoid side effects unrelated to this assertion (real worker spawn,
        // live streaming-loop timer) -- start() itself is what we're testing.
        stt.spawnWorker = () => {};
        stt.startStreamingLoop = () => {};
        stt.start();
        assert.strictEqual(stt.workerRecycleCount, 0);
        stt.stop();
    });

    test('a non-timeout error does not trigger a recycle', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        const workers = installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't1', message: 'Transcription failed: some other error' });

        assert.strictEqual(workers.length, 1, 'no recycle for a non-timeout error');
        assert.strictEqual(stt.worker, original);
        assert.strictEqual(original.terminated, 0);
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

    test('exposes getPendingSttFinalCount aggregating both channels for fixture autorun', () => {
        assert.match(
            mainSource,
            /getPendingSttFinalCount\(\)\s*:\s*number\s*{\s*return\s*\(this\.googleSTT\?\.getPendingFinalCount\?\.\(\)\s*\?\?\s*0\)\s*\+\s*\(this\.googleSTT_User\?\.getPendingFinalCount\?\.\(\)\s*\?\?\s*0\);/,
            'getPendingSttFinalCount must sum both channels, optional-chained so cloud providers (no getPendingFinalCount) contribute 0'
        );
    });

    test('exposes waitForMeetingTeardown awaiting the background endMeeting IIFE', () => {
        assert.match(
            mainSource,
            /waitForMeetingTeardown\(\)\s*:\s*Promise<void>\s*{\s*await\s*this\._pendingTeardown;\s*}/,
            'waitForMeetingTeardown must await _pendingTeardown so fixture autorun does not exit before trailing finals are persisted'
        );
    });
});

// Regression coverage for the fixture-smoke "run ends before whisper's tail
// backlog clears" bug: FixtureRun.ts's drain loop must gate on pending
// final-transcribe work (via appState.getPendingSttFinalCount()), not just
// transcript-event quiescence, and the process must not write run_end / exit
// until endMeeting()'s background teardown (which persists trailing finals)
// has actually completed.
describe('FixtureRun.ts drain/teardown seam (static source check)', () => {
    const fixtureRunSourcePath = path.resolve(__dirname, '../../FixtureRun.ts');
    const fixtureRunSource = fs.readFileSync(fixtureRunSourcePath, 'utf8');

    test('quiescence loop requires pendingFinalCount === 0 in addition to transcript-age quiescence', () => {
        assert.match(
            fixtureRunSource,
            /waitedMs\s*>=\s*drainFloorMs\s*&&\s*lastTranscriptAgeMs\s*>=\s*quiescenceMs\s*&&\s*pendingFinalCount\s*===\s*0/,
            'the drain loop must not declare quiescence while whisper still owes final transcripts'
        );
    });

    test('pendingFinalCount is sourced from appState.getPendingSttFinalCount()', () => {
        assert.match(fixtureRunSource, /\(\)\s*=>\s*appState\.getPendingSttFinalCount\(\)/);
    });

    test('drain max cap is raised to 90s to accommodate degraded serial whisper latency', () => {
        assert.match(fixtureRunSource, /DEFAULT_DRAIN_MAX_MS\s*=\s*90000/);
    });

    test('run_end is written only after racing endMeeting background teardown against a bounded cap', () => {
        // Regression guard for the 2026-07-17 "run_end never written" bug:
        // waitForMeetingTeardown() is unbounded (teardown includes
        // stopMeeting()'s post-call summary LLM ladder, which never
        // completes in the keyless fixture env), so it must be raced
        // against a cap -- never awaited directly -- with run_end written
        // unconditionally once the race settles either way.
        const endMeetingIdx = fixtureRunSource.indexOf('await appState.endMeeting();');
        const raceIdx = fixtureRunSource.indexOf('Promise.race([', endMeetingIdx);
        const teardownCallIdx = fixtureRunSource.indexOf('appState.waitForMeetingTeardown()', endMeetingIdx);
        const runEndIdx = fixtureRunSource.indexOf("fixtureLog('run_end'", raceIdx);
        assert.ok(
            endMeetingIdx >= 0 && raceIdx >= 0 && teardownCallIdx >= 0 && runEndIdx >= 0,
            'all markers must be present'
        );
        assert.ok(
            endMeetingIdx < raceIdx && raceIdx < teardownCallIdx && teardownCallIdx < runEndIdx,
            'ordering must be: endMeeting() -> bounded Promise.race (including waitForMeetingTeardown()) -> run_end log'
        );
        // waitForMeetingTeardown() must NOT be awaited directly (unbounded) --
        // only referenced inside the race.
        assert.doesNotMatch(
            fixtureRunSource,
            /await appState\.waitForMeetingTeardown\(\);/,
            'waitForMeetingTeardown() must not be awaited directly -- it has no internal bound and can hang forever on the post-call summary LLM ladder'
        );
    });

    test('the teardown race is bounded by a 20s cap so a hung teardown cannot block run_end forever', () => {
        assert.match(fixtureRunSource, /DEFAULT_TEARDOWN_WAIT_CAP_MS\s*=\s*20000/);
    });
});
