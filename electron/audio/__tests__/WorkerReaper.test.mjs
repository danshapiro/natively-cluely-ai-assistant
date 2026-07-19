// Tests for workerReaper.mjs's graceTerminateWorker() -- the graceful reaper
// that replaces immediate worker.terminate() calls on whisper workers that
// may have an onnxruntime-node DirectML inference in flight.
//
// THE BUG THIS FIXES (2026-07-19 fixture-smoke run 3, Windows): the app died
// with a native abort (0xFFFF7003, crashpad "not connected") the instant
// LocalWhisperSTT.recycleWorker() force-terminated a worker whose timed-out
// pipe() call was still executing natively on the worker's libuv threadpool
// (DirectML EP, shared GPU device with the other channel's live worker and
// a cold-starting replacement). worker_threads' terminate() tears the thread
// down mid-native-call; ORT/DML has no safe way to be interrupted there.
//
// THE FIX: never synchronously force-terminate. graceTerminateWorker() sends
// a cooperative {type:'shutdown'} message (the worker settles its in-flight
// pipe, disposes the pipeline, and self-exits -- see whisperWorker.ts /
// whisperShutdown.mjs), and only falls back to a hard terminate() after a
// bounded grace window -- routed through the workerLifecycleGate so the
// forced teardown can never overlap a fresh worker spawn's DML session init.
//
// Run via: node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
    graceTerminateWorker,
    DEFAULT_REAP_GRACE_MS,
    HARD_TERMINATE_GATE_CAP_MS,
} from '../whisper/workerReaper.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mirrors the fakeEmitterWorker pattern from LocalWhisperWaitForDrain.test.mjs:
// a real EventEmitter so 'exit' / 'message' listeners actually deliver.
function fakeWorker() {
    const w = new EventEmitter();
    w.posted = [];
    w.terminated = 0;
    w.postMessage = (msg) => w.posted.push(msg);
    w.terminate = () => { w.terminated++; return Promise.resolve(0); };
    return w;
}

describe('graceTerminateWorker: cooperative shutdown first', () => {
    test('sends {type:"shutdown"} immediately and does NOT terminate before the grace window', async () => {
        const w = fakeWorker();
        graceTerminateWorker(w, { label: 'test', graceMs: 200 });
        assert.deepStrictEqual(w.posted, [{ type: 'shutdown' }], 'cooperative shutdown must be the first and only message sent');
        await sleep(30);
        assert.strictEqual(w.terminated, 0, 'no hard terminate while the grace window is still open');
    });

    test('hard-terminates as fallback after the grace window if the worker never exits', async () => {
        const w = fakeWorker();
        graceTerminateWorker(w, { label: 'test', graceMs: 40 });
        await sleep(120);
        assert.strictEqual(w.terminated, 1, 'the hard-terminate fallback must fire after graceMs');
    });

    test('a worker that exits cooperatively within grace is never hard-terminated', async () => {
        const w = fakeWorker();
        graceTerminateWorker(w, { label: 'test', graceMs: 40 });
        w.emit('exit', 0);
        await sleep(120);
        assert.strictEqual(w.terminated, 0, 'cooperative exit must cancel the hard-terminate fallback');
    });

    test('falls back to immediate hard terminate when the shutdown message cannot even be sent (worker channel already dead)', () => {
        const w = fakeWorker();
        w.postMessage = () => { throw new Error('worker is closed'); };
        graceTerminateWorker(w, { label: 'test', graceMs: 5000 });
        assert.strictEqual(w.terminated, 1, 'an unreachable worker cannot cooperate -- terminate now, not after a pointless grace wait');
    });
});

describe('graceTerminateWorker: gate integration (hard terminate must never overlap a spawn)', () => {
    test('routes the fallback hard terminate through the provided lifecycle gate', async () => {
        const w = fakeWorker();
        const gateCalls = [];
        const gate = {
            runExclusive: (label, fn, opts) => {
                gateCalls.push({ label, opts });
                return Promise.resolve(fn());
            },
        };
        graceTerminateWorker(w, { label: 'mic-recycle', graceMs: 30, gate });
        await sleep(100);
        assert.strictEqual(w.terminated, 1);
        assert.strictEqual(gateCalls.length, 1, 'exactly one gated operation: the hard terminate');
        assert.ok(gateCalls[0].label.includes('hard-terminate'), 'gate label must identify the operation as a hard terminate');
        assert.ok(gateCalls[0].label.includes('mic-recycle'), 'gate label must carry the caller label for log correlation');
        assert.strictEqual(gateCalls[0].opts.capMs, HARD_TERMINATE_GATE_CAP_MS, 'the gate hold must be bounded so a stuck terminate cannot block spawns forever');
    });

    test('cooperative shutdown does NOT go through the gate (only forced teardowns and spawns are serialized)', async () => {
        const w = fakeWorker();
        let gateUses = 0;
        const gate = { runExclusive: (label, fn) => { gateUses++; return Promise.resolve(fn()); } };
        graceTerminateWorker(w, { label: 'test', graceMs: 40 , gate });
        w.emit('exit', 0); // cooperative exit -- fallback never fires
        await sleep(100);
        assert.strictEqual(gateUses, 0, 'a cooperative exit involves zero gated operations');
    });
});

describe('graceTerminateWorker: reaper instrumentation', () => {
    test('logs the shutdown-drained report from the dying worker (unsettled-pipe visibility for the crash investigation)', async () => {
        const w = fakeWorker();
        const logged = [];
        graceTerminateWorker(w, { label: 'mic', graceMs: 200, log: (m) => logged.push(String(m)) });
        w.emit('message', { type: 'shutdown-drained', unsettledPipeTaskId: 't4' });
        assert.ok(
            logged.some((m) => m.includes('t4')),
            'the reaper must surface which taskId (if any) still had an unsettled native pipe() at shutdown',
        );
        w.emit('exit', 0);
    });

    test('swallows late error events from the dying worker (no unhandled EventEmitter error crash)', async () => {
        const w = fakeWorker();
        graceTerminateWorker(w, { label: 'test', graceMs: 40 });
        // Without an 'error' listener this would throw synchronously and
        // crash the process -- the exact class of teardown-window crash
        // this whole change exists to remove.
        assert.doesNotThrow(() => w.emit('error', new Error('thread died noisily')));
        await sleep(100);
    });

    test('default grace is 30s (bounded, unref-able -- must not pin the event loop on quit)', () => {
        assert.strictEqual(DEFAULT_REAP_GRACE_MS, 30_000);
    });
});
