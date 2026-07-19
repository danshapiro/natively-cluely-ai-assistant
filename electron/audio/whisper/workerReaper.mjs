// Graceful reaper for whisper worker_threads Workers that may have an
// onnxruntime-node native call (DirectML inference) in flight.
//
// THE BUG THIS FIXES (2026-07-19 fixture-smoke run 3, Windows): the app died
// with a native abort (exit 0xFFFF7003, crashpad "not connected", zero log
// lines after "Cold-starting worker") the moment LocalWhisperSTT.
// recycleWorker() called dead.terminate() on a worker whose timed-out
// pipe() call was STILL executing natively on the worker's libuv threadpool
// -- while the replacement worker's DML session init raced that teardown on
// the same GPU device. worker_threads' terminate() tears the thread down
// mid-native-call; ORT/DML cannot be safely interrupted there.
//
// THE FIX: never synchronously force-terminate a whisper worker. Send the
// cooperative {type:'shutdown'} message instead -- the worker settles its
// in-flight pipe() (bounded), disposes the ORT pipeline cleanly, and
// self-exits (see whisperWorker.ts handleShutdown / whisperShutdown.mjs).
// Only if the worker has not exited within `graceMs` does the hard
// terminate() fallback fire -- routed through the shared
// workerLifecycleGate so a forced teardown can never overlap a fresh
// worker spawn's DML session init.
//
// Pure .mjs module (whisperRecycleQueue.mjs precedent): imported directly by
// LocalWhisperSTT.ts and modelPreloader.ts, and by tests, no build step.

export const DEFAULT_REAP_GRACE_MS = 30_000;

// Bound on how long the gated hard-terminate may hold the lifecycle gate.
// worker.terminate()'s promise resolves when the thread actually exits --
// which, for a thread stuck in a native DML call, may be never. Holding the
// gate for that long would block every other channel's spawn; release after
// this cap (the terminate continues unsupervised, no worse than pre-fix).
export const HARD_TERMINATE_GATE_CAP_MS = 10_000;

/**
 * Reap a worker gracefully: cooperative shutdown first, bounded-grace hard
 * terminate as fallback. The caller must detach its own message/error
 * listeners BEFORE handing the worker over -- the reaper attaches its own
 * private listeners (exit tracking, shutdown-drained instrumentation, error
 * swallowing) and nothing else may react to this worker again.
 *
 * @param {object} worker  worker_threads.Worker (or a test double exposing
 *   postMessage/terminate/once/on).
 * @param {object} [options]
 * @param {string} [options.label]     Log-correlation label (channel, reason).
 * @param {number} [options.graceMs]   How long the worker gets to exit
 *   cooperatively before the hard-terminate fallback fires.
 * @param {{runExclusive: Function}|null} [options.gate]  The shared
 *   workerLifecycleGate; the FALLBACK terminate runs through it (the
 *   cooperative shutdown message deliberately does not).
 * @param {Function} [options.log]
 */
export function graceTerminateWorker(worker, {
    label = 'worker',
    graceMs = DEFAULT_REAP_GRACE_MS,
    gate = null,
    log = (...args) => console.log(...args),
} = {}) {
    let exited = false;
    let graceTimer = null;

    // Private reaper listeners -- the only ones left on this worker.
    worker.once?.('exit', (code) => {
        exited = true;
        if (graceTimer) clearTimeout(graceTimer);
        log(`[WorkerReaper] ${label}: exited cooperatively (code=${code ?? 'n/a'}) -- no hard terminate needed`);
    });
    worker.on?.('message', (msg) => {
        if (msg && msg.type === 'shutdown-drained') {
            // Validation instrumentation for the native-abort investigation:
            // did this worker still have an unsettled native pipe() when it
            // drained for shutdown? (A hard terminate at that moment is the
            // suspected crash trigger.)
            log(`[WorkerReaper] ${label}: shutdown-drained (unsettledPipeTaskId=${msg.unsettledPipeTaskId ?? 'none'})`);
        }
    });
    // A dying worker can emit 'error' -- without a listener, EventEmitter
    // throws and takes the process down (the exact teardown-window crash
    // class this module exists to remove).
    worker.on?.('error', (err) => {
        log(`[WorkerReaper] ${label}: error from dying worker (ignored): ${err?.message ?? err}`);
    });

    const hardTerminate = () => {
        if (exited) return;
        log(`[WorkerReaper] ${label}: no cooperative exit within ${graceMs}ms -- hard-terminating (gated)`);
        const doTerminate = () => Promise.resolve(worker.terminate()).catch(() => {});
        if (gate) {
            gate.runExclusive(`hard-terminate:${label}`, doTerminate, { capMs: HARD_TERMINATE_GATE_CAP_MS })
                .catch(() => { /* gate rejections already logged by the gate */ });
        } else {
            doTerminate();
        }
    };

    try {
        worker.postMessage({ type: 'shutdown' });
    } catch (err) {
        // Message channel already dead -- the worker cannot cooperate, so a
        // grace wait is pointless. Terminate now (still gated).
        log(`[WorkerReaper] ${label}: shutdown message failed (${err?.message ?? err}) -- worker unreachable, terminating immediately`);
        hardTerminate();
        return;
    }

    graceTimer = setTimeout(hardTerminate, graceMs);
    // unref so a pending grace timer can't pin the event loop on app quit.
    graceTimer.unref?.();
}
