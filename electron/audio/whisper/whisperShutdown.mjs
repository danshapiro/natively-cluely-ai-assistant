// Pure decision logic for the whisper worker's cooperative shutdown -- the
// worker-side half of the graceful-reaper fix for the 2026-07-19 native
// abort (worker_threads terminate() mid-DirectML-inference, exit
// 0xFFFF7003). See workerReaper.mjs for the host-side half and the full bug
// narrative.
//
// whisperWorker.ts owns ALL side effects (parentPort messaging, awaiting the
// unsettled pipe, disposing the pipeline, process.exit) -- this module only
// decides. Extracted so the logic is testable without a live worker thread
// or a @huggingface/transformers import (serialQueue.ts / timeoutRace.ts /
// whisperRecycleQueue.mjs precedent).

// How long the shutdown drain waits for a still-unsettled native pipe()
// call to finish before disposing/exiting anyway. MUST stay shorter than
// the host reaper's DEFAULT_REAP_GRACE_MS (10s, workerReaper.mjs) --
// otherwise the cooperative exit could never win the race against the
// hard-kill fallback. Short by design after run-4: a hard-hung DML pipe
// NEVER settles (observed: 25s wait blocked forever), and under process
// isolation the host's kill() is OS-level and safe, so there is no value
// in a long worker-side wait -- it only delays the inevitable kill.
export const SHUTDOWN_PIPE_SETTLE_WAIT_MS = 8_000;

export function createShutdownController() {
    let shuttingDown = false;
    return {
        /** Idempotent: once shutting down, always shutting down. */
        markShutdown() { shuttingDown = true; },
        isShuttingDown() { return shuttingDown; },

        /**
         * The terminal response for a transcribe message that arrives at or
         * after shutdown. Shaped exactly like every other worker error so
         * LocalWhisperSTT's existing 'error' handling reconciles
         * outstandingFinalCount/inFlightFinals for it. Deliberately does NOT
         * contain "timed out after" -- that phrase triggers the host's
         * recycleWorker(), which must not fire for a worker already being
         * reaped.
         */
        rejectTranscribe(taskId) {
            return {
                type: 'error',
                taskId,
                message: 'Transcription failed: worker shutting down -- transcribe rejected',
            };
        },

        /**
         * How long the shutdown drain should wait for an unsettled native
         * pipe() call: bounded when one is in flight, zero when idle (exit
         * immediately).
         */
        resolvePipeSettleWaitMs(hasUnsettledPipe) {
            return hasUnsettledPipe ? SHUTDOWN_PIPE_SETTLE_WAIT_MS : 0;
        },
    };
}
