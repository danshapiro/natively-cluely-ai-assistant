// Pure decision logic for what happens to already-dispatched final-transcribe
// tasks when their worker is recycled (terminated) after a poisoned-pipeline
// timeout. See electron/audio/__tests__/WhisperRecycleQueue.test.mjs for the
// full bug narrative this fixes.
//
// LocalWhisperSTT.ts owns ALL side effects (moving audio into pendingAudio,
// reconciling outstandingFinalCount, emitting 'drained') -- this module only
// decides, given the tasks that were in flight on the dead worker, which
// should be retried against the replacement worker and which must be
// dropped. Mirrors the systemAudioHealthClassifier.mjs precedent: a pure
// classifier/planner, unit-tested in isolation, imported directly (no build
// step) by both the TS class and its tests.

// A final that has already been retried once and times out again is
// dropped -- prevents one poisoned audio segment from looping through
// every recycle for the rest of the session/channel (bounded blast radius).
export const MAX_RETRIES_PER_FINAL_TASK = 1;

/**
 * @param {Array<{taskId: string, retries: number, [key: string]: any}>} tasks
 *   In-flight final-transcribe tasks, in original dispatch order.
 * @param {{willRespawnWorker: boolean}} options
 *   Whether recycleWorker() will actually spawn a replacement worker
 *   (isActive at the time of recycle). If false, no replacement will ever
 *   come along to process a requeued task, so every task must be dropped --
 *   otherwise it sits in pendingAudio forever and outstandingFinalCount
 *   never reaches zero (the accounting-leak half of this bug: stop()'s
 *   drain hangs until the 90s waitForDrain cap).
 * @returns {{toRetry: Array<object>, toDrop: Array<object & {reason: string}>}}
 *   toRetry entries have `retries` incremented by one. Both arrays preserve
 *   the input order. All other fields on each task (e.g. `audio`) pass
 *   through unchanged.
 */
export function planFinalTaskRecycle(tasks, { willRespawnWorker }) {
    const toRetry = [];
    const toDrop = [];
    for (const task of tasks) {
        if (!willRespawnWorker) {
            toDrop.push({ ...task, reason: 'session-inactive' });
            continue;
        }
        if (task.retries < MAX_RETRIES_PER_FINAL_TASK) {
            toRetry.push({ ...task, retries: task.retries + 1 });
        } else {
            toDrop.push({ ...task, reason: 'retry-cap-exceeded' });
        }
    }
    return { toRetry, toDrop };
}
