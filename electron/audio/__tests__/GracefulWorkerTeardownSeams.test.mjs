// Static source checks for the graceful-worker-teardown seams introduced by
// the 2026-07-19 native-abort fix (0xFFFF7003: worker_threads terminate()
// mid-DirectML-inference, racing a fresh worker spawn on the same GPU).
//
// The behavioral halves are covered by executable tests:
//   - WorkerLifecycleGate.test.mjs   (spawn/terminate serialization)
//   - WorkerReaper.test.mjs          (shutdown-first, grace fallback)
//   - WhisperWorkerShutdown.test.mjs (worker-side cooperative drain)
//   - LocalWhisperWaitForDrain.test.mjs (recycle drives the real compiled
//     class through the reaper with fake workers)
//
// These checks pin the WIRING that can't run headless: ModelPreloader's real
// preload() constructs a real Worker (would load an actual model), and
// main.ts's crashReporter must start before app-ready in a real Electron
// process. Follows the established main.ts / FixtureRun.ts static-check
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

describe('ModelPreloader graceful teardown (static source check)', () => {
    const src = read('../whisper/modelPreloader.ts');

    test('the unclaimed-warm-worker timeout path reaps cooperatively instead of hard-terminating', () => {
        const idx = src.indexOf('unclaimed after');
        assert.ok(idx >= 0, 'the unclaimed-warm-worker log/path must still exist');
        const reapIdx = src.indexOf('graceTerminateWorker(', idx);
        assert.ok(reapIdx >= 0, 'the unclaimed path must hand the warm worker to graceTerminateWorker');
        // No direct force-kill left in that block (search up to the reap call).
        assert.ok(
            !src.slice(idx, reapIdx).includes('.terminate()'),
            'the unclaimed path must not call .terminate() directly -- that is the reaper fallback\u2019s job',
        );
    });

    test('warm-worker spawns go through the shared workerLifecycleGate', () => {
        assert.match(src, /workerLifecycleGate\.runExclusive\(/);
        assert.match(src, /new Worker\(/);
    });

    test('remaining hard terminate() calls are routed through the gate (model-switch cancel, app-quit teardown)', () => {
        // Every direct `X.terminate()` on a Worker must be gone from
        // ModelPreloader -- replaced by the gate helper or the reaper.
        assert.doesNotMatch(src, /\n\s*(?:this\.)?\w+[!?]?\.terminate\(\);/,
            'no bare worker .terminate() call sites may remain in ModelPreloader');
    });
});

describe('LocalWhisperSTT graceful teardown (static source check)', () => {
    const src = read('../LocalWhisperSTT.ts');

    test('recycleWorker() reaps the poisoned worker via graceTerminateWorker -- never a bare dead.terminate()', () => {
        assert.match(src, /graceTerminateWorker\(/);
        assert.doesNotMatch(src, /dead\.terminate\(\)/);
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

    test('cold-start worker spawns go through the shared workerLifecycleGate', () => {
        assert.match(src, /workerLifecycleGate\.runExclusive\(/);
    });

    test('beginWorkerTermination\u2019s delayed terminate is gate-wrapped (no hard teardown may overlap a spawn)', () => {
        const idx = src.indexOf('private beginWorkerTermination(');
        assert.ok(idx >= 0);
        const end = src.indexOf('private recycleWorker(', idx);
        const block = src.slice(idx, end);
        assert.ok(!/\bw\.terminate\(\)/.test(block) || /runExclusive/.test(block),
            'beginWorkerTermination must route w.terminate() through the gate');
        assert.match(block, /runExclusive/);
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
