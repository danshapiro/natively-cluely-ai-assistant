// Regression test for the "worker stdout/stderr vanished from the dev
// console" observability bug introduced by the utilityProcess migration
// (commit 6960969, electron/audio/whisper/workerTransport.ts).
//
// THE BUG: spawnWhisperWorkerProcess() forked with `stdio: 'inherit'`.
// Under worker_threads (run-4), a worker's console.log() flowed through the
// SAME process's console automatically. Under utilityProcess (run-5),
// 'inherit' instead channels the child's stdout/stderr through OS-level
// file-descriptor inheritance -- bypassing Node's `console` plumbing that
// the dev-tools/log-capture path reads from. Result: the worker's
// "[WhisperWorker][pipe] START/END", "[diag]", and model-loading lines
// silently stopped appearing in the dev console. Functionality (the worker
// itself) was unaffected -- this is purely an observability regression.
//
// THE FIX: fork with piped stdio and relay child.stdout/child.stderr
// line-by-line through the parent's console, prefixed with the worker
// label (e.g. "[whisper:mic] <line>"), preserving each line's own content
// unmodified. The line-splitting/buffering logic is extracted into a pure,
// dependency-free helper (workerStdioRelay.mjs) so it can be unit-tested
// without a real child process.
//
// Run via: node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLineRelay } from '../whisper/workerStdioRelay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

describe('createLineRelay (pure line-splitting/buffering)', () => {
    test('emits a single complete line, prefixed with the label, unmodified apart from the prefix', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('[WhisperWorker][pipe] START task=123\n');

        assert.deepEqual(emitted, ['[whisper:mic] [WhisperWorker][pipe] START task=123']);
    });

    test('splits a chunk containing multiple complete lines into separate emissions, in order', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('line one\nline two\nline three\n');

        assert.deepEqual(emitted, [
            '[whisper:mic] line one',
            '[whisper:mic] line two',
            '[whisper:mic] line three',
        ]);
    });

    test('buffers a partial line (no trailing newline yet) and does not emit until the newline arrives', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('loading model');
        assert.deepEqual(emitted, [], 'must not emit before the line is complete');

        relay.push(' 42%\n');
        assert.deepEqual(emitted, ['[whisper:mic] loading model 42%']);
    });

    test('splits complete lines across chunk boundaries correctly (chunk splits mid-line)', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('partial-a');
        relay.push('nd-b\nsecond');
        relay.push(' line\n');

        assert.deepEqual(emitted, ['[whisper:mic] partial-and-b', '[whisper:mic] second line']);
    });

    test('strips a trailing \\r so CRLF worker output does not leak into the log line', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('windows line\r\n');

        assert.deepEqual(emitted, ['[whisper:mic] windows line']);
    });

    test('flush() emits a buffered partial-line remainder (child exited mid-line, no trailing newline)', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('final unterminated line');
        assert.deepEqual(emitted, []);

        relay.flush();
        assert.deepEqual(emitted, ['[whisper:mic] final unterminated line']);
    });

    test('flush() with an empty buffer emits nothing extra', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('complete line\n');
        emitted.length = 0; // clear the one legitimate emission
        relay.flush();

        assert.deepEqual(emitted, []);
    });

    test('no-emit-after-close: push() after flush() is a silent no-op (no relay after exit)', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push('before exit\n');
        relay.flush();
        emitted.length = 0;

        relay.push('late line that arrives after the worker exited\n');
        relay.flush(); // a second flush must also be inert

        assert.deepEqual(emitted, [], 'nothing may be emitted for a relay that has already been flushed/closed');
    });

    test('accepts Buffer chunks (real child.stdout emits Buffers, not strings)', () => {
        const emitted = [];
        const relay = createLineRelay('whisper:mic', (line) => emitted.push(line));

        relay.push(Buffer.from('buffered line\n', 'utf8'));

        assert.deepEqual(emitted, ['[whisper:mic] buffered line']);
    });
});

describe('workerTransport.ts -- piped stdio + line relay wiring (static source check)', () => {
    const src = read('../whisper/workerTransport.ts');

    test('forks with piped stdio (not inherit) so stdout/stderr are real streams the parent can relay', () => {
        assert.doesNotMatch(src, /stdio:\s*'inherit'/, 'inherit silently drops worker output from the dev console under utilityProcess');
        assert.match(src, /stdio:\s*\[[^\]]*'pipe'[^\]]*'pipe'[^\]]*\]|stdio:\s*'pipe'/);
    });

    test('imports the pure line-relay helper', () => {
        assert.match(src, /createLineRelay/);
        assert.match(src, /from\s+'\.\/workerStdioRelay\.mjs'/);
    });

    test('wires both child.stdout and child.stderr through the relay', () => {
        assert.match(src, /child\.stdout(\?)?\.on\(\s*'data'/);
        assert.match(src, /child\.stderr(\?)?\.on\(\s*'data'/);
    });

    test('flushes the relay on child exit so a mid-line remainder is not lost', () => {
        assert.match(src, /child\.(once|on)\(\s*'exit'/);
        const exitIdx = src.search(/child\.(once|on)\(\s*'exit'/);
        assert.ok(exitIdx >= 0);
        const after = src.slice(exitIdx, exitIdx + 400);
        assert.match(after, /\.flush\(\)/);
    });
});
