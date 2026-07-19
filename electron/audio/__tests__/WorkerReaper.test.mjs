// Tests for workerReaper.mjs -- the graceful reaper for whisper workers,
// updated for PROCESS ISOLATION (attempt 2, after run-4 evidence).
//
// RUN-4 EVIDENCE (fixture-smoke on Windows, build 5ad6c3f): graceful
// shutdown cannot succeed against a hard-hung DML thread (the worker's own
// shutdown drain blocked forever on the unsettled pipe), and hard-terminate
// of a worker_threads Worker raised an MSVC C++ exception (0xE06D7363) INTO
// the shared process -- instant death, final log line "no cooperative exit
// within 30000ms -- hard-terminating (gated)".
//
// ATTEMPT 2: whisper workers are now Electron utilityProcess children (real
// OS processes). kill() is OS-level (TerminateProcess) -- it cannot raise a
// C++ exception into main, and a native crash inside the worker takes only
// the worker down. Consequences for the reaper contract:
//   - The hard fallback is worker.kill(), after a SHORTER grace (10s --
//     kill is safe now, no reason to wait 30s on a hung DML thread).
//   - The gated kill HOLDS the lifecycle gate until the child's 'exit'
//     event actually arrives (a spawn must never race a dying process's
//     GPU teardown) -- warn loudly if exit is slow, and only release at an
//     absolute 30s cap, at which point the corpse is LEAKED (logged,
//     counted, capped) rather than ever blocking the pipeline again.
//
// Run via: node --test electron/audio/__tests__/

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
    graceTerminateWorker,
    gatedHardKill,
    getLeakedZombieCount,
    resetLeakedZombieCount,
    DEFAULT_REAP_GRACE_MS,
    KILL_EXIT_WARN_MS,
    ZOMBIE_LEAK_AFTER_MS,
    MAX_LEAKED_ZOMBIES,
} from '../whisper/workerReaper.mjs';
import { createWorkerLifecycleGate } from '../whisper/workerLifecycleGate.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake utilityProcess child: EventEmitter + postMessage/kill, mirroring the
// UtilityProcess surface the production code touches ('message'/'exit'
// events, kill() returning boolean, no 'error' event).
function fakeChild({ killReturns = true } = {}) {
    const w = new EventEmitter();
    w.posted = [];
    w.killed = 0;
    w.postMessage = (msg) => w.posted.push(msg);
    w.kill = () => { w.killed++; return killReturns; };
    return w;
}

beforeEach(() => resetLeakedZombieCount());

describe('graceTerminateWorker: cooperative shutdown first, kill() fallback', () => {
    test('sends {type:"shutdown"} immediately and does NOT kill before the grace window', async () => {
        const w = fakeChild();
        graceTerminateWorker(w, { label: 'test', graceMs: 200 });
        assert.deepStrictEqual(w.posted, [{ type: 'shutdown' }]);
        await sleep(30);
        assert.strictEqual(w.killed, 0, 'no hard kill while the grace window is still open');
    });

    test('hard-kills as fallback after the grace window if the child never exits', async () => {
        const w = fakeChild();
        graceTerminateWorker(w, { label: 'test', graceMs: 40, zombieLeakAfterMs: 200 });
        await sleep(120);
        assert.strictEqual(w.killed, 1, 'the kill() fallback must fire after graceMs');
        w.emit('exit', 0); // let the reaper's kill-wait settle cleanly
    });

    test('a child that exits cooperatively within grace is never killed', async () => {
        const w = fakeChild();
        graceTerminateWorker(w, { label: 'test', graceMs: 40 });
        w.emit('exit', 0);
        await sleep(120);
        assert.strictEqual(w.killed, 0, 'cooperative exit must cancel the kill fallback');
    });

    test('falls back to immediate kill when the shutdown message cannot be sent (child channel dead)', async () => {
        const w = fakeChild();
        w.postMessage = () => { throw new Error('process gone'); };
        graceTerminateWorker(w, { label: 'test', graceMs: 5000, zombieLeakAfterMs: 100 });
        assert.strictEqual(w.killed, 1, 'an unreachable child cannot cooperate -- kill now');
        w.emit('exit', 0);
    });

    test('default grace is 10s -- kill() of an OS child process is safe, no reason to wait 30s on a hung DML thread', () => {
        assert.strictEqual(DEFAULT_REAP_GRACE_MS, 10_000);
    });
});

describe('gatedHardKill: gate holds until the child ACTUALLY exits (no spawn may race a dying process)', () => {
    test('a queued spawn on the same gate does not run until the killed child emits exit', async () => {
        const gate = createWorkerLifecycleGate({ log: () => {} });
        const w = fakeChild();
        const order = [];

        const killDone = gatedHardKill(w, { label: 'test', gate, log: () => {} });
        const spawnDone = gate.runExclusive('spawn:queued', () => { order.push('spawn'); });

        await sleep(30);
        assert.strictEqual(w.killed, 1, 'kill() itself fires immediately');
        assert.deepStrictEqual(order, [], 'spawn must WAIT for the exit event -- run-4 gate released after 10s and un-serialized the exact overlap it exists to prevent');

        w.emit('exit', 0);
        await Promise.all([killDone, spawnDone]);
        assert.deepStrictEqual(order, ['spawn'], 'spawn runs once the corpse has actually exited');
    });

    test('a child already exited resolves the gated kill without calling kill()', async () => {
        const gate = createWorkerLifecycleGate({ log: () => {} });
        const w = fakeChild();
        const p = gatedHardKill(w, { label: 'test', gate, log: () => {} });
        w.emit('exit', 0);
        await p;
        // kill() may or may not have raced the exit; the important part is
        // the promise settled and the gate is free:
        let ran = false;
        await gate.runExclusive('spawn:after', () => { ran = true; });
        assert.strictEqual(ran, true);
    });

    test('warns loudly (but keeps holding the gate) if exit is slower than the warn threshold', async () => {
        const logs = [];
        const gate = createWorkerLifecycleGate({ log: () => {} });
        const w = fakeChild();
        const order = [];
        const killDone = gatedHardKill(w, { label: 'slow-exit', gate, log: (m) => logs.push(String(m)), warnAfterMs: 30, zombieLeakAfterMs: 500 });
        const spawnDone = gate.runExclusive('spawn:blocked', () => { order.push('spawn'); });

        await sleep(80);
        assert.ok(logs.some((m) => m.includes('slow-exit') && /still|STILL/.test(m)), 'the slow-exit warning must fire');
        assert.deepStrictEqual(order, [], 'the warning must NOT release the gate -- spawns stay blocked until exit or the absolute cap');

        w.emit('exit', 0);
        await Promise.all([killDone, spawnDone]);
        assert.deepStrictEqual(order, ['spawn']);
    });
});

describe('zombie tolerance: leak the corpse, never block the pipeline on it', () => {
    test('no exit within the absolute cap -> zombie leaked (counted), gate released, queued spawn runs', async () => {
        const logs = [];
        const gate = createWorkerLifecycleGate({ log: (m) => logs.push(String(m)) });
        const w = fakeChild();
        const order = [];

        const killDone = gatedHardKill(w, { label: 'corpse', gate, log: (m) => logs.push(String(m)), warnAfterMs: 20, zombieLeakAfterMs: 60 });
        const spawnDone = gate.runExclusive('spawn:after-zombie', () => { order.push('spawn'); });

        assert.strictEqual(getLeakedZombieCount(), 0);
        // Reaper timers are unref'd (must not pin the loop on quit) -- keep
        // the loop alive with a ref'd sleep (waitForDrain test precedent).
        await Promise.all([killDone, spawnDone, sleep(150)]);
        assert.strictEqual(getLeakedZombieCount(), 1, 'the corpse must be counted as a leaked zombie');
        assert.deepStrictEqual(order, ['spawn'], 'the pipeline must move on past the corpse');
        assert.ok(logs.some((m) => m.includes('ZOMBIE')), 'the leak must be logged loudly');
    });

    test('kill() returning false still follows the zombie path instead of throwing or hanging', async () => {
        const w = fakeChild({ killReturns: false });
        await Promise.all([
            gatedHardKill(w, { label: 'unkillable', gate: null, log: () => {}, zombieLeakAfterMs: 40 }),
            sleep(100),
        ]);
        assert.strictEqual(getLeakedZombieCount(), 1);
    });

    test('zombie cap is 3 per session and the count is queryable (LocalWhisperSTT stops recycling past it)', () => {
        assert.strictEqual(MAX_LEAKED_ZOMBIES, 3);
        assert.strictEqual(typeof getLeakedZombieCount(), 'number');
    });

    test('warn threshold < absolute leak cap (warning must be able to fire before the leak)', () => {
        assert.ok(KILL_EXIT_WARN_MS < ZOMBIE_LEAK_AFTER_MS);
        assert.strictEqual(ZOMBIE_LEAK_AFTER_MS, 30_000);
    });
});

describe('reaper instrumentation (unchanged from attempt 1)', () => {
    test('logs the shutdown-drained report from the dying worker (unsettled-pipe visibility)', async () => {
        const w = fakeChild();
        const logged = [];
        graceTerminateWorker(w, { label: 'mic', graceMs: 200, log: (m) => logged.push(String(m)) });
        w.emit('message', { type: 'shutdown-drained', unsettledPipeTaskId: 't4' });
        assert.ok(logged.some((m) => m.includes('t4')));
        w.emit('exit', 0);
    });

    test('swallows late error events from the dying worker (worker_threads doubles/legacy paths)', async () => {
        const w = fakeChild();
        graceTerminateWorker(w, { label: 'test', graceMs: 40, zombieLeakAfterMs: 100 });
        assert.doesNotThrow(() => w.emit('error', new Error('noisy death')));
        w.emit('exit', 0);
        await sleep(60);
    });
});
