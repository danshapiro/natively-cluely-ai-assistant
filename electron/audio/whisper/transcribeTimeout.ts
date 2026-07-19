/**
 * Resolves the timeout (ms) for a single transcribe() call.
 *
 * Extracted (pure, unit-tested in isolation -- mirrors the
 * whisperProgressAggregator.ts / timeoutRace.ts precedent) from
 * whisperWorker.ts's handleTranscribe.
 *
 * THE PROBLEM THIS FIXES (2026-07-19 fixture-smoke, Windows, 73% CPU across
 * 32 cores): a flat TRANSCRIBE_TIMEOUT_MS applied identically to a worker's
 * very FIRST transcribe and to every steady-state one after it. The first
 * transcribe processed by a freshly spawned worker includes session/model
 * warm-up on top of actual inference -- ONNX Runtime graph optimization,
 * execution-provider fallback (e.g. DirectML -> CPU when DML init fails),
 * lazy kernel compilation -- and legitimately runs slower than every later
 * call against the SAME now-warmed-up pipe, especially under CPU
 * contention. A slow cold-start inference is NOT evidence of a poisoned
 * pipeline (see LocalWhisperSTT.recycleWorker()'s pipe()-timeout recovery);
 * using the steady-state timeout for it caused false-positive recycles,
 * which is where the sibling "recycle loses in-flight finals" bug
 * (whisperRecycleQueue.mjs) actually did its damage.
 */

// Unchanged from the original flat timeout -- still correct for a worker
// whose pipe has already run at least one successful transcribe.
export const STEADY_STATE_TRANSCRIBE_TIMEOUT_MS = 20_000;

// 3x the steady-state allowance. Generous enough to absorb cold-start
// warm-up plus CPU contention without masking a genuinely hung pipe()
// forever (a worker that hangs on ITS first call still times out and
// recycles -- just later).
export const COLD_START_TRANSCRIBE_TIMEOUT_MS = 60_000;

export function resolveTranscribeTimeoutMs(isFirstTranscribeSinceWorkerStart: boolean): number {
    return isFirstTranscribeSinceWorkerStart
        ? COLD_START_TRANSCRIBE_TIMEOUT_MS
        : STEADY_STATE_TRANSCRIBE_TIMEOUT_MS;
}
