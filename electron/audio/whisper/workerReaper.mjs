// Graceful reaper for whisper workers -- PROCESS-ISOLATION edition
// (attempt 2, after run-4 evidence).
//
// HISTORY:
//   Run 3 (worker_threads, immediate terminate): recycleWorker() force-
//   terminated a worker whose onnxruntime-node DirectML inference was still
//   executing natively -> native abort 0xFFFF7003 took the whole app down.
//   Run 4 (worker_threads, attempt 1 = cooperative shutdown + 30s grace +
//   gated terminate): the hard-hung DML pipe NEVER settles, so the worker's
//   shutdown drain blocked forever and never self-exited; the grace expired
//   and the gated hard-terminate raised an MSVC C++ exception (0xE06D7363)
//   INTO the shared process -- instant death. worker_threads terminate() of
//   a thread hard-hung in native DML is simply not survivable.
//
// ATTEMPT 2: whisper workers are Electron utilityProcess children -- real
// OS processes (see workerTransport.ts). worker.kill() is OS-level
// (TerminateProcess on Windows): it cannot raise a C++ exception into the
// main process, and a native crash inside the worker takes only the worker
// down. The reaper contract therefore becomes:
//   - Cooperative {type:'shutdown'} first (clean ORT/DML disposal when the
//     worker is healthy enough to cooperate).
//   - kill() fallback after a SHORT grace (10s -- kill is safe now).
//   - The gated kill HOLDS the workerLifecycleGate until the child's 'exit'
//     event ACTUALLY arrives: a fresh worker spawn must never race a dying
//     process's GPU teardown. (Run 4's 10s gate escape hatch released the
//     gate mid-kill and un-serialized the exact overlap it exists to
//     prevent -- never again: warn loudly at KILL_EXIT_WARN_MS, release
//     only at the absolute ZOMBIE_LEAK_AFTER_MS cap.)
//   - A corpse that never exits is LEAKED (logged, counted, capped at
//     MAX_LEAKED_ZOMBIES) rather than ever blocking the pipeline --
//     LocalWhisperSTT stops recycling past the cap so corpses can't stack.
//
// Pure .mjs module (whisperRecycleQueue.mjs precedent): imported directly by
// LocalWhisperSTT.ts and modelPreloader.ts, and by tests, no build step.

export const DEFAULT_REAP_GRACE_MS = 10_000;

// Warn (loudly, but KEEP holding the gate) if a killed child hasn't emitted
// 'exit' after this long. OS-level kill normally completes in milliseconds;
// crossing this threshold means something is deeply wrong with the child.
export const KILL_EXIT_WARN_MS = 10_000;

// Absolute cap on how long a gated kill may hold the lifecycle gate waiting
// for 'exit'. Past this, the corpse is leaked (counted below) and the gate
// releases so the pipeline is never blocked on it.
export const ZOMBIE_LEAK_AFTER_MS = 30_000;

// Leaked-corpse budget per app session. LocalWhisperSTT consults the count
// and stops recycling once it's reached -- a 4th corpse is never created.
export const MAX_LEAKED_ZOMBIES = 3;

let leakedZombieCount = 0;
export function getLeakedZombieCount() { return leakedZombieCount; }
/** Test seam -- production never resets (corpses are real OS processes). */
export function resetLeakedZombieCount() { leakedZombieCount = 0; }

/**
 * Hard-kill a child process and (if a gate is provided) hold the lifecycle
 * gate until it ACTUALLY exits -- warn at warnAfterMs, leak the corpse and
 * release at zombieLeakAfterMs. Safe against kill() returning false or
 * throwing (already-dead children).
 *
 * @param {object} worker  utilityProcess child (or test double with
 *   kill/once/on).
 * @param {object} [options]
 * @param {string} [options.label]
 * @param {{runExclusive: Function}|null} [options.gate]
 * @param {Function} [options.log]
 * @param {number} [options.warnAfterMs]
 * @param {number} [options.zombieLeakAfterMs]
 * @returns {Promise<string>} outcome: 'exited' | 'zombie-leaked'
 */
export function gatedHardKill(worker, {
    label = 'worker',
    gate = null,
    log = (...args) => console.log(...args),
    warnAfterMs = KILL_EXIT_WARN_MS,
    zombieLeakAfterMs = ZOMBIE_LEAK_AFTER_MS,
} = {}) {
    const doKill = () => new Promise((resolve) => {
        let settled = false;
        let warnTimer = null;
        let zombieTimer = null;
        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            if (warnTimer) clearTimeout(warnTimer);
            if (zombieTimer) clearTimeout(zombieTimer);
            resolve(outcome);
        };

        worker.once?.('exit', (code) => {
            log(`[WorkerReaper] ${label}: child exited (code=${code ?? 'n/a'}) -- kill complete, gate releasing`);
            finish('exited');
        });

        let killedOk = false;
        try {
            killedOk = worker.kill() !== false;
        } catch (err) {
            log(`[WorkerReaper] ${label}: kill() threw (${err?.message ?? err}) -- child likely already dead, waiting for exit`);
        }
        if (!killedOk) {
            log(`[WorkerReaper] ${label}: kill() returned false -- still waiting for exit (may already be dying)`);
        }

        warnTimer = setTimeout(() => {
            log(`[WorkerReaper] ${label}: STILL no exit ${warnAfterMs}ms after kill() -- continuing to hold the lifecycle gate (spawns blocked) until exit or the ${zombieLeakAfterMs}ms absolute cap`);
        }, warnAfterMs);
        warnTimer.unref?.();

        zombieTimer = setTimeout(() => {
            leakedZombieCount++;
            log(`[WorkerReaper] ${label}: ZOMBIE -- no exit ${zombieLeakAfterMs}ms after kill(); leaking the corpse (pid=${worker.pid ?? 'n/a'}, leaked total=${leakedZombieCount}/${MAX_LEAKED_ZOMBIES}) and releasing the gate -- the pipeline is never blocked on a corpse`);
            finish('zombie-leaked');
        }, zombieLeakAfterMs);
        zombieTimer.unref?.();
    });

    if (gate) {
        // Gate capMs is a pure backstop ABOVE the zombie cap -- doKill
        // always resolves itself at zombieLeakAfterMs, so the gate's
        // "releasing unsupervised" path never applies to kills.
        return gate.runExclusive(`hard-kill:${label}`, doKill, { capMs: zombieLeakAfterMs + 5_000 });
    }
    return doKill();
}

/**
 * Reap a worker gracefully: cooperative shutdown first, gated hard kill()
 * as fallback after graceMs. The caller must detach its own
 * message/error/exit listeners BEFORE handing the worker over -- the reaper
 * attaches its own private listeners (exit tracking, shutdown-drained
 * instrumentation, error swallowing) and nothing else may react to this
 * worker again.
 *
 * @param {object} worker  utilityProcess child (or a test double exposing
 *   postMessage/kill/once/on).
 * @param {object} [options]
 * @param {string} [options.label]     Log-correlation label (channel, reason).
 * @param {number} [options.graceMs]   Cooperative-exit window before kill().
 * @param {{runExclusive: Function}|null} [options.gate]  The shared
 *   workerLifecycleGate; the FALLBACK kill runs through it (the cooperative
 *   shutdown message deliberately does not).
 * @param {Function} [options.log]
 * @param {number} [options.warnAfterMs]       Forwarded to gatedHardKill.
 * @param {number} [options.zombieLeakAfterMs] Forwarded to gatedHardKill.
 */
export function graceTerminateWorker(worker, {
    label = 'worker',
    graceMs = DEFAULT_REAP_GRACE_MS,
    gate = null,
    log = (...args) => console.log(...args),
    warnAfterMs = KILL_EXIT_WARN_MS,
    zombieLeakAfterMs = ZOMBIE_LEAK_AFTER_MS,
} = {}) {
    let exited = false;
    let killInitiated = false;
    let graceTimer = null;

    // Private reaper listeners -- the only ones left on this worker.
    worker.once?.('exit', (code) => {
        exited = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (!killInitiated) {
            log(`[WorkerReaper] ${label}: exited cooperatively (code=${code ?? 'n/a'}) -- no hard kill needed`);
        }
    });
    worker.on?.('message', (msg) => {
        if (msg && msg.type === 'shutdown-drained') {
            // Validation instrumentation for the native-abort investigation:
            // did this worker still have an unsettled native pipe() when it
            // drained for shutdown?
            log(`[WorkerReaper] ${label}: shutdown-drained (unsettledPipeTaskId=${msg.unsettledPipeTaskId ?? 'none'})`);
        }
    });
    // utilityProcess emits no 'error' event, but worker_threads doubles and
    // legacy paths might -- without a listener, EventEmitter throws and
    // takes the process down (the exact teardown-window crash class this
    // module exists to remove).
    worker.on?.('error', (err) => {
        log(`[WorkerReaper] ${label}: error from dying worker (ignored): ${err?.message ?? err}`);
    });

    const fallbackKill = () => {
        if (exited) return;
        killInitiated = true;
        log(`[WorkerReaper] ${label}: no cooperative exit within ${graceMs}ms -- hard-killing (OS-level, gated)`);
        gatedHardKill(worker, { label, gate, log, warnAfterMs, zombieLeakAfterMs }).catch(() => {});
    };

    try {
        worker.postMessage({ type: 'shutdown' });
    } catch (err) {
        // Message channel already dead -- the worker cannot cooperate, so a
        // grace wait is pointless. Kill now (still gated).
        log(`[WorkerReaper] ${label}: shutdown message failed (${err?.message ?? err}) -- worker unreachable, killing immediately`);
        fallbackKill();
        return;
    }

    graceTimer = setTimeout(fallbackKill, graceMs);
    // unref so a pending grace timer can't pin the event loop on app quit.
    graceTimer.unref?.();
}
