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
 * PROCESS ISOLATION (attempt 2, 2026-07-19 run-4 evidence): warm workers are
 * Electron utilityProcess children (see workerTransport.ts) — a native DML
 * crash or hard-hang inside one can no longer take the app down, and the
 * hard-kill fallback is an OS-level kill() instead of the worker_threads
 * terminate() that raised an MSVC C++ exception (0xE06D7363) into main.
 * All spawns and every hard kill here are serialized through
 * workerLifecycleGate (holding until the child actually exits — see
 * gatedHardKill), and the unclaimed warm worker is reaped cooperatively
 * (shutdown message first, bounded-grace kill fallback — workerReaper.mjs).
 */

import { buildWorkerInitMessage } from './inferenceConfig';
import { resolveWhisperWorkerPath } from './workerPathResolver';
import { workerLifecycleGate } from './workerLifecycleGate.mjs';
import { graceTerminateWorker, gatedHardKill } from './workerReaper.mjs';
import { spawnWhisperWorkerProcess } from './workerTransport';
import type { WhisperWorkerHandle } from './workerTransport';

// If both channels' LocalWhisperSTT instances cold-start before preload
// finishes (spawnWorker only ever calls takeWarmWorker() once, at startup),
// the warm worker becomes unclaimable for the rest of the session -- it
// would otherwise idle forever as a third loaded inference session,
// contending for CPU/GPU resources with the two real channels. Reap it
// (cooperatively -- see graceTerminateWorker) if nobody claims it within
// this window of going warm.
const WARM_WORKER_CLAIM_TIMEOUT_MS = 30_000;

class ModelPreloader {
    private warmWorker: WhisperWorkerHandle | null = null;
    private warmModelId: string | null = null;
    private loadingWorker: WhisperWorkerHandle | null = null;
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
     * Hard-kill a child, serialized through the shared lifecycle gate --
     * which HOLDS until the child actually exits (see gatedHardKill /
     * workerReaper.mjs: run 4 proved that releasing the gate mid-kill
     * un-serializes the exact teardown/spawn overlap it exists to prevent).
     * Used for children that cannot cooperate: a mid-model-load cancel (its
     * FIFO is busy inside init) and app-quit teardown. Idle WARM workers
     * get the cooperative reaper instead (see the unclaimed path below).
     */
    private gatedKill(w: WhisperWorkerHandle, label: string): void {
        gatedHardKill(w, {
            label: `preloader-${label}`,
            gate: workerLifecycleGate,
        }).catch(() => { /* reaper logs its own outcomes */ });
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
            const cancelled = this.loadingWorker;
            this.loadingWorker = null;
            cancelled.removeAllListeners('message');
            cancelled.removeAllListeners('exit');
            this.gatedKill(cancelled, 'cancelled-load');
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
            stale.removeAllListeners('exit');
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
        // in flight; deferred behind any in-progress hard kill).
        let spawnedSync: WhisperWorkerHandle | null = null;
        const spawnPromise = workerLifecycleGate.runExclusive(
            `spawn:preloader(${modelId})`,
            () => {
                const w = spawnWhisperWorkerProcess(workerPath, 'preloader');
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
                // Child was just forked, no ORT session yet (init is only
                // posted in beginLoad) -- a plain OS kill is safe.
                try { (w as WhisperWorkerHandle).kill(); } catch { /* already dead */ }
                return;
            }
            this.beginLoad(w as WhisperWorkerHandle, modelId);
        }).catch((err) => {
            console.warn('[ModelPreloader] Deferred warm-worker spawn failed:', err?.message ?? err);
            if (this.pendingModelId === modelId) {
                this.pendingModelId = null;
                this.loading = false;
            }
        });
    }

    private beginLoad(w: WhisperWorkerHandle, modelId: string): void {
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
                        // Idle child with a loaded DML session: cooperative
                        // shutdown disposes the ORT session cleanly and
                        // self-exits; OS-level kill only as the reaper's
                        // bounded-grace fallback, serialized (exit-awaited)
                        // via the lifecycle gate.
                        w.removeAllListeners('message');
                        w.removeAllListeners('error');
                        w.removeAllListeners('exit');
                        graceTerminateWorker(w, {
                            label: `preloader-unclaimed-warm(${modelId})`,
                            gate: workerLifecycleGate,
                        });
                    }
                    this.warmWorkerClaimTimer = null;
                }, WARM_WORKER_CLAIM_TIMEOUT_MS);
            } else if (msg.type === 'error') {
                console.warn(`[ModelPreloader] Worker init failed: ${msg.message}`);
                this.loadingWorker = null;
                this.pendingModelId = null;
                this.loading = false;
                w.removeAllListeners('message');
                w.removeAllListeners('exit');
                this.gatedKill(w, 'init-failed');
            }
        });

        // utilityProcess children have no 'error' event -- a crash or
        // unexpected death surfaces as 'exit'. Reset whatever state this
        // child owned so a later preload() can start fresh.
        w.on('exit', (code: number) => {
            if (this.loadingWorker === w) {
                console.warn(`[ModelPreloader] Warm worker exited during load (code=${code})`);
                this.loadingWorker = null;
                this.pendingModelId = null;
                this.loading = false;
            } else if (this.warmWorker === w) {
                console.warn(`[ModelPreloader] Warm worker exited unexpectedly (code=${code}) -- clearing warm slot`);
                this.clearClaimTimer();
                this.warmWorker = null;
                this.warmModelId = null;
            }
        });

        w.postMessage(buildWorkerInitMessage(modelId));
    }

    /**
     * Hand off the warm worker to a caller and clear the cache.
     * Returns null if no warm worker is available for that model ID.
     *
     * Detaches the preloader's own listeners first: leaving the load-time
     * message listener attached after handoff meant its 'error' branch
     * would KILL the now-ACTIVE channel worker on any transcribe error
     * (latent pre-existing bug from the worker_threads era).
     */
    takeWarmWorker(modelId: string): WhisperWorkerHandle | null {
        if (this.warmModelId === modelId && this.warmWorker) {
            const w = this.warmWorker;
            this.warmWorker = null;
            this.warmModelId = null;
            this.clearClaimTimer();
            w.removeAllListeners('message');
            w.removeAllListeners('exit');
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
        if (this.loadingWorker) {
            this.loadingWorker.removeAllListeners('message');
            this.loadingWorker.removeAllListeners('exit');
            this.gatedKill(this.loadingWorker, 'quit-loading');
        }
        this.loadingWorker = null;
        if (this.warmWorker) {
            this.warmWorker.removeAllListeners('message');
            this.warmWorker.removeAllListeners('exit');
            this.gatedKill(this.warmWorker, 'quit-warm');
        }
        this.warmWorker = null;
        this.warmModelId = null;
        this.pendingModelId = null;
        this.loading = false;
    }
}

export const modelPreloader = new ModelPreloader();
