// Regression test for the whisper-worker hang bug (2026-07-17).
//
// electron/audio/whisper/whisperWorker.ts's handleTranscribe had NO timeout
// around `await pipe(msg.audio, opts)`. @huggingface/transformers' ASR
// pipeline can hang forever -- never resolving, never rejecting, no error
// ever surfaced. Every transcribe message is serialized through a strict
// FIFO (messageQueue/enqueue in whisperWorker.ts, now serialQueue.ts), so a
// single hung pipe() call permanently wedged every subsequent transcription
// for that channel: meeting transcripts were silently lost with zero errors.
//
// THE FIX: `raceWithTimeout` (timeoutRace.ts) wraps the pipe() call so the
// awaited promise always settles within TRANSCRIBE_TIMEOUT_MS. handleTranscribe
// still catches that timeout the same way it catches any other pipe() error,
// posting a structured {type:'error', taskId, message} -- which is exactly
// what LocalWhisperSTT already handles (outstandingFinalCount/pendingAudio
// bookkeeping, LocalWhisperSTT.ts ~637-664). Because handleTranscribe's own
// promise always resolves (its try/catch never rethrows), the serial queue's
// `.then(task, task)` chain advances to the next queued transcribe instead of
// stalling forever.
//
// This test exercises the REAL extracted production modules whisperWorker.ts
// uses for this fix (raceWithTimeout + createSerialQueue) -- not reimplemented
// copies -- following the whisperProgressAggregator.ts precedent of testing
// pure logic pulled out of the worker rather than spinning up a live Worker
// thread + a real @huggingface/transformers import.
//
// Runs against the esbuild/tsc-compiled modules in dist-electron/.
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

const { raceWithTimeout } = await import(
    pathToFileURL(resolveCompiled('../../../dist-electron/electron/audio/whisper/timeoutRace.js')).href
);
const { createSerialQueue } = await import(
    pathToFileURL(resolveCompiled('../../../dist-electron/electron/audio/whisper/serialQueue.js')).href
);

// Never resolves or rejects on its own -- simulates a hung pipe() call.
function hangingPipe() {
    return new Promise(() => { /* never settles */ });
}

describe('raceWithTimeout (whisper-worker hang fix)', () => {
    test('a pipe() call that hangs forever rejects with a timeout error', async () => {
        await assert.rejects(
            () => raceWithTimeout(hangingPipe(), 30, 'pipe() timed out after 30ms'),
            /timed out after 30ms/,
        );
    });

    test('normal fast path is unchanged -- resolves with the real result before the timeout', async () => {
        const fastResult = { text: 'hello world' };
        const result = await raceWithTimeout(
            Promise.resolve(fastResult),
            30_000, // large timeout -- must not be the reason this resolves
            'should never fire',
        );
        assert.strictEqual(result, fastResult);
    });

    test('does not leave a dangling timer once the fast path resolves', async () => {
        // If clearTimeout weren't called, this timer would still fire ~20ms
        // later. Prove it doesn't by racing a short real pipe against a
        // longer timeout, then waiting past the timeout window and
        // confirming nothing throws / no unhandled rejection occurs.
        const result = await raceWithTimeout(
            new Promise((resolve) => setTimeout(() => resolve({ text: 'ok' }), 5)),
            20,
            'should never fire',
        );
        assert.strictEqual(result.text, 'ok');
        // Wait past where the (cleared) timeout would have fired if the
        // implementation leaked it.
        await new Promise((resolve) => setTimeout(resolve, 30));
    });
});

describe('serial FIFO queue unwedged by a hung transcribe (integration of the real fix)', () => {
    test('a hung transcribe times out to an error message; the NEXT queued transcribe still completes', async () => {
        const { enqueue } = createSerialQueue();
        const posted = [];

        // Mirrors handleTranscribe's own structure: race pipe() against a
        // timeout, catch, and post a structured message -- using the SAME
        // raceWithTimeout the real worker uses.
        function simulateHandleTranscribe(taskId, pipePromise, timeoutMs) {
            return async () => {
                try {
                    const result = await raceWithTimeout(
                        pipePromise,
                        timeoutMs,
                        `pipe() timed out after ${timeoutMs}ms`,
                    );
                    posted.push({ type: 'result', taskId, text: result.text ?? '' });
                } catch (e) {
                    posted.push({ type: 'error', taskId, message: `Transcription failed: ${e.message}` });
                }
            };
        }

        // Task 1: hangs forever -- the original bug's trigger.
        enqueue(simulateHandleTranscribe('t1', hangingPipe(), 30));
        // Task 2: queued immediately behind it, resolves fast. Before the
        // fix this would never run because the FIFO never advanced past t1.
        enqueue(simulateHandleTranscribe('t2', Promise.resolve({ text: 'segment two' }), 30));

        // Give the queue time to process both (t1's timeout + t2's fast path).
        await new Promise((resolve) => setTimeout(resolve, 200));

        assert.strictEqual(posted.length, 2, 'both queued transcribes must settle');
        assert.strictEqual(posted[0].type, 'error');
        assert.strictEqual(posted[0].taskId, 't1');
        assert.match(posted[0].message, /timed out after 30ms/);

        assert.strictEqual(posted[1].type, 'result');
        assert.strictEqual(posted[1].taskId, 't2');
        assert.strictEqual(posted[1].text, 'segment two');
    });

    test('fast path through the queue is unaffected when nothing hangs', async () => {
        const { enqueue } = createSerialQueue();
        const posted = [];

        function simulateHandleTranscribe(taskId, pipePromise, timeoutMs) {
            return async () => {
                try {
                    const result = await raceWithTimeout(
                        pipePromise,
                        timeoutMs,
                        `pipe() timed out after ${timeoutMs}ms`,
                    );
                    posted.push({ type: 'result', taskId, text: result.text ?? '' });
                } catch (e) {
                    posted.push({ type: 'error', taskId, message: e.message });
                }
            };
        }

        enqueue(simulateHandleTranscribe('a', Promise.resolve({ text: 'first' }), 20_000));
        enqueue(simulateHandleTranscribe('b', Promise.resolve({ text: 'second' }), 20_000));

        await new Promise((resolve) => setTimeout(resolve, 20));

        assert.deepEqual(posted, [
            { type: 'result', taskId: 'a', text: 'first' },
            { type: 'result', taskId: 'b', text: 'second' },
        ]);
    });
});
