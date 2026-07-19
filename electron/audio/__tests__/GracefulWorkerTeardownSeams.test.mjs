// Static source checks for the graceful-worker-teardown seams -- ATTEMPT 2:
// PROCESS ISOLATION (run-4 evidence, fixture-smoke on Windows, build
// 5ad6c3f): graceful shutdown cannot succeed against a hard-hung DML thread
// (the worker's shutdown drain blocked forever on the unsettled pipe), and
// hard-terminating a worker_threads Worker raised an MSVC C++ exception
// (0xE06D7363) INTO the shared Electron main process -- instant death.
//
// Whisper workers are therefore hosted in Electron utilityProcess children
// (real OS processes): kill() is OS-level (TerminateProcess) and cannot
// raise into main; a native crash inside the worker takes only the worker
// down.
//
// The behavioral halves are covered by executable tests:
//   - WorkerLifecycleGate.test.mjs   (spawn/kill serialization)
//   - WorkerReaper.test.mjs          (shutdown-first, kill fallback,
//                                     gate-holds-until-exit, zombie leak cap)
//   - WhisperWorkerShutdown.test.mjs (worker-side cooperative drain)
//   - LocalWhisperWaitForDrain.test.mjs (recycle drives the real compiled
//     class through the reaper with fake child-process transports)
//
// These checks pin the WIRING that can't run headless: utilityProcess.fork
// requires a live Electron main process, ModelPreloader's real preload()
// spawns a real child, and main.ts's crashReporter must start before
// app-ready. Follows the established main.ts / FixtureRun.ts static-check
// precedent in LocalWhisperWaitForDrain.test.mjs.
//
// Run via: node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

describe('workerTransport.ts -- utilityProcess hosting (static source check)', () => {
    const src = read('../whisper/workerTransport.ts');

    test('spawns via utilityProcess.fork (real OS child process, not worker_threads)', () => {
        assert.match(src, /utilityProcess\.fork\(/);
        assert.doesNotMatch(src, /new Worker\(/);
    });

    test('pipes stdio (not inherit) and relays it so the worker\u2019s pipe/shutdown instrumentation reaches the dev log', () => {
        // 'inherit' looked equivalent but silently drops worker console
        // output under utilityProcess (see workerStdioRelay.mjs / run-5
        // evidence) -- stdout/stderr must be piped and relayed instead.
        // Full behavioral coverage: WorkerStdioRelay.test.mjs.
        assert.doesNotMatch(src, /stdio:\s*'inherit'/);
        assert.match(src, /stdio:\s*\[[^\]]*'pipe'[^\]]*'pipe'[^\]]*\]|stdio:\s*'pipe'/);
        assert.match(src, /createLineRelay/, 'the piped output must be relayed through console, not silently dropped');
    });

    test('tags the child with a serviceName for OS-level process triage', () => {
        assert.match(src, /serviceName/);
    });

    test('carries the packaged-build asar/unpacked verification warning for the Windows run', () => {
        assert.match(src, /asarUnpack|asar/i, 'the packaged-path risk must be documented loudly at the fork site');
    });
});

describe('whisperWorker.ts -- child-side transport (static source check)', () => {
    const src = read('../whisper/whisperWorker.ts');

    test('supports utilityProcess hosting via process.parentPort (MessagePortMain)', () => {
        assert.match(src, /process\s*(?:as\s+any\s*)?\)?\.parentPort/, 'must detect the Electron utilityProcess parent port');
        // MessagePortMain delivers MessageEvent objects -- the payload is
        // event.data, NOT the event itself (worker_threads delivers the
        // message directly). Getting this wrong silently drops every message.
        assert.match(src, /\.data/, 'MessagePortMain messages must be unwrapped via event.data');
    });

    test('retains the worker_threads fallback so compiled-module test harnesses can still drive it', () => {
        assert.match(src, /worker_threads/);
    });

    test('all parent messaging flows through one transport seam (no bare parentPort!.postMessage remains)', () => {
        assert.doesNotMatch(src, /parentPort!\.postMessage/);
        assert.match(src, /postToParent\(/);
    });

    test('normalizes the audio payload defensively (structured clone across process IPC, no transferables)', () => {
        assert.match(src, /instanceof Float32Array/);
    });
});

describe('ModelPreloader graceful teardown (static source check)', () => {
    const src = read('../whisper/modelPreloader.ts');

    test('spawns warm workers via the utilityProcess transport, gated', () => {
        assert.match(src, /spawnWhisperWorkerProcess\(/);
        assert.doesNotMatch(src, /new Worker\(/);
        assert.match(src, /workerLifecycleGate\.runExclusive\(/);
    });

    test('the unclaimed-warm-worker timeout path reaps cooperatively instead of hard-killing', () => {
        const idx = src.indexOf('unclaimed after');
        assert.ok(idx >= 0, 'the unclaimed-warm-worker log/path must still exist');
        const reapIdx = src.indexOf('graceTerminateWorker(', idx);
        assert.ok(reapIdx >= 0, 'the unclaimed path must hand the warm worker to graceTerminateWorker');
        const between = src.slice(idx, reapIdx);
        assert.ok(!between.includes('.kill()') && !between.includes('.terminate()'),
            'the unclaimed path must not kill directly -- that is the reaper fallback\u2019s job');
    });

    test('remaining hard teardowns (cancelled load, quit) go through gatedHardKill -- never a bare kill()/terminate()', () => {
        assert.match(src, /gatedHardKill\(/);
        assert.doesNotMatch(src, /\n\s*(?:this\.)?\w+[!?]?\.(?:terminate|kill)\(\);/,
            'no bare worker kill/terminate call sites may remain in ModelPreloader');
    });

    test('takeWarmWorker detaches the preloader\u2019s own listeners before handing the child off', () => {
        // Without this, the preloader\u2019s load-time message listener stays
        // attached after handoff -- and its error branch would KILL the now
        //-ACTIVE channel worker on any transcribe error (latent pre-existing
        // bug, worker_threads era).
        const idx = src.indexOf('takeWarmWorker(');
        const ret = src.indexOf('return w;', idx);
        const block = src.slice(idx, ret);
        assert.match(block, /removeAllListeners\('message'\)/);
        assert.match(block, /removeAllListeners\('exit'\)/);
    });
});

describe('LocalWhisperSTT graceful teardown (static source check)', () => {
    const src = read('../LocalWhisperSTT.ts');

    test('spawns via the utilityProcess transport, gated -- no worker_threads Worker remains', () => {
        assert.match(src, /spawnWhisperWorkerProcess\(/);
        assert.doesNotMatch(src, /new Worker\(/);
        assert.doesNotMatch(src, /from 'worker_threads'/);
        assert.match(src, /workerLifecycleGate\.runExclusive\(/);
    });

    test('recycleWorker() reaps the poisoned worker via graceTerminateWorker -- never a bare kill/terminate', () => {
        assert.match(src, /graceTerminateWorker\(/);
        assert.doesNotMatch(src, /dead\.(?:terminate|kill)\(\)/);
    });

    test('recycleWorker() spawns the replacement BEFORE handing the dead worker to the reaper', () => {
        const recycleIdx = src.indexOf('private recycleWorker(');
        assert.ok(recycleIdx >= 0);
        const spawnIdx = src.indexOf('this.spawnWorker()', recycleIdx);
        const reapIdx = src.indexOf('graceTerminateWorker(', recycleIdx);
        assert.ok(spawnIdx >= 0 && reapIdx >= 0 && spawnIdx < reapIdx,
            'ordering inside recycleWorker must be: spawn replacement -> reap dead worker');
    });

    test('recycleWorker() logs whether the dead worker had an unsettled pipe (crash-validation instrumentation)', () => {
        assert.match(src, /WORKER_RECYCLE_REAP/);
        assert.match(src, /unsettledPipeTaskId/);
    });

    test('recycleWorker() respects the leaked-zombie cap (never stacks a 4th corpse)', () => {
        const recycleIdx = src.indexOf('private recycleWorker(');
        const block = src.slice(recycleIdx, src.indexOf('replanInFlightFinals();', recycleIdx));
        assert.match(block, /zombie/i, 'the zombie-cap check must gate recycling');
    });

    test('beginWorkerTermination reaps the drained worker cooperatively (no timer-delayed hard kill)', () => {
        const idx = src.indexOf('private beginWorkerTermination(');
        assert.ok(idx >= 0);
        const end = src.indexOf('private recycleWorker(', idx);
        const block = src.slice(idx, end);
        assert.match(block, /graceTerminateWorker\(/);
        assert.ok(!/\bw\.(?:terminate|kill)\(\)/.test(block), 'no direct kill of the drained worker -- the reaper owns the fallback');
    });

    test('handles unexpected child exit (isolated native crash) by recovering the channel', () => {
        assert.match(src, /WORKER_EXIT_UNEXPECTED/);
    });
});

describe('main.ts crash-dump enablement for dev/fixture runs (static source check)', () => {
    const src = read('../../main.ts');

    test('crashReporter.start is wired, local-only, and gated away from packaged/production builds', () => {
        assert.match(src, /crashReporter\.start\(/, 'crashReporter.start must be called so native aborts produce a .dmp with the faulting module');
        assert.match(src, /uploadToServer:\s*false/, 'dumps must stay local -- never uploaded');
        const gateIdx = src.indexOf('app.isPackaged');
        const startIdx = src.indexOf('crashReporter.start(');
        assert.ok(gateIdx >= 0 && startIdx >= 0,
            'the crashReporter block must be gated on app.isPackaged (dev/fixture runs are unpackaged)');
        assert.match(src, /crashDumps/, 'the dump directory must be logged so smoke-run triage can find the .dmp');
    });
});
