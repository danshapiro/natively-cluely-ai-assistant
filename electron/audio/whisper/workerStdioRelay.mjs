// Pure, testable line-relay used to surface whisper worker stdout/stderr
// into the parent's console. Extracted from workerTransport.ts's stdio
// wiring so the line-splitting/buffering logic can be exercised without a
// real child process (a plain array of chunks is enough).
//
// THE REGRESSION THIS FIXES (utilityProcess migration, commit 6960969):
// spawnWhisperWorkerProcess() forked with `stdio: 'inherit'`, which channels
// the child's stdout/stderr through OS-level file-descriptor inheritance --
// NOT through Node's `console` plumbing the dev-tools/log-capture path reads
// from. Under worker_threads (run-4), a worker's console.log() flowed
// through the shared process's own console automatically; under
// utilityProcess (run-5), 'inherit' silently stopped surfacing worker output
// ("[WhisperWorker][pipe] START/END", "[diag]", model-loading lines) in the
// dev console -- an observability regression, functionality unaffected.
// Piping stdout/stderr and relaying line-by-line through the parent's
// console (prefixed with the worker label) restores the run-4 observability
// with process isolation intact.
//
// Pure .mjs module (workerLifecycleGate.mjs / workerReaper.mjs precedent):
// imported directly by workerTransport.ts and by tests, no build step.

/**
 * Create a stateful line splitter/relay for one stream (stdout or stderr of
 * one worker). Feed it raw chunks via push(); it buffers any partial
 * (no-newline-yet) tail across calls and emits each complete line --
 * prefixed with `label` -- through `sink`, unmodified apart from the prefix
 * and a stripped trailing \r (CRLF safety). Lines are emitted synchronously,
 * in order, inside push() -- interleaving across concurrent workers is
 * therefore always line-atomic (never a torn/partial line from one worker
 * interleaved with another's).
 *
 * flush() emits any buffered partial-line remainder -- a child that exits
 * mid-line without a final newline must not lose that last fragment -- and
 * then permanently closes the relay: push() after flush() is a silent
 * no-op, and a second flush() is also inert. This is what guarantees "no
 * relay after exit" even if a stray late 'data' event arrives on an
 * already-flushed stream.
 *
 * @param {string} label - prefix identifying the worker (e.g. "whisper:mic")
 * @param {(line: string) => void} sink - receives one fully-prefixed line at a time
 */
export function createLineRelay(label, sink) {
    let buffer = '';
    let closed = false;

    function push(chunk) {
        if (closed) return;
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx >= 0) {
            const rawLine = buffer.slice(0, newlineIdx);
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            buffer = buffer.slice(newlineIdx + 1);
            sink(`[${label}] ${line}`);
            newlineIdx = buffer.indexOf('\n');
        }
    }

    function flush() {
        if (closed) return;
        if (buffer.length > 0) {
            sink(`[${label}] ${buffer}`);
            buffer = '';
        }
        closed = true;
    }

    return { push, flush };
}
