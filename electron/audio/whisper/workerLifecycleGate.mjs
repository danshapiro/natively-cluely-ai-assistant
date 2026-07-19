// Module-level async gate serializing whisper worker_threads lifecycle
// transitions -- new Worker() spawns and fallback hard terminate() calls --
// across every participant (LocalWhisperSTT, both channels, and
// ModelPreloader).
//
// THE BUG THIS FIXES (2026-07-19 fixture-smoke run 3, Windows, native abort
// 0xFFFF7003 / crashpad "not connected"): three worker teardowns/starts
// landed inside a ~22s window -- the preloader's unclaimed-warm-worker
// terminate, recycleWorker()'s terminate of a worker whose timed-out pipe()
// was STILL executing natively on its libuv threadpool (onnxruntime-node
// DirectML EP), and the replacement worker's cold-start DML session init --
// all against the same shared GPU device. worker_threads' terminate() tears
// the thread down mid-native-DML-call; overlapping that with a fresh DML
// session init is the crash trigger. This gate guarantees a forced teardown
// never overlaps a spawn (and vice versa), FIFO-ordered.
//
// Cooperative shutdown messages deliberately do NOT go through the gate --
// they're just postMessage calls; only the operations that create or destroy
// native threads/sessions are serialized.
//
// DEADLOCK SAFETY: a worker stuck in a native DML call may never exit, so
// worker.terminate()'s promise may never settle. Every gate hold is bounded
// by capMs -- when the cap fires the gate releases (the stuck operation
// continues unsupervised, which is no worse than pre-fix behavior) and the
// FIFO advances. The cap timer is unref'd so it can't pin the event loop on
// app quit.
//
// SYNC FAST PATH: when the gate is free, fn runs SYNCHRONOUSLY inside
// runExclusive (before it returns). LocalWhisperSTT.spawnWorker() relies on
// this to keep its synchronous contract (this.worker assigned before
// spawnWorker returns) in the overwhelmingly common no-teardown-in-flight
// case; only when a hard terminate is actually mid-flight does a spawn get
// deferred.
//
// Pure .mjs module (whisperRecycleQueue.mjs / systemAudioHealthClassifier.mjs
// precedent): imported directly by TS classes and by tests, no build step.

export const DEFAULT_GATE_HOLD_CAP_MS = 30_000;

export function createWorkerLifecycleGate({
    holdCapMs = DEFAULT_GATE_HOLD_CAP_MS,
    log = (...args) => console.warn(...args),
} = {}) {
    let held = false;
    /** @type {Array<{label: string, fn: Function, capMs: number, resolve: Function, reject: Function}>} */
    const queue = [];

    function runNext() {
        if (held || queue.length === 0) return;
        const entry = queue.shift();
        execute(entry);
    }

    function execute({ label, fn, capMs, resolve, reject }) {
        held = true;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            clearTimeout(capTimer);
            held = false;
            runNext();
        };
        const capTimer = setTimeout(() => {
            log(`[WorkerLifecycleGate] '${label}' still holding the gate after ${capMs}ms -- releasing (operation continues unsupervised)`);
            release();
        }, capMs);
        capTimer.unref?.();

        let result;
        try {
            result = fn();
        } catch (err) {
            release();
            reject(err);
            return;
        }
        if (result && typeof result.then === 'function') {
            result.then(
                (value) => { release(); resolve(value); },
                (err) => { release(); reject(err); },
            );
        } else {
            release();
            resolve(result);
        }
    }

    /**
     * Run `fn` exclusively w.r.t. every other gated operation, FIFO-ordered.
     * If the gate is free, fn runs synchronously before this returns (see
     * SYNC FAST PATH above). Always returns a promise settling with fn's
     * outcome -- even if the capMs bound released the gate earlier.
     */
    function runExclusive(label, fn, { capMs = holdCapMs } = {}) {
        return new Promise((resolve, reject) => {
            const entry = { label, fn, capMs, resolve, reject };
            if (held) {
                queue.push(entry);
            } else {
                execute(entry);
            }
        });
    }

    return {
        runExclusive,
        isHeld: () => held,
    };
}

// The shared singleton every worker-lifecycle participant must use. Both
// LocalWhisperSTT instances and the ModelPreloader are bundled into the one
// main-process bundle (esbuild dedupes this module within it), so this is a
// true process-wide gate at runtime.
export const workerLifecycleGate = createWorkerLifecycleGate();
