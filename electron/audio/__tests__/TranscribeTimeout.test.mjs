// Regression test for the "cold-start misclassified as poisoned pipeline"
// bug (2026-07-19 fixture-smoke on Windows, 73% CPU across 32 cores): the
// flat 20s TRANSCRIBE_TIMEOUT_MS in whisperWorker.ts's handleTranscribe
// applied the SAME timeout to a worker's very first transcribe as to every
// later one. The first transcribe after a worker spawns includes
// session/model warm-up (ONNX Runtime graph optimization, DirectML->CPU
// provider fallback, etc.) ON TOP of actual inference -- legitimately
// slower under CPU contention than a steady-state call against an already-
// warmed-up pipeline. A slow cold-start inference is NOT evidence of a
// poisoned pipe() -- treating it as one triggered LocalWhisperSTT's
// recycleWorker() on a perfectly healthy (just slow-starting) worker.
//
// THE FIX: resolveTranscribeTimeoutMs() (extracted, pure -- mirrors the
// whisperProgressAggregator.ts / timeoutRace.ts precedent of pulling
// testable logic out of the worker) gives the FIRST transcribe processed
// by a freshly spawned worker a longer allowance (60s) than every
// subsequent one (unchanged at 20s).
//
// Runs against the esbuild/tsc-compiled module in dist-electron/.
// Run via: npm run build:electron && node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveCompiled(relPath) {
    const compiledPath = path.resolve(__dirname, relPath);
    if (!fs.existsSync(compiledPath)) {
        throw new Error(
            `Compiled file not found: ${compiledPath}\n` +
            `Run 'npm run build:electron' before this test suite.`
        );
    }
    return compiledPath;
}

const {
    resolveTranscribeTimeoutMs,
    COLD_START_TRANSCRIBE_TIMEOUT_MS,
    STEADY_STATE_TRANSCRIBE_TIMEOUT_MS,
} = await import(
    pathToFileURL(resolveCompiled('../../../dist-electron/electron/audio/whisper/transcribeTimeout.js')).href
);

describe('resolveTranscribeTimeoutMs (cold-start vs steady-state)', () => {
    test('the first transcribe since worker start gets the longer cold-start allowance', () => {
        assert.equal(resolveTranscribeTimeoutMs(true), COLD_START_TRANSCRIBE_TIMEOUT_MS);
    });

    test('every subsequent transcribe gets the shorter steady-state timeout', () => {
        assert.equal(resolveTranscribeTimeoutMs(false), STEADY_STATE_TRANSCRIBE_TIMEOUT_MS);
    });

    test('cold-start allowance is strictly longer than steady-state (never a regression the wrong direction)', () => {
        assert.ok(COLD_START_TRANSCRIBE_TIMEOUT_MS > STEADY_STATE_TRANSCRIBE_TIMEOUT_MS);
    });

    test('steady-state timeout is unchanged at 20s (existing behavior preserved for warmed-up workers)', () => {
        assert.equal(STEADY_STATE_TRANSCRIBE_TIMEOUT_MS, 20_000);
    });

    test('cold-start timeout is 60s', () => {
        assert.equal(COLD_START_TRANSCRIBE_TIMEOUT_MS, 60_000);
    });
});
