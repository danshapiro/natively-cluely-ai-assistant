// Regression test for the "recycle loses in-flight finals" bug (2026-07-19
// fixture-smoke on Windows): when LocalWhisperSTT.recycleWorker() terminates
// a poisoned worker after a transcribe-timeout, every final-transcribe task
// already dispatched to that worker (postMessage sent, awaiting 'result')
// died with it -- dispatchFinal()/sendTranscribe() retained no client-side
// copy of the audio, so those segments were unrecoverable. Root cause and
// full evidence: mic channel dispatched finals t1-t4; t1 timed out ->
// recycle -> t2-t4 never resolved; 0 user finals; smoke FAIL.
//
// THE FIX (this module): LocalWhisperSTT.ts now retains a taskId -> audio
// map (inFlightFinals) for every dispatched final. When a worker is
// recycled, planFinalTaskRecycle() decides -- PURELY, no side effects --
// which of those tasks get one retry against the replacement worker and
// which must be dropped:
//   - Never-retried task + a replacement worker WILL be spawned -> retry
//     (bounded to one retry per task so a single poisoned audio segment
//     can't loop through every recycle for the rest of the session).
//   - Already-retried-once task -> drop (it isn't the timeout's fault
//     twice in a row without also being unrecoverable audio).
//   - No replacement worker will ever be spawned (session already
//     stopped, isActive=false) -> drop EVERY task, retried or not --
//     nothing will ever flush a pendingAudio entry with no worker to send
//     it to, which is exactly the accounting-leak half of the same bug
//     (outstandingFinalCount stuck non-zero -> stop()'s drain hangs until
//     the 90s cap).
//
// This module holds ONLY the decision logic (pure, no Worker, no
// EventEmitter, no audio buffers beyond opaque pass-through values) --
// LocalWhisperSTT.ts remains the sole owner of applying the decision
// (moving audio into pendingAudio, reconciling outstandingFinalCount,
// emitting 'drained'). Mirrors the systemAudioHealthClassifier.mjs
// precedent: a pure classifier/planner tested in isolation, imported
// directly by both the TS class and this test with no build step needed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planFinalTaskRecycle, MAX_RETRIES_PER_FINAL_TASK } from '../whisperRecycleQueue.mjs';

describe('planFinalTaskRecycle', () => {
    test('a never-retried task is retried when a replacement worker will be spawned', () => {
        const { toRetry, toDrop } = planFinalTaskRecycle(
            [{ taskId: 't1', retries: 0 }],
            { willRespawnWorker: true },
        );
        assert.deepEqual(toDrop, []);
        assert.equal(toRetry.length, 1);
        assert.equal(toRetry[0].taskId, 't1');
        assert.equal(toRetry[0].retries, 1, 'retry count must increment');
    });

    test('a task already retried once (at the cap) is dropped, not retried again', () => {
        const { toRetry, toDrop } = planFinalTaskRecycle(
            [{ taskId: 't1', retries: MAX_RETRIES_PER_FINAL_TASK }],
            { willRespawnWorker: true },
        );
        assert.deepEqual(toRetry, []);
        assert.equal(toDrop.length, 1);
        assert.equal(toDrop[0].taskId, 't1');
        assert.equal(toDrop[0].reason, 'retry-cap-exceeded');
    });

    test('every task is dropped when no replacement worker will ever be spawned (session inactive)', () => {
        const { toRetry, toDrop } = planFinalTaskRecycle(
            [
                { taskId: 't1', retries: 0 },
                { taskId: 't2', retries: 0 },
            ],
            { willRespawnWorker: false },
        );
        assert.deepEqual(toRetry, [], 'nothing should be requeued -- no worker will ever process it');
        assert.equal(toDrop.length, 2);
        assert.ok(toDrop.every(t => t.reason === 'session-inactive'));
    });

    test('original dispatch order is preserved in both toRetry and toDrop', () => {
        const { toRetry, toDrop } = planFinalTaskRecycle(
            [
                { taskId: 't1', retries: 0 },
                { taskId: 't2', retries: MAX_RETRIES_PER_FINAL_TASK },
                { taskId: 't3', retries: 0 },
                { taskId: 't4', retries: MAX_RETRIES_PER_FINAL_TASK },
            ],
            { willRespawnWorker: true },
        );
        assert.deepEqual(toRetry.map(t => t.taskId), ['t1', 't3']);
        assert.deepEqual(toDrop.map(t => t.taskId), ['t2', 't4']);
    });

    test('the timed-out task itself is included and eligible for one retry (it deserves a shot -- it never produced text)', () => {
        // Simulates: t1 is the task whose timeout error just triggered the
        // recycle. It has never been retried, so it's treated the same as
        // any other in-flight final on the dying worker.
        const { toRetry } = planFinalTaskRecycle(
            [{ taskId: 't1', retries: 0 }],
            { willRespawnWorker: true },
        );
        assert.equal(toRetry.length, 1);
        assert.equal(toRetry[0].taskId, 't1');
    });

    test('empty input yields empty output with no errors', () => {
        const { toRetry, toDrop } = planFinalTaskRecycle([], { willRespawnWorker: true });
        assert.deepEqual(toRetry, []);
        assert.deepEqual(toDrop, []);
    });

    test('non-decision fields (e.g. audio payload) pass through untouched for retried tasks', () => {
        const audio = new Float32Array([1, 2, 3]);
        const { toRetry } = planFinalTaskRecycle(
            [{ taskId: 't1', retries: 0, audio }],
            { willRespawnWorker: true },
        );
        assert.strictEqual(toRetry[0].audio, audio, 'the audio reference must be passed through, not copied/lost');
    });
});
