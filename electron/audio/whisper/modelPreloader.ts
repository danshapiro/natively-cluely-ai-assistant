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
 */

import { Worker } from 'worker_threads';
import { buildWorkerInitMessage } from './inferenceConfig';
import { resolveWhisperWorkerPath } from './workerPathResolver';

// If both channels' LocalWhisperSTT instances cold-start before preload
// finishes (spawnWorker only ever calls takeWarmWorker() once, at startup),
// the warm worker becomes unclaimable for the rest of the session -- it
// would otherwise idle forever as a third loaded inference session,
// contending for CPU/GPU resources with the two real channels. Terminate it
// if nobody claims it within this window of going warm.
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
     * Warm up a worker for the given model ID.
     * Safe to call multiple times — no-ops if already warm or loading for the same model.
     * Cancels an in-progress load if a different model is requested.
     */
    preload(modelId: string): void {
        if (this.warmModelId === modelId && this.warmWorker) return;
        if (this.pendingModelId === modelId && this.loading) return;

        // Cancel any in-progress load for a different model
        if (this.loadingWorker) {
            this.loadingWorker.terminate();
            this.loadingWorker = null;
        }
        // Tear down warm worker for a different model
        if (this.warmWorker) {
            this.clearClaimTimer();
            this.warmWorker.terminate();
            this.warmWorker = null;
            this.warmModelId = null;
        }

        this.loading = true;
        this.pendingModelId = modelId;

        console.log(`[ModelPreloader] Warming worker for ${modelId}...`);

        const workerPath = resolveWhisperWorkerPath();
        const w = new Worker(workerPath);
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
                        console.log(`[ModelPreloader] Warm worker for ${modelId} unclaimed after ${WARM_WORKER_CLAIM_TIMEOUT_MS}ms -- terminating`);
                        w.terminate();
                        this.warmWorker = null;
                        this.warmModelId = null;
                    }
                    this.warmWorkerClaimTimer = null;
                }, WARM_WORKER_CLAIM_TIMEOUT_MS);
            } else if (msg.type === 'error') {
                console.warn(`[ModelPreloader] Worker init failed: ${msg.message}`);
                w.terminate();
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
        this.loadingWorker?.terminate();
        this.loadingWorker = null;
        this.warmWorker?.terminate();
        this.warmWorker = null;
        this.warmModelId = null;
        this.pendingModelId = null;
        this.loading = false;
    }
}

export const modelPreloader = new ModelPreloader();
