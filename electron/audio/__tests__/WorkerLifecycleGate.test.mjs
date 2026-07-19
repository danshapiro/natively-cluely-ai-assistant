// Tests for workerLifecycleGate.mjs -- the module-level async gate that
// serializes whisper worker_threads lifecycle transitions (new Worker()
// spawns and fallback hard terminate() calls) across LocalWhisperSTT (both
// channels) and ModelPreloader.
//
// THE BUG THIS SUPPORTS FIXING (2026-07-19 fixture-smoke run 3, Windows,
// native abort 0xFFFF7003): recycleWorker() force-terminated a worker whose
// onnxruntime-node DirectML inference was still executing natively, while a
// replacement worker's DML session init raced the teardown on the same GPU
// device. Three worker teardowns/starts landed inside a ~22s window
// (preloader unclaimed-warm terminate, recycle terminate, cold-start spawn).
// The gate guarantees a hard teardown never overlaps a fresh spawn.
//
// DEADLOCK SAFETY REQUIREMENT: a worker stuck in a native DML call may NEVER
// exit -- so a gated operation that never settles must not wedge the gate
// forever. Every hold is bounded by capMs; when the cap fires, the gate
// releases (the operation continues unsupervised) and the FIFO advances.
//
// Pure .mjs module imported directly from source (whisperRecycleQueue.mjs /
// systemAudioHealthClassifier.mjs precedent) -- no build step needed.
// Run via: node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
    createWorkerLifecycleGate,
    workerLifecycleGate,
    DEFAULT_GATE_HOLD_CAP_MS,
} from '../whisper/workerLifecycleGate.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('workerLifecycleGate: synchronous fast path', () => {
    test('runs fn SYNCHRONOUSLY when the gate is free (spawnWorker must keep its sync contract)', () => {
        const gate = createWorkerLifecycleGate();
        let ran = false;
        gate.runExclusive('spawn:test', () => { ran = true; return 'worker'; });
        assert.strictEqual(ran, true, 'fn must have run before runExclusive returned -- LocalWhisperSTT.spawnWorker relies on this to stay synchronous when no teardown is in flight');
    });

    test('resolves the returned promise with the fn return value', async () => {
        const gate = createWorkerLifecycleGate();
        const value = await gate.runExclusive('spawn:test', () => 42);
        assert.strictEqual(value, 42);
    });

    test('a synchronously-throwing fn rejects the returned promise AND releases the gate', async () => {
        const gate = createWorkerLifecycleGate();
        await assert.rejects(
            gate.runExclusive('spawn:test', () => { throw new Error('boom'); }),
            /boom/,
        );
        // Gate must be usable again.
        let ran = false;
        gate.runExclusive('spawn:after-throw', () => { ran = true; });
        assert.strictEqual(ran, true);
    });
});

describe('workerLifecycleGate: FIFO serialization', () => {
    test('overlapping operations run one at a time in FIFO order', async () => {
        const gate = createWorkerLifecycleGate();
        const order = [];
        let releaseFirst;
        const firstDone = new Promise((r) => { releaseFirst = r; });

        const p1 = gate.runExclusive('hard-terminate:a', async () => {
            order.push('a:start');
            await firstDone;
            order.push('a:end');
        });
        const p2 = gate.runExclusive('spawn:b', () => { order.push('b'); });
        const p3 = gate.runExclusive('spawn:c', () => { order.push('c'); });

        await tick();
        assert.deepStrictEqual(order, ['a:start'], 'b and c must wait while a holds the gate');

        releaseFirst();
        await Promise.all([p1, p2, p3]);
        assert.deepStrictEqual(order, ['a:start', 'a:end', 'b', 'c'], 'strict FIFO: b before c, both after a fully released');
    });

    test('an async rejection releases the gate and does not wedge later operations', async () => {
        const gate = createWorkerLifecycleGate();
        const p1 = gate.runExclusive('hard-terminate:x', async () => {
            throw new Error('terminate failed');
        });
        await assert.rejects(p1, /terminate failed/);
        let ran = false;
        await gate.runExclusive('spawn:y', () => { ran = true; });
        assert.strictEqual(ran, true);
    });
});

describe('workerLifecycleGate: bounded hold (never deadlocks on a participant that never completes)', () => {
    test('a never-settling operation releases the gate at capMs so queued operations still run', async () => {
        const warnings = [];
        const gate = createWorkerLifecycleGate({ log: (m) => warnings.push(m) });
        const order = [];

        // Simulates worker.terminate() on a thread stuck in a native DML
        // call -- the promise NEVER settles.
        gate.runExclusive('hard-terminate:stuck', () => new Promise(() => {}), { capMs: 40 });
        const p2 = gate.runExclusive('spawn:queued', () => { order.push('queued'); });

        await sleep(15);
        assert.deepStrictEqual(order, [], 'queued op must wait until the cap fires');

        // The gate's cap timer is unref'd by design (must not pin the event
        // loop on app quit), so in this bare test process nothing else keeps
        // the loop alive long enough for it to fire -- race a plain (ref'd)
        // setTimeout as a keep-alive (same pattern as the waitForDrain test).
        await Promise.all([
            p2, // must settle -- if the cap did not release the gate this hangs the test
            sleep(80),
        ]);
        assert.deepStrictEqual(order, ['queued'], 'queued op runs after the cap releases the stuck holder');
        assert.ok(
            warnings.some((m) => String(m).includes('hard-terminate:stuck')),
            'the cap-release must be logged with the stuck operation label',
        );
    });

    test('the cap does not fire for operations that settle normally (no spurious release warnings)', async () => {
        const warnings = [];
        const gate = createWorkerLifecycleGate({ log: (m) => warnings.push(m) });
        await gate.runExclusive('spawn:fast', async () => { await tick(); }, { capMs: 5000 });
        await sleep(20);
        assert.deepStrictEqual(warnings, []);
    });

    test('default cap is 30s -- long enough for a real worker.terminate() but bounded', () => {
        assert.strictEqual(DEFAULT_GATE_HOLD_CAP_MS, 30_000);
    });
});

describe('workerLifecycleGate: shared singleton', () => {
    test('exports a module-level singleton so LocalWhisperSTT (both channels) and ModelPreloader share ONE gate', () => {
        assert.strictEqual(typeof workerLifecycleGate.runExclusive, 'function');
    });
});
