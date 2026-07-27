import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const WS_OPEN = 1;
function makeStubWs() {
    const sent = [];
    return {
        readyState: WS_OPEN, sent,
        send(payload) { try { sent.push(JSON.parse(payload)); } catch { sent.push({ raw: payload }); } },
        on() {}, removeAllListeners() {}, close() { this.readyState = 3; },
    };
}
const _live = [];
function trackStt(stt) { _live.push(stt); return stt; }
after(() => {
    for (const stt of _live) {
        try { if (stt.keepAliveTimer) clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } catch { /* noop */ }
        try { if (stt.reconnectTimer) clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; stt._closeWs?.(false); } catch { /* noop */ }
    }
});

function makeConnectingSTT() {
    const ws = makeStubWs();
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = true;
    stt.mode = 'ws';
    stt.isSessionReady = true;      // session.created arrived...
    stt.sessionConfigApplied = false; // ...but session.updated has NOT
    stt.ws = ws;
    stt.wsModelIndex = 0;
    return { stt, ws };
}

// Exact GA rejection shape (community repro 2026-05, forum 1380937; matches our
// live-verified message): the error arrives with NO session.updated ack.
const REJECTION = { type: 'error', error: {
    type: 'invalid_request_error',
    code: 'invalid_value',
    message: 'Turn detection is not supported for this transcription model.',
    param: 'session.audio.input.turn_detection',
} };

describe('ladder advance on session-config rejection', () => {
    test('config rejection before session.updated advances the ladder immediately, without an error emit', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.strictEqual(stt.wsModelIndex, 1,
            'BUG: burning MAX_WS_FAILURES_PER_MODEL retries against a config that can never work adds ~7s dead air per rung');
        assert.strictEqual(stt.wsFailures, 0);
        assert.strictEqual(reconnects, 1);
        assert.strictEqual(errors.length, 0,
            'a rejection with rungs left is handled silently — no user-facing banner');
        assert.strictEqual(stt.ws, null, 'the rejected socket must be closed');
    });

    test('the same error AFTER session.updated is a normal runtime error (no ladder advance)', () => {
        const { stt } = makeConnectingSTT();
        stt._handleWsMessage({ type: 'session.updated' });
        assert.strictEqual(stt.sessionConfigApplied, true);
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.strictEqual(stt.wsModelIndex, 0);
        assert.strictEqual(reconnects, 0);
        assert.strictEqual(errors.length, 1, 'post-config errors keep the existing emit path');
    });

    test('a transient pre-config error (rate_limit_exceeded) does not advance the ladder', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage({ type: 'error', error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded, retry later' } });

        assert.strictEqual(stt.wsModelIndex, 0, 'transient errors keep the existing retry/backoff path');
        assert.strictEqual(reconnects, 0);
        assert.strictEqual(errors.length, 1);
    });

    test('session_expired (ALSO type invalid_request_error) never advances the ladder', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        stt.on('error', () => { /* swallow — the emit path is not under test here */ });
        // Task 6 wires code:'session_expired' → _performSessionRestart(); stub it
        // so this test never opens a real socket once that wiring lands.
        stt._performSessionRestart = () => {};

        stt._handleWsMessage({ type: 'error', error: {
            type: 'invalid_request_error', code: 'session_expired',
            message: 'Your session hit the maximum duration of 60 minutes.', param: null,
        } });

        assert.strictEqual(stt.wsModelIndex, 0,
            'BUG: classifying on error.type alone would burn a ladder rung at the 60-min mark — session_expired shares type invalid_request_error with config rejections');
        assert.strictEqual(reconnects, 0);
    });

    test('rejection on the last rung falls back to REST and surfaces an error', () => {
        const { stt } = makeConnectingSTT();
        stt.wsModelIndex = 1; // highest valid ladder index — Task 7 grows WS_MODELS to 3 entries and updates this to 2
        let switched = false;
        stt._switchToRest = () => { switched = true; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.ok(switched, 'exhausted ladder must fall back to whisper-1 REST');
        assert.strictEqual(errors.length, 1, 'exhaustion must surface upstream (banner/consecutive-error counter)');
    });
});
