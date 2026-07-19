/**
 * Whisper worker transport — hosts the ASR worker in an Electron
 * utilityProcess (real OS child process), NOT a worker_threads Worker.
 *
 * WHY PROCESS ISOLATION (attempt 2, 2026-07-19 run-4 evidence): a whisper
 * worker whose onnxruntime-node DirectML inference hard-hangs can neither
 * cooperate with a shutdown message (its pipe() never settles — observed
 * blocking past the 25s drain wait) nor be terminated safely —
 * worker_threads terminate() of a thread stuck in native DML raised an
 * MSVC C++ exception (exit 0xE06D7363) INTO the shared Electron main
 * process. A utilityProcess child fixes both failure modes structurally:
 *   - kill() is OS-level (TerminateProcess on Windows) — it cannot raise a
 *     C++ exception into the parent.
 *   - A native crash inside the worker (DML device-removal, ORT abort)
 *     takes down only the child; the host sees an 'exit' event and
 *     recovers the channel (see LocalWhisperSTT.handleUnexpectedWorkerExit).
 *
 * SURFACE PARITY with the old Worker wiring:
 *   - parent -> child: child.postMessage(msg) — structured clone. NO
 *     transferables (MessagePortMain transfer lists accept only
 *     MessagePortMain), so Float32Array audio payloads are COPIED. Chunks
 *     are seconds of 16kHz mono (~64KB/s of Float32) — copy cost is
 *     negligible next to inference time. The child defensively normalizes
 *     the payload back to Float32Array (see whisperWorker.ts).
 *   - child -> parent: 'message' event delivers the deserialized data
 *     directly (same shape as Worker).
 *   - 'exit' event on death (cooperative, killed, or crashed). There is NO
 *     'error' event on UtilityProcess.
 *
 * ── PACKAGED-BUILD PATH: VERIFY ON THE NEXT WINDOWS RUN ────────────────────
 * workerPathResolver resolves dist-electron/electron/audio/whisper/
 * whisperWorker.js. package.json's build.asarUnpack already lists
 * "**\/whisperWorker.js", so in a packaged app the file exists on real disk
 * under app.asar.unpacked/ and Electron's asar path rewriting should hand
 * utilityProcess.fork a loadable path — the same guarantee the old
 * worker_threads Worker relied on. This CANNOT be verified from WSL (no
 * packaged Windows build here): the first packaged Windows run must confirm
 * the fork succeeds (look for "[WhisperWorkerTransport] ... spawned pid=" in
 * the log; a silent worker or immediate exit means the path/asar story
 * broke).
 */

import type { UtilityProcess } from 'electron';
import { createLineRelay } from './workerStdioRelay.mjs';

/**
 * The exact surface LocalWhisperSTT / ModelPreloader / workerReaper touch.
 * UtilityProcess satisfies it structurally; test doubles are EventEmitters
 * with postMessage/kill.
 */
export interface WhisperWorkerHandle {
    postMessage(message: unknown): void;
    /** OS-level kill (TerminateProcess). Returns false if already dead. */
    kill(): boolean;
    pid?: number;
    on(event: string, listener: (...args: any[]) => void): unknown;
    once(event: string, listener: (...args: any[]) => void): unknown;
    removeAllListeners(event?: string): unknown;
}

/**
 * Fork the whisper worker as a utilityProcess child. Main process only,
 * after app-ready (both existing call sites — meeting start and the
 * post-ready preloader — satisfy this).
 *
 * `require('electron')` is lazy so the compiled module stays importable in
 * plain-node test harnesses (which inject fake spawns and never call this).
 */
export function spawnWhisperWorkerProcess(workerPath: string, label: string): WhisperWorkerHandle {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { utilityProcess } = require('electron') as typeof import('electron');
    const child: UtilityProcess = utilityProcess.fork(workerPath, [], {
        // OS-level tag for process-explorer / crash-dump triage.
        serviceName: `iago-whisper-${label}`,
        // Piped (NOT 'inherit') so stdout/stderr are real Node streams we can
        // relay through console with a worker-label prefix. 'inherit' looked
        // equivalent to the old worker_threads behavior but is not: it
        // channels the child's output through OS-level file-descriptor
        // inheritance, bypassing the console plumbing the dev log reads from
        // -- the worker's [WhisperWorker][pipe] / [diag] / model-loading
        // lines silently stopped appearing (see workerStdioRelay.mjs).
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Relay the worker's stdout/stderr line-by-line into the parent's
    // console, prefixed with its label, so dev-log/fixture-smoke triage sees
    // the same instrumentation the worker_threads era surfaced for free.
    const stdoutRelay = createLineRelay(`whisper:${label}`, (line) => console.log(line));
    const stderrRelay = createLineRelay(`whisper:${label}`, (line) => console.error(line));
    child.stdout?.on('data', (chunk: Buffer) => stdoutRelay.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrRelay.push(chunk));
    // Flush any buffered partial-line remainder on exit, then the relay
    // permanently closes itself -- no relay after the worker has exited.
    child.once('exit', () => {
        stdoutRelay.flush();
        stderrRelay.flush();
    });

    child.once('spawn', () => {
        console.log(`[WhisperWorkerTransport] ${label}: spawned pid=${child.pid ?? 'n/a'} (${workerPath})`);
    });
    return child as unknown as WhisperWorkerHandle;
}
