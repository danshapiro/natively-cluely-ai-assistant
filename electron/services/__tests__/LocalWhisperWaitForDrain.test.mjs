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

// Fake child-process transport (utilityProcess stand-in): EventEmitter +
// the exact surface production code touches -- postMessage, kill()
// (OS-level, returns boolean), 'message'/'exit' events. worker_threads'
// terminate() is GONE (run-4: terminating a Worker mid-DML raised an MSVC
// C++ exception into the shared process, 0xE06D7363).
function fakeWorker() {
    const w = new EventEmitter();
    w.posted = [];
    w.killed = 0;
    w.postMessage = (msg) => w.posted.push(msg);
    w.kill = () => { w.killed++; return true; };
    return w;
}

// Alias kept for the recycle tests' readability -- same fake child transport.
function fakeEmitterWorker() {
    return fakeWorker();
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
    test('a pipe()-timeout error reaps the poisoned worker (cooperative shutdown, NOT immediate terminate) and spawns a fresh one', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);

        stt.spawnWorker(); // simulates the initial spawnWorker() call from start()
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't7', message: TIMEOUT_ERROR_MESSAGE });

        // 2026-07-19 native-abort fix: terminate() on a worker whose DirectML
        // inference is still executing natively crashes the whole app
        // (0xFFFF7003). The recycle must send a cooperative shutdown instead;
        // the hard terminate is only the reaper's bounded-grace FALLBACK.
        assert.ok(original.posted.some(m => m.type === 'shutdown'), 'the poisoned worker must be asked to shut down cooperatively');
        assert.strictEqual(original.killed, 0, 'no immediate hard terminate -- that is the crash trigger this fix removes');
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
        assert.strictEqual(
            original.posted.filter(m => m.type === 'transcribe').length, 0,
            'the poisoned worker must receive no further transcribe work (its only post-recycle message is the shutdown request)',
        );
    });

    test('a streaming-tick timeout also triggers recycle (poisoning is not final-only)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        // 's'-prefixed taskId: a streaming partial, not a final.
        original.emit('message', { type: 'error', taskId: 's4', message: TIMEOUT_ERROR_MESSAGE });

        assert.ok(original.posted.some(m => m.type === 'shutdown'), 'streaming-timeout recycle also reaps cooperatively');
        assert.strictEqual(original.killed, 0);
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
        assert.strictEqual(exhaustedWorker.killed, 0, 'the worker at the cap is not torn down by recycle logic');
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
        assert.strictEqual(original.killed, 0);
    });
});

// Regression coverage for the "recycle loses in-flight finals" bug
// (2026-07-19 fixture-smoke on Windows, 73% CPU across 32 cores): the
// worker-recycle fix above correctly terminates a poisoned worker and
// spawns a fresh one -- but every final-transcribe task ALREADY dispatched
// to the dead worker (postMessage sent, awaiting 'result') was permanently
// lost. dispatchFinal()/sendTranscribe() retained no client-side copy of
// the audio, so those segments could never be recovered, and
// outstandingFinalCount was never reconciled for them either -- stop()'s
// drain would wait forever (until the 90s waitForDrain cap) for a count
// that could never reach zero. Evidence: mic channel dispatched finals
// t1-t4; t1 timed out -> recycle -> t2-t4 never resolved; 0 user finals;
// teardown=timed-out, pendingFinalCount=6/8.
//
// THE FIX: LocalWhisperSTT now retains a taskId -> {audio, retries} map
// (inFlightFinals) for every dispatched final. recycleWorker() gathers
// every task still in that map (INCLUDING the one whose timeout triggered
// the recycle -- it produced no text, so it deserves one retry too) and
// asks the pure planFinalTaskRecycle() (whisperRecycleQueue.mjs) what to
// do with each: retry once against the replacement worker, or drop with
// outstandingFinalCount reconciliation (either because it already used its
// one retry, or because the session is no longer active and no
// replacement worker will ever come along to process it).
describe('LocalWhisperSTT recycle task-loss fix (in-flight finals requeued, not lost)', () => {
    test('finals already in flight when the worker recycles are requeued to the replacement worker, not lost', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        // Three finals dispatched to the healthy worker -- mirrors the
        // fixture trace: t1 times out, t2/t3 are still awaiting a 'result'
        // when that happens.
        stt.dispatchFinal(new Float32Array(10));
        stt.dispatchFinal(new Float32Array(10));
        stt.dispatchFinal(new Float32Array(10));
        assert.strictEqual(original.posted.length, 3, 'all three finals dispatched to the original worker');
        const [t1] = original.posted.map(m => m.taskId);

        original.emit('message', { type: 'error', taskId: t1, message: TIMEOUT_ERROR_MESSAGE });

        const fresh = stt.worker;
        assert.notStrictEqual(fresh, original);
        assert.strictEqual(
            fresh.posted.length, 3,
            'all three in-flight finals (t1 included) must be re-dispatched to the replacement worker, none silently dropped',
        );
    });

    test('outstandingFinalCount does not leak or double-count across a successful requeue', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        stt.dispatchFinal(new Float32Array(10));
        assert.strictEqual(stt.outstandingFinalCount, 2);

        const [t1] = original.posted.map(m => m.taskId);
        original.emit('message', { type: 'error', taskId: t1, message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(
            stt.outstandingFinalCount, 2,
            'count must still reflect both tasks -- requeued, not resolved, and not double-counted by the retry dispatch',
        );

        // Resolve both retried tasks against the fresh worker -- count must
        // drain to zero exactly like any normal result.
        const fresh = stt.worker;
        fresh.posted.forEach(m => {
            fresh.emit('message', { type: 'result', taskId: m.taskId, text: 'ok' });
        });
        assert.strictEqual(stt.outstandingFinalCount, 0);
    });

    test('a recycle triggered after the session has already stopped drops in-flight finals and lets drain complete (no 90s hang)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        stt.dispatchFinal(new Float32Array(10));
        const [t1] = original.posted.map(m => m.taskId);
        assert.strictEqual(stt.outstandingFinalCount, 2);

        // stop() already ran and kept this worker alive to drain (isActive
        // false, isDrainingFinals true) when the timeout fires -- no
        // replacement worker will ever be spawned to process a requeue.
        stt.isActive = false;
        stt.isDrainingFinals = true;

        let drained = false;
        stt.once('drained', () => { drained = true; });

        original.emit('message', { type: 'error', taskId: t1, message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(drained, true, "'drained' must fire -- nothing will ever process a requeued task with isActive=false");
        assert.strictEqual(stt.outstandingFinalCount, 0, 'count must be fully reconciled, not left stuck non-zero');
        assert.strictEqual(stt.pendingAudio.length, 0, 'no orphaned entries left in pendingAudio with no worker to flush them');
    });

    test('a final that times out twice (already used its one retry) is dropped on the second recycle, with count reconciliation', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        const [t1] = original.posted.map(m => m.taskId);
        assert.strictEqual(stt.outstandingFinalCount, 1);

        // First timeout: t1 gets one retry, re-dispatched under a NEW
        // taskId to the fresh worker.
        original.emit('message', { type: 'error', taskId: t1, message: TIMEOUT_ERROR_MESSAGE });
        const fresh1 = stt.worker;
        assert.strictEqual(fresh1.posted.length, 1, 'the retry must be dispatched to the fresh worker');
        assert.strictEqual(stt.outstandingFinalCount, 1, 'still outstanding -- retried, not resolved');
        const retryTaskId = fresh1.posted[0].taskId;

        // Second timeout on the SAME retried task -- it already used its
        // one retry, so this time it must be dropped, with the count
        // reconciled down instead of leaking.
        fresh1.emit('message', { type: 'error', taskId: retryTaskId, message: TIMEOUT_ERROR_MESSAGE });
        const fresh2 = stt.worker;
        assert.notStrictEqual(fresh2, fresh1);
        assert.strictEqual(fresh2.posted.length, 0, 'the task must be DROPPED on its second timeout, not retried again');
        assert.strictEqual(stt.outstandingFinalCount, 0, 'count must reconcile to zero once the task is dropped');
    });

    test('a fresh final dispatched after a requeue still reaches the replacement worker alongside the retried ones', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        const [t1] = original.posted.map(m => m.taskId);
        original.emit('message', { type: 'error', taskId: t1, message: TIMEOUT_ERROR_MESSAGE });

        const fresh = stt.worker;
        assert.strictEqual(fresh.posted.length, 1, 'the retried task reaches the fresh worker');

        stt.dispatchFinal(new Float32Array(10));
        assert.strictEqual(fresh.posted.length, 2, 'a brand-new final dispatched afterward also reaches the fresh worker');
    });
});

// Regression coverage for the 2026-07-19 NATIVE ABORT (fixture-smoke run 3,
// Windows, exit 0xFFFF7003 / crashpad "not connected"): recycleWorker()
// called dead.terminate() IMMEDIATELY on a worker whose timed-out pipe()
// call was still executing natively on the worker's libuv threadpool
// (onnxruntime-node DirectML EP) -- while the replacement worker's DML
// session init raced that teardown on the same GPU device. worker_threads
// terminate() mid-native-DML-call aborts the whole process.
//
// THE FIX: recycleWorker() spawns the replacement first (in-flight finals
// are re-planned exactly as before), then hands the poisoned worker to the
// graceful reaper (workerReaper.mjs): cooperative {type:'shutdown'} message
// first, hard terminate() only as a bounded-grace fallback -- and that
// fallback is serialized against ALL worker spawns through the shared
// workerLifecycleGate so a forced teardown can never overlap a fresh DML
// session init.
describe('LocalWhisperSTT recycle graceful reaper (native-abort fix: shutdown-first, grace-bounded terminate)', () => {
    test('recycle sends cooperative shutdown before any terminate; hard terminate fires only after the grace window', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        stt.workerReapGraceMs = 40; // production default 30s -- shrink for the test
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't1', message: TIMEOUT_ERROR_MESSAGE });

        assert.deepStrictEqual(
            original.posted.filter(m => m.type === 'shutdown').length, 1,
            'exactly one cooperative shutdown request must be sent to the dead worker',
        );
        assert.strictEqual(original.killed, 0, 'no hard terminate inside the grace window');

        await new Promise(r => setTimeout(r, 140));
        assert.strictEqual(original.killed, 1, 'the hard-terminate fallback must fire after graceMs if the worker never exits');
    });

    test('a dead worker that exits cooperatively within grace is never hard-terminated', async () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        stt.workerReapGraceMs = 40;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        original.emit('message', { type: 'error', taskId: 't1', message: TIMEOUT_ERROR_MESSAGE });
        original.emit('exit', 0); // cooperative self-exit (worker's shutdown handler ran)

        await new Promise(r => setTimeout(r, 140));
        assert.strictEqual(original.killed, 0, 'cooperative exit must cancel the fallback -- terminate mid-DML is the crash trigger');
    });

    test('the replacement worker spawns IMMEDIATELY -- it never waits for the dead worker to exit', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        original.emit('message', { type: 'error', taskId: original.posted[0].taskId, message: TIMEOUT_ERROR_MESSAGE });

        // Synchronously after the recycle: fresh worker in place, requeued
        // final already flowing to it, dead worker still "alive" (no exit).
        const fresh = stt.worker;
        assert.notStrictEqual(fresh, original, 'replacement must exist synchronously after recycle');
        assert.strictEqual(fresh.posted.filter(m => m.type === 'transcribe').length, 1, 'the requeued in-flight final must reach the replacement without waiting for the dead worker');
        assert.strictEqual(original.killed, 0, 'the dead worker has not even been hard-terminated yet');
    });

    test('a recycle after stop() still reaps the dead worker gracefully (shutdown sent, no immediate terminate)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        stt.isActive = false;
        stt.isDrainingFinals = true;

        original.emit('message', { type: 'error', taskId: original.posted[0].taskId, message: TIMEOUT_ERROR_MESSAGE });

        assert.ok(original.posted.some(m => m.type === 'shutdown'), 'post-stop recycle must also use cooperative shutdown');
        assert.strictEqual(original.killed, 0, 'no immediate terminate on the post-stop path either');
    });
});

// PROCESS ISOLATION (attempt 2, run-4 evidence): whisper workers are now
// Electron utilityProcess children. Two new behaviors:
//   1. A native crash inside the worker takes only the CHILD down -- the
//      host sees an unexpected 'exit' event and must recover the channel
//      (respawn, replan in-flight finals) instead of dying with it.
//   2. A killed child that never emits 'exit' is a leaked zombie (counted
//      in workerReaper.mjs); past MAX_LEAKED_ZOMBIES the channel must stop
//      recycling (pre-fix timeout-and-drop fallback) rather than stacking
//      a 4th corpse -- but must NEVER block on one.
describe('LocalWhisperSTT process isolation (unexpected child exit + zombie cap)', () => {
    test('an unexpected worker exit (isolated native crash) respawns the channel and requeues in-flight finals', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        stt.dispatchFinal(new Float32Array(10));
        stt.dispatchFinal(new Float32Array(10));
        assert.strictEqual(original.posted.filter(m => m.type === 'transcribe').length, 2);

        // The child process dies (e.g. DML crash) -- 0 warning, just 'exit'.
        original.emit('exit', 0xC0000005);

        const fresh = stt.worker;
        assert.notStrictEqual(fresh, original, 'a replacement must be spawned after an unexpected child exit');
        assert.strictEqual(
            fresh.posted.filter(m => m.type === 'transcribe').length, 2,
            'both in-flight finals must be requeued to the replacement (same replan path as a timeout recycle)',
        );
        assert.strictEqual(original.killed, 0, 'the child is already dead -- nothing to kill or reap');
        assert.ok(!original.posted.some(m => m.type === 'shutdown'), 'no shutdown message to a corpse');
    });

    test('an unexpected exit of an ALREADY-REPLACED worker is ignored (stale exit from a reaped child)', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        const workers = installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;

        // Recycle replaces the worker; the reaped original later exits.
        original.emit('message', { type: 'error', taskId: 't1', message: TIMEOUT_ERROR_MESSAGE });
        const fresh = stt.worker;
        assert.notStrictEqual(fresh, original);
        const workerCountAfterRecycle = workers.length;

        original.emit('exit', 0);

        assert.strictEqual(workers.length, workerCountAfterRecycle, 'a stale exit must not trigger another respawn');
        assert.strictEqual(stt.worker, fresh);
    });

    test('past the leaked-zombie cap, a timeout no longer recycles (no 4th corpse) -- worker left in place, pipeline not blocked', () => {
        const stt = new LocalWhisperSTT('Xenova/whisper-tiny.en');
        stt.isActive = true;
        const workers = installFakeSpawn(stt);
        stt.spawnWorker();
        const original = stt.worker;
        // Injection seam: the compiled bundle carries its own copy of
        // workerReaper.mjs's module state, so tests override the accessor.
        stt.zombieLeakCount = () => 3;

        original.emit('message', { type: 'error', taskId: 't1', message: TIMEOUT_ERROR_MESSAGE });

        assert.strictEqual(workers.length, 1, 'no replacement may be spawned while 3 corpses are leaked');
        assert.strictEqual(stt.worker, original, 'the worker stays in place (pre-fix timeout-and-drop fallback)');
        assert.strictEqual(original.killed, 0);
        assert.ok(!original.posted.some(m => m.type === 'shutdown'), 'no reap either -- nothing changes');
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
