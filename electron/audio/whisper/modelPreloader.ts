/**
 * ModelPreloader — keeps one warm Whisper worker alive in the background
 * so the first recording session starts instantly instead of waiting 2–5s
 * for the model to load off disk into ONNX Runtime.
 *
 * Usage pattern:
 *   1. Call preload(modelId) when the app launches or when local-whisper is selected.
 *   2. When LocalWhisperSTT.start() fires, call takeWarmWorker(modelId).
 *      If a warm worker exists it is handed off (no startup delay).
 *      If not, LocalWhisperSTT falls back to spawning its own worker normally.
 *
 * Only one warm worker is kept alive at a time. The second audio channel
 * (interviewer vs user) will spawn a fresh worker, which is acceptable because
 * the ONNX model weights file is already in the OS disk-cache after the first
 * worker loaded it, making the cold-start much faster than the first load.
 *
 * TEARDOWN SAFETY (2026-07-19 native-abort fix, exit 0xFFFF7003): this class
 * participates in the shared workerLifecycleGate + graceful-reaper protocol.
 * The unclaimed-warm-worker timeout fired ~22s before the observed crash, in
 * the same window as a recycle terminate and a cold-start spawn — three
 * worker teardowns/starts against one GPU device. All spawns and every hard
 * terminate here are serialized through workerLifecycleGate, and the
 * unclaimed warm worker is reaped cooperatively (shutdown message first,
 * bounded-grace terminate fallback — see workerReaper.mjs) instead of being
 * force-killed.
 */

import { Worker } from 'worker_threads';
import { buildWorkerInitMessage } from './inferenceConfig';
import { resolveWhisperWorkerPath } from './workerPathResolver';
import { workerLifecycleGate } from './workerLifecycleGate.mjs';
import { graceTerminateWorker } from './workerReaper.mjs';

// If both channels' LocalWhisperSTT instances cold-start before preload
// finishes (spawnWorker only ever calls takeWarmWorker() once, at startup),
// the warm worker becomes unclaimable for the rest of the session -- it
// would otherwise idle forever as a third loaded inference session,
// contending for CPU/GPU resources with the two real channels. Reap it
// (cooperatively -- see graceTerminateWorker) if nobody claims it within
// this window of going warm.
const WARM_WORKER_CLAIM_TIMEOUT_MS = 30_000;

class ModelPreloader {
    private warmWorker: Worker | null = null;
    private warmModelId: string | null = null;
    private loadingWorker: Worker | null = null;
    private pendingModelId: string | null = null;
    private loading = false;
    private warmWorkerClaimTimer: NodeJS.Timeout | null = null;

    private clearClaimTimer(): void {
        if (this.warmWorkerClaimTimer) {
            clearTimeout(this.warmWorkerClaimTimer);
            this.warmWorkerClaimTimer = null;
        }
    }

    /**
     * Hard-terminate a worker, serialized through the shared lifecycle gate
     * so the forced teardown can never overlap another participant's worker
     * spawn (the 2026-07-19 native-abort collision). Used for workers that
     * cannot cooperate: a mid-model-load cancel (its FIFO is busy inside
     * init) and app-quit teardown. Idle WARM workers get the cooperative
     * reaper instead (see the unclaimed path below).
     */
    private gatedTerminate(w: Worker, label: string): void {
        workerLifecycleGate
            .runExclusive(`hard-terminate:preloader-${label}`, () => Promise.resolve(w.terminate()).catch(() => {}))
            .catch(() => { /* gate logs cap-releases itself */ });
    }

    /**
     * Warm up a worker for the given model ID.
     * Safe to call multiple times — no-ops if already warm or loading for the same model.
     * Cancels an in-progress load if a different model is requested.
     */
    preload(modelId: string): void {
        if (this.warmModelId === modelId && this.warmWorker) return;
        if (this.pendingModelId === modelId && this.loading) return;

        // Cancel any in-progress load for a different model
        if (this.loadingWorker) {
            this.gatedTerminate(this.loadingWorker, 'cancelled-load');
            this.loadingWorker = null;
        }
        // Tear down warm worker for a different model. It is idle (never
        // transcribed), so the cooperative reaper exits it almost instantly.
        if (this.warmWorker) {
            const stale = this.warmWorker;
            const staleId = this.warmModelId;
            this.clearClaimTimer();
            this.warmWorker = null;
            this.warmModelId = null;
            stale.removeAllListeners('message');
            stale.removeAllListeners('error');
            graceTerminateWorker(stale, {
                label: `preloader-stale-warm(${staleId})`,
                gate: workerLifecycleGate,
            });
        }

        this.loading = true;
        this.pendingModelId = modelId;

        console.log(`[ModelPreloader] Warming worker for ${modelId}...`);

        const workerPath = resolveWhisperWorkerPath();
        // Spawn through the shared gate (sync fast path when no teardown is
        // in flight; deferred behind any in-progress hard terminate).
        let spawnedSync: Worker | null = null;
        const spawnPromise = workerLifecycleGate.runExclusive(
            `spawn:preloader(${modelId})`,
            () => {
                const w = new Worker(workerPath);
                spawnedSync = w;
                return w;
            },
        );
        if (spawnedSync) {
            this.beginLoad(spawnedSync, modelId);
            return;
        }
        spawnPromise.then((w) => {
            // The preload may have been superseded/cancelled while deferred.
            if (this.pendingModelId !== modelId || !this.loading || this.loadingWorker) {
                Promise.resolve((w as Worker).terminate()).catch(() => {});
                return;
            }
            this.beginLoad(w as Worker, modelId);
        }).catch((err) => {
            console.warn('[ModelPreloader] Deferred warm-worker spawn failed:', err?.message ?? err);
            if (this.pendingModelId === modelId) {
                this.pendingModelId = null;
                this.loading = false;
            }
        });
    }

    private beginLoad(w: Worker, modelId: string): void {
        this.loadingWorker = w;

        w.on('message', (msg: any) => {
            if (msg.type === 'ready') {
                console.log(`[ModelPreloader] Worker warm for ${modelId}`);
                this.warmWorker = w;
                this.loadingWorker = null;
                this.warmModelId = modelId;
                this.pendingModelId = null;
                this.loading = false;
                this.clearClaimTimer();
                this.warmWorkerClaimTimer = setTimeout(() => {
                    if (this.warmWorker === w) {
                        console.log(`[ModelPreloader] Warm worker for ${modelId} unclaimed after ${WARM_WORKER_CLAIM_TIMEOUT_MS}ms -- reaping (cooperative shutdown)`);
                        this.warmWorker = null;
                        this.warmModelId = null;
                        // Idle worker, loaded DML session: NEVER force-kill
                        // (2026-07-19 native abort) -- cooperative shutdown
                        // disposes the ORT session cleanly and self-exits;
                        // hard terminate only as the reaper's bounded-grace
                        // fallback, serialized via the lifecycle gate.
                        w.removeAllListeners('message');
                        w.removeAllListeners('error');
                        graceTerminateWorker(w, {
                            label: `preloader-unclaimed-warm(${modelId})`,
                            gate: workerLifecycleGate,
                        });
                    }
                    this.warmWorkerClaimTimer = null;
                }, WARM_WORKER_CLAIM_TIMEOUT_MS);
            } else if (msg.type === 'error') {
                console.warn(`[ModelPreloader] Worker init failed: ${msg.message}`);
                this.gatedTerminate(w, 'init-failed');
                this.loadingWorker = null;
                this.pendingModelId = null;
                this.loading = false;
            }
        });

        w.on('error', (err) => {
            console.warn('[ModelPreloader] Worker error:', err.message);
            this.loadingWorker = null;
            this.pendingModelId = null;
            this.loading = false;
        });

        w.postMessage(buildWorkerInitMessage(modelId));
    }

    /**
     * Hand off the warm worker to a caller and clear the cache.
     * Returns null if no warm worker is available for that model ID.
     */
    takeWarmWorker(modelId: string): Worker | null {
        if (this.warmModelId === modelId && this.warmWorker) {
            const w = this.warmWorker;
            this.warmWorker = null;
            this.warmModelId = null;
            this.clearClaimTimer();
            console.log(`[ModelPreloader] Handing off warm worker for ${modelId}`);
            return w;
        }
        return null;
    }

    isWarm(modelId: string): boolean {
        return this.warmModelId === modelId && this.warmWorker !== null;
    }

    terminate(): void {
        this.clearClaimTimer();
        if (this.loadingWorker) this.gatedTerminate(this.loadingWorker, 'quit-loading');
        this.loadingWorker = null;
        if (this.warmWorker) this.gatedTerminate(this.warmWorker, 'quit-warm');
        this.warmWorker = null;
        this.warmModelId = null;
        this.pendingModelId = null;
        this.loading = false;
    }
}

export const modelPreloader = new ModelPreloader();
