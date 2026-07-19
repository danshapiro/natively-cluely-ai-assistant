// Tests for the whisper worker's cooperative shutdown -- the worker-side
// half of the graceful-reaper fix for the 2026-07-19 native abort
// (0xFFFF7003: worker_threads terminate() mid-DirectML-inference).
//
// The decision logic is extracted into whisperShutdown.mjs (pure, testable
// without parentPort or a live @huggingface/transformers import -- the
// whisperProgressAggregator.ts / serialQueue.ts precedent) and wired into
// whisperWorker.ts. The wiring itself can't run headless (it needs a real
// worker thread + model), so it's covered by static source checks, the
// established pattern for main.ts / FixtureRun.ts seams (see
// LocalWhisperWaitForDrain.test.mjs).
//
// Run via: node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    createShutdownController,
    SHUTDOWN_PIPE_SETTLE_WAIT_MS,
} from '../whisper/whisperShutdown.mjs';
import { DEFAULT_REAP_GRACE_MS } from '../whisper/workerReaper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('whisperShutdown controller (pure decision logic)', () => {
    test('starts not-shutting-down; markShutdown() flips it permanently', () => {
        const c = createShutdownController();
        assert.strictEqual(c.isShuttingDown(), false);
        c.markShutdown();
        assert.strictEqual(c.isShuttingDown(), true);
        c.markShutdown(); // idempotent
        assert.strictEqual(c.isShuttingDown(), true);
    });

    test('rejectTranscribe() produces a TERMINAL error response so host accounting reconciles', () => {
        const c = createShutdownController();
        const resp = c.rejectTranscribe('t42');
        // Must be the same structured shape LocalWhisperSTT's 'error' handler
        // already reconciles outstandingFinalCount with.
        assert.strictEqual(resp.type, 'error');
        assert.strictEqual(resp.taskId, 't42');
        assert.match(resp.message, /shut/i, 'message must identify shutdown as the cause');
        // Must NOT look like a pipe()-timeout -- a "timed out after" message
        // would trigger the host's recycleWorker() path on a worker that is
        // ALREADY being reaped.
        assert.doesNotMatch(resp.message, /timed out after/);
    });

    test('resolvePipeSettleWaitMs: bounded wait for an unsettled native pipe, zero when idle', () => {
        const c = createShutdownController();
        assert.strictEqual(c.resolvePipeSettleWaitMs(false), 0, 'idle worker exits immediately');
        assert.strictEqual(c.resolvePipeSettleWaitMs(true), SHUTDOWN_PIPE_SETTLE_WAIT_MS);
        assert.ok(SHUTDOWN_PIPE_SETTLE_WAIT_MS > 0);
    });

    test('worker-side settle wait is SHORTER than the host reaper grace (cooperative exit must win the race)', () => {
        // If the worker waited longer for its unsettled pipe than the host
        // waits before hard-killing, the cooperative path could never
        // complete in the worst case and the fallback kill would fire every
        // time. Run 4 proved a hard-hung DML pipe NEVER settles, so the
        // wait is now short (and kill() of an OS child is safe anyway).
        assert.ok(
            SHUTDOWN_PIPE_SETTLE_WAIT_MS < DEFAULT_REAP_GRACE_MS,
            `SHUTDOWN_PIPE_SETTLE_WAIT_MS (${SHUTDOWN_PIPE_SETTLE_WAIT_MS}) must be < DEFAULT_REAP_GRACE_MS (${DEFAULT_REAP_GRACE_MS})`,
        );
    });
});

describe('whisperWorker.ts shutdown + pipe-instrumentation wiring (static source check)', () => {
    const workerSourcePath = path.resolve(__dirname, '../whisper/whisperWorker.ts');
    const workerSource = fs.readFileSync(workerSourcePath, 'utf8');

    test('handles the shutdown message: flag set IMMEDIATELY on receipt, drain handler enqueued in the FIFO', () => {
        // The flag must flip in the message listener itself (not inside the
        // enqueued handler) so transcribes already queued BEHIND older work
        // see it and error out instead of starting new inference.
        const idx = workerSource.indexOf("msg.type === 'shutdown'");
        assert.ok(idx >= 0, "the message listener must handle 'shutdown'");
        const markIdx = workerSource.indexOf('markShutdown()', idx);
        const enqueueIdx = workerSource.indexOf('enqueue(', idx);
        assert.ok(markIdx >= 0 && enqueueIdx >= 0 && markIdx < enqueueIdx,
            'markShutdown() must run synchronously in the listener, before the drain handler is enqueued');
    });

    test('handleTranscribe rejects new work after shutdown with the terminal error response', () => {
        assert.match(workerSource, /isShuttingDown\(\)/);
        assert.match(workerSource, /rejectTranscribe\(msg\.taskId\)/);
    });

    test('shutdown drain waits for an unsettled pipe, disposes the pipeline, then self-exits(0)', () => {
        assert.match(workerSource, /resolvePipeSettleWaitMs\(/);
        assert.match(workerSource, /dispose/, 'pipeline must be disposed before exit (clean ORT/DML session teardown)');
        assert.match(workerSource, /process\.exit\(0\)/, 'cooperative exit must end the thread itself');
    });

    test('reports shutdown-drained (with any unsettled pipe taskId) to the host reaper before exiting', () => {
        assert.match(workerSource, /type:\s*'shutdown-drained'/);
        assert.match(workerSource, /unsettledPipeTaskId/);
    });

    test('pipe() instrumentation: START / END / SETTLED-AFTER-TIMEOUT trace lines with taskId + elapsed', () => {
        assert.match(workerSource, /\[WhisperWorker\]\[pipe\] START/);
        assert.match(workerSource, /\[WhisperWorker\]\[pipe\] END/);
        assert.match(workerSource, /SETTLED-AFTER-TIMEOUT/);
        assert.match(workerSource, /elapsedMs/);
    });
});
