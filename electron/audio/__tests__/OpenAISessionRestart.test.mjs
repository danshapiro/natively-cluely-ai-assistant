import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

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

function makeManualModeSTT(ws) {
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = true;
    stt.mode = 'ws';
    stt.isSessionReady = true;
    stt.ws = ws;
    stt.activeModelCfg = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };
    return stt;
}

describe('proactive session restart (~50min, no-VAD sessions)', () => {
    test('session.created arms the restart timer for no-VAD models', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.isSessionReady = false;
        stt._handleWsMessage({ type: 'session.created' });
        assert.notStrictEqual(stt.sessionRestartTimer, null,
            'the 60-min realtime session cap (unconfirmed for transcription — treated as real) needs a proactive restart');
        clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null;
        clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null;
    });

    test('session.created does NOT arm the restart timer for server-VAD models', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.isSessionReady = false;
        stt._handleWsMessage({ type: 'session.created' });
        assert.strictEqual(stt.sessionRestartTimer, null);
        clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null;
    });

    test('_closeWs clears the restart timer', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.sessionRestartTimer = setTimeout(() => { throw new Error('restart fired after close!'); }, 100_000);
        stt._closeWs(false);
        assert.strictEqual(stt.sessionRestartTimer, null);
    });

    test('_performSessionRestart commits pending audio then reconnects via the existing paths', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 5000;
        let reconnected = false;
        stt._connectWs = () => { reconnected = true; };

        stt._performSessionRestart();

        assert.ok(ws.sent.map(m => m.type).includes('input_audio_buffer.commit'),
            'pending audio (>=100ms) must be committed before the restart');
        assert.strictEqual(reconnected, false, 'brief drain before reconnecting');
        await sleep(1300);
        assert.ok(reconnected, 'must reconnect after the drain');
        assert.strictEqual(stt.ws, null, 'old socket must be closed');
    });

    test('_performSessionRestart with <100ms pending drops the commit but still reconnects', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 40;
        let reconnected = false;
        stt._connectWs = () => { reconnected = true; };

        stt._performSessionRestart();

        assert.ok(!ws.sent.map(m => m.type).includes('input_audio_buffer.commit'));
        await sleep(1300);
        assert.ok(reconnected);
    });

    test('in-band session_expired error triggers an immediate restart (socket may stay OPEN)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        let restarts = 0;
        stt._performSessionRestart = () => { restarts++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage({ type: 'error', error: {
            type: 'invalid_request_error', code: 'session_expired',
            message: 'Your session hit the maximum duration of 60 minutes.', param: null,
        } });

        assert.strictEqual(restarts, 1,
            'BUG: expiry can present as repeated in-band errors with the WS left open (community-observed) — close-only reconnect logic would silently stall');
        assert.strictEqual(errors.length, 0,
            'expiry is handled by restarting, not surfaced as a user-facing error every minute');
    });

    test('audio written during the drain window ring-buffers and flushes into the new session (lossless restart)', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 5000;
        let newWs = null;
        stt._connectWs = () => {
            // Simulate the reconnect path: fresh socket + session.created
            // (which flushes the ring buffer into the new session).
            newWs = makeStubWs();
            stt.ws = newWs;
            stt._handleWsMessage({ type: 'session.created' });
        };

        stt._performSessionRestart();
        const appendsAtDrainStart = ws.sent.filter(m => m.type === 'input_audio_buffer.append').length;

        // Speech arriving DURING the ~1s drain. 16000 bytes = 8000 samples
        // @16kHz input -> 12000 samples after resample to 24kHz, above the
        // 6000-sample send threshold, so a flush WOULD be visible if it
        // (wrongly) went to the dying socket.
        stt.write(Buffer.alloc(16_000, 1));

        assert.strictEqual(
            ws.sent.filter(m => m.type === 'input_audio_buffer.append').length,
            appendsAtDrainStart,
            'BUG: audio written during the drain must NOT be appended to the dying socket — it dies uncommitted at _closeWs');
        assert.ok(stt.ringBufferBytes > 0, 'drain-window audio must ring-buffer instead');
        assert.strictEqual(stt.ws, ws,
            'write() during the drain must not lazy-connect a second socket alongside the draining one');

        await sleep(1300);
        assert.ok(newWs, 'must reconnect after the drain');
        assert.ok(newWs.sent.some(m => m.type === 'input_audio_buffer.append'),
            'ring-buffered drain audio must be flushed into the NEW session on session.created');
        assert.strictEqual(stt.ringBufferBytes, 0, 'ring buffer fully drained into the new session');
        clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null;
        clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null;
    });

    test('repeated restart triggers do not stack (in-flight guard)', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        let reconnects = 0;
        stt._connectWs = () => { reconnects++; };

        stt._performSessionRestart();
        stt._performSessionRestart(); // e.g. the server repeats session_expired once a minute

        await sleep(1300);
        assert.strictEqual(reconnects, 1, 'restart must be idempotent while one is in flight');
    });
});
