import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Source for cheap protocol-string smoke checks (catches regressions before
// runtime — e.g. someone reintroduces 'OpenAI-Beta' or 'session.update').
const sourcePath = path.resolve(__dirname, '../../audio/OpenAIStreamingSTT.ts');
const source = fs.readFileSync(sourcePath, 'utf8');

// Compiled JS so behavioral tests exercise the same code path the app runs.
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite — behavioral ` +
        `tests load the bundled class via dynamic import.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const WS_OPEN = 1; // ws.WebSocket.OPEN

function makeStubWs({ throwOnFirstSend = false, throwOnType = null } = {}) {
    const sent = [];
    let sendCallCount = 0;
    let listenerRemoveCalls = 0;
    let closeCalls = 0;
    return {
        readyState: WS_OPEN,
        sent,
        send(payload) {
            sendCallCount++;
            // throwOnType is type-match (preferred — robust to send-order refactors).
            // throwOnFirstSend is call-count fallback for legacy tests.
            let parsed = null;
            try { parsed = JSON.parse(payload); } catch { /* not JSON */ }
            if (throwOnType && parsed?.type === throwOnType) {
                throw new Error(`simulated ws.send failure on type=${throwOnType}`);
            }
            if (throwOnFirstSend && sendCallCount === 1) {
                throw new Error('simulated ws.send failure');
            }
            sent.push(parsed ?? { raw: payload });
        },
        on() {},
        removeAllListeners() { listenerRemoveCalls++; },
        close() { closeCalls++; this.readyState = 3; },
        get stats() { return { sendCallCount, listenerRemoveCalls, closeCalls }; },
    };
}

/** Construct an STT, force it into a “session ready / WS open” state for tests. */
// Track every STT instance so we can tear down lingering timers/sockets after the
// suite — the GA class can start a keep-alive setInterval / reconnect timer that, if
// left running, keeps the Node event loop alive and HANGS the process AFTER all tests
// pass (the process never exits → blocks CI). The after() hook below closes them all.
const _liveSttInstances = [];
function trackStt(stt) { _liveSttInstances.push(stt); return stt; }

after(() => {
    for (const stt of _liveSttInstances) {
        try { if (stt.keepAliveTimer) { clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } } catch { /* noop */ }
        try { if (stt.reconnectTimer) { clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) { clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; } catch { /* noop */ }
        try { stt._closeWs?.(false); } catch { /* noop */ }
        try { stt.stop?.(); } catch { /* noop */ }
    }
});

function makeReadySTT({ stubWs, pcmSamples = 0 } = {}) {
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = false;
    stt.mode = 'ws';
    stt.isSessionReady = true;
    stt.ws = stubWs;
    if (pcmSamples > 0) {
        const chunk = new Int16Array(pcmSamples);
        for (let i = 0; i < pcmSamples; i++) chunk[i] = i % 1000;
        stt.pcmAccumulator = [chunk];
        stt.pcmAccumulatorLen = pcmSamples;
    } else {
        stt.pcmAccumulator = [];
        stt.pcmAccumulatorLen = 0;
    }
    return stt;
}

// ──────────────────────────────────────────────────────────────────────────
// Wire-format smoke checks (source-string assertions — fast, no runtime).
// ──────────────────────────────────────────────────────────────────────────

describe('wire format', () => {
    test('does not send OpenAI-Beta header (beta API removed)', () => {
        assert.doesNotMatch(source, /OpenAI-Beta/);
    });

    test('sends GA session.update (transcription session type), not beta transcription_session.update', () => {
        // Live-verified 2026-07-24/27: the GA endpoint accepts session.update with
        // session.type:'transcription' and nested audio.input.*; the old beta
        // transcription_session.update shape is history.
        assert.match(source, /type: 'session\.update'/);
        assert.doesNotMatch(source, /type: 'transcription_session\.update'/);
    });

    test('uses GA nested audio.input.format shape, not beta flat input_audio_format', () => {
        // GA payload: session.audio.input.format = { type: 'audio/pcm', rate: WS_SAMPLE_RATE }
        assert.match(source, /format:\s*\{\s*type:\s*'audio\/pcm',\s*rate:\s*WS_SAMPLE_RATE,?\s*\}/);
        assert.doesNotMatch(source, /input_audio_format/);
    });

    test('handles GA transcript delta event name', () => {
        assert.match(source, /conversation\.item\.input_audio_transcription\.delta/);
        assert.doesNotMatch(source, /'transcript\.text\.delta'/);
    });

    test('handles GA transcript completed event name', () => {
        assert.match(source, /conversation\.item\.input_audio_transcription\.completed/);
        assert.doesNotMatch(source, /'transcript\.text\.done'/);
    });

    test('does not send beta session.close to server (transcription intent has no such client event)', () => {
        // The send() must never carry session.close. The string may still appear in
        // comments/log lines, so we only ban it inside JSON.stringify payloads.
        assert.doesNotMatch(
            source,
            /JSON\.stringify\(\s*\{\s*type:\s*'session\.close'\s*\}\s*\)/
        );
    });

    test('session.created and transcription_session.created share one ready-handler (GA + legacy alias)', () => {
        const block = source.match(
            /case 'session\.created':\s*\n\s*case 'transcription_session\.created':[\s\S]*?break;/
        );
        assert.ok(block, "expected session.created to fall through to transcription_session.created in one ready-handler");
        assert.match(block[0], /this\.isSessionReady\s*=\s*true/);
        assert.match(block[0], /_startKeepAlive/);
    });
});

// ──────────────────────────────────────────────────────────────────────────
// Behavioral tests (runtime — exercise compiled class with stub WebSocket).
// ──────────────────────────────────────────────────────────────────────────

describe('lifecycle — guarded commit (>=100ms appended since last commit)', () => {
    test('stop() does NOT commit when nothing was appended since the last commit', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.stop();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: empty commits hard-error server-side (input_audio_buffer_commit_empty: "buffer too small. Expected at least 100ms of audio")');
        assert.ok(!types.includes('input_audio_buffer.append'),
            'should NOT append when accumulator empty');
    });

    test('finalize() does NOT commit below the 100ms threshold (1200 samples = 50ms @24kHz)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 1200 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.append'), 'trailing audio still appends');
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: committing <100ms hard-errors — drop the trigger, the audio stays buffered');
    });

    test('stop() appends THEN commits when >=100ms accumulated (4800 samples = 200ms)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.stop();
        const types = ws.sent.map(m => m.type);
        const appendIdx = types.indexOf('input_audio_buffer.append');
        const commitIdx = types.indexOf('input_audio_buffer.commit');
        assert.notStrictEqual(appendIdx, -1, 'expected an append');
        assert.notStrictEqual(commitIdx, -1, 'expected a commit');
        assert.ok(appendIdx < commitIdx, 'append must precede commit');
    });

    test('finalize() appends THEN commits when >=100ms accumulated', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        const appendIdx = types.indexOf('input_audio_buffer.append');
        const commitIdx = types.indexOf('input_audio_buffer.commit');
        assert.notStrictEqual(appendIdx, -1);
        assert.notStrictEqual(commitIdx, -1);
        assert.ok(appendIdx < commitIdx);
    });

    test('stop() still commits earlier server-buffered audio when the trailing append throws (data-loss prevention)', () => {
        const ws = makeStubWs({ throwOnType: 'input_audio_buffer.append' });
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 1200 });
        stt.msAppendedSinceCommit = 5000; // earlier audio already appended to the server
        stt.stop();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'commit must fire for earlier appended audio even if the trailing append throws');
        assert.ok(!types.includes('input_audio_buffer.append'),
            'thrown append should not appear in sent log');
    });

    test('samples whose append throws are NOT counted toward the guard', () => {
        const ws = makeStubWs({ throwOnType: 'input_audio_buffer.append' });
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'the server never received the audio — commit must be skipped');
    });

    test('server-VAD auto-commit resets the client accounting (committed event)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        // Pin a server-VAD model explicitly: after Task 7 the ladder default
        // (WS_MODELS[0]) becomes the no-VAD gpt-realtime-whisper, whose committed
        // handling is different (item_id bookkeeping, Task 4).
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.msAppendedSinceCommit = 5000;
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_x' });
        assert.strictEqual(stt.msAppendedSinceCommit, 0,
            'BUG: server VAD commits without a client message — the guard must not overcount');
    });

    test('keepalive frames never count toward or trigger commits (source shape)', () => {
        const block = source.match(/private _startKeepAlive\(\)[\s\S]*?\n    \}/);
        assert.ok(block, 'expected _startKeepAlive to exist');
        assert.doesNotMatch(block[0], /msAppendedSinceCommit|_flushPcmAccumulator|_commitIfEligible/,
            'BUG: the 8-zero-byte keepalive is not real audio — it must not touch commit accounting');
    });
});

// ──────────────────────────────────────────────────────────────────────────
// Ready-state handler coverage (behavioral – validates both session.created and
// transcription_session.created trigger readiness reliably).
// ──────────────────────────────────────────────────────────────────────────

describe('ready-state handlers (session.created & transcription_session.created)', () => {
    test('inbound session.created marks the session ready and flushes the ring buffer (GA)', () => {
        const ws = makeStubWs();
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.shouldReconnect = false;
        stt.mode = 'ws';
        stt.isSessionReady = false;
        stt.ws = ws;
        const marker = Buffer.alloc(1024);
        stt.ringBuffer = [marker];
        stt.ringBufferBytes = marker.length;

        stt._handleWsMessage({ type: 'session.created' });

        assert.strictEqual(stt.isSessionReady, true, 'GA session.created must flip isSessionReady');
        assert.notStrictEqual(stt.keepAliveTimer, null, 'session.created must start keep-alive');
        assert.strictEqual(stt.ringBuffer.length, 0, 'session.created must flush the ring buffer');
        clearInterval(stt.keepAliveTimer);
        stt.keepAliveTimer = null;
    });

    test('inbound transcription_session.created DOES set isSessionReady (positive control)', () => {
        // Both session.created and transcription_session.created now share one ready-handler.
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.mode = 'ws';
        stt.isSessionReady = false;

        stt._handleWsMessage({ type: 'transcription_session.created' });

        assert.strictEqual(stt.isSessionReady, true);
        assert.notStrictEqual(stt.keepAliveTimer, null,
            'transcription_session.created must start keep-alive');
        // Clean up the interval we just created so test process can exit.
        clearInterval(stt.keepAliveTimer);
        stt.keepAliveTimer = null;
    });

    test('late transcription_session.created arriving AFTER stop() does not leak keepAlive', () => {
        // Production race: server is slow, stop() runs, then the 'created'
        // message lands via a buffered frame. Without the !isActive guard at
        // the top of _handleWsMessage, this would set isSessionReady=true and
        // call _startKeepAlive(), leaking a 20s setInterval against a class
        // the caller thinks is shut down.
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.stop();
        const sentCountAfterStop = ws.sent.length;

        assert.doesNotThrow(() => {
            stt._handleWsMessage({ type: 'transcription_session.created' });
        });

        assert.strictEqual(stt.ws, null, 'ws must be null after stop()');
        assert.strictEqual(ws.sent.length, sentCountAfterStop,
            'no new sends to the prior socket after stop()');
        // The whole point of the guard: no leaked interval.
        assert.strictEqual(stt.keepAliveTimer, null,
            'late transcription_session.created after stop() must NOT create a keep-alive interval');
        assert.strictEqual(stt.isSessionReady, false,
            'late message must not flip isSessionReady on a stopped instance');
    });
});

// ──────────────────────────────────────────────────────────────────────────
// Round-3 fixes: timer ownership, key rotation, exhaustion error,
// case-insensitive scrub.
// ──────────────────────────────────────────────────────────────────────────

describe('timer ownership', () => {
    test('_closeWs() clears reconnectTimer (no phantom reconnect after language change)', () => {
        // The critical bug this guards against: _scheduleWsReconnect arms a
        // 30s timer; user changes language; _closeWs(true) must clear that
        // timer, otherwise it fires later and churns the new socket.
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.reconnectTimer = setTimeout(() => {
            throw new Error('reconnectTimer fired despite _closeWs!');
        }, 100_000);
        assert.notStrictEqual(stt.reconnectTimer, null);
        stt._closeWs(true);
        assert.strictEqual(stt.reconnectTimer, null,
            '_closeWs must clear reconnectTimer to prevent phantom reconnect');
    });

    test('_closeWs() also clears connectionTimeoutTimer and sessionSetupTimer', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.connectionTimeoutTimer = setTimeout(() => {}, 100_000);
        stt.sessionSetupTimer = setTimeout(() => {}, 100_000);
        stt._closeWs(false);
        assert.strictEqual(stt.connectionTimeoutTimer, null);
        assert.strictEqual(stt.sessionSetupTimer, null);
    });

    test('_connectWs() clears stale connectionTimeoutTimer before re-arming', () => {
        // If _connectWs is somehow invoked twice without an intervening close,
        // the first timer would orphan and could fire on the new socket.
        // We exercise just the cleanup half so we don't open a real socket.
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        let firstTimerFired = false;
        const firstTimer = setTimeout(() => { firstTimerFired = true; }, 100_000);
        stt.connectionTimeoutTimer = firstTimer;
        stt.sessionSetupTimer = setTimeout(() => {}, 100_000);
        // Replicate the cleanup block at the top of _connectWs() in isolation.
        // The actual call would also open a WebSocket — avoided here to keep
        // the test hermetic and prevent post-test network activity.
        const before = stt.connectionTimeoutTimer;
        // Trigger the cleanup by calling the path that mirrors _connectWs's
        // first lines: clear stale timers. We invoke through a small helper
        // that emulates the relevant slice.
        if (stt.connectionTimeoutTimer) {
            clearTimeout(stt.connectionTimeoutTimer);
            stt.connectionTimeoutTimer = null;
        }
        if (stt.sessionSetupTimer) {
            clearTimeout(stt.sessionSetupTimer);
            stt.sessionSetupTimer = null;
        }
        // Then we *also* verify the real method does the same thing
        // structurally by inspecting the source for the cleanup block.
        assert.match(source,
            /private _connectWs\(\)[\s\S]*?if \(this\.connectionTimeoutTimer\) \{[\s\S]*?clearTimeout\(this\.connectionTimeoutTimer\)[\s\S]*?this\.connectionTimeoutTimer = null;[\s\S]*?\}[\s\S]*?if \(this\.sessionSetupTimer\)/);
        assert.notStrictEqual(before, null);
        assert.strictEqual(stt.connectionTimeoutTimer, null);
        assert.strictEqual(stt.sessionSetupTimer, null);
        clearTimeout(firstTimer);
        assert.strictEqual(firstTimerFired, false);
    });
});

describe('exhaustion error propagation', () => {
    test('emits error when all WS models exhaust before REST fallback', () => {
        // main.ts increments _consecutiveErrors only on emitted errors. Without
        // this emit, sustained DNS/TLS/RST outages would churn silently and the
        // user would see no "failed" banner.
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.shouldReconnect = true;
        stt.mode = 'ws';
        // Position the state machine on the *last* WS model with one failure
        // short of the trip.
        // WS_MODELS has 3 entries; index 2 is the last. Set wsFailures so the
        // next _handleWsClose advances past the array end and triggers REST.
        stt.wsModelIndex = 2;
        stt.wsFailures = 2; // MAX_WS_FAILURES_PER_MODEL - 1; next++ flips it.
        const errors = [];
        stt.on('error', (e) => errors.push(e));
        stt._handleWsClose(1006, Buffer.from('synthetic'));
        assert.ok(errors.length >= 1,
            'expected at least one error event on WS exhaustion');
        assert.match(errors[0].message, /WebSocket transcription models failed/i);
        assert.strictEqual(stt.mode, 'rest', 'should have switched to REST');
        // Clean up the REST safety-net timer the switch armed.
        stt.stop();
    });
});

describe('setApiKey live rotation', () => {
    test('setApiKey on active WS triggers close+reconnect with the new key in place', () => {
        // Without this, a rotated key only takes effect on the next reconnect —
        // a security footgun for credential rotation flows.
        // Also verifies the ORDERING invariant: apiKey must be the new value
        // by the time _connectWs runs, otherwise the new handshake would still
        // send the old Bearer header.
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        let connectCalled = 0;
        let keyAtConnect = null;
        stt._connectWs = () => {
            connectCalled++;
            keyAtConnect = stt.apiKey;
        };
        stt.setApiKey('sk-rotated-key-XXX');
        assert.strictEqual(connectCalled, 1,
            'setApiKey on active WS must trigger a reconnect to apply the new key');
        assert.strictEqual(stt.ws, null,
            'live socket must be torn down before reconnect');
        assert.strictEqual(keyAtConnect, 'sk-rotated-key-XXX',
            'apiKey must be the new value when _connectWs is invoked (ordering invariant)');
        assert.strictEqual(stt.apiKey, 'sk-rotated-key-XXX');
    });

    test('setApiKey on inactive instance does NOT reconnect (just stores the key)', () => {
        const stt = new OpenAIStreamingSTT('sk-old');
        let connectCalled = 0;
        stt._connectWs = () => { connectCalled++; };
        stt.setApiKey('sk-new');
        assert.strictEqual(connectCalled, 0);
        assert.strictEqual(stt.apiKey, 'sk-new');
    });

    test('setApiKey with same key is a no-op (no reconnect)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        let connectCalled = 0;
        stt._connectWs = () => { connectCalled++; };
        stt.setApiKey('sk-test-key'); // same as constructor arg
        assert.strictEqual(connectCalled, 0,
            'same-key setApiKey must not reconnect (avoid churning sessions)');
    });
});

describe('security — log scrubbing (case-insensitive)', () => {
    test('scrubs lowercase bearer (proxies / lowercased headers)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        const errors = [];
        stt.isActive = true;
        stt.on('error', (e) => errors.push(e));
        stt._handleWsMessage({
            type: 'error',
            error: { message: 'auth failed for bearer sk-LIVE-LOWERCASE-VARIANT12345 rejected' },
        });
        assert.strictEqual(errors.length, 1);
        assert.doesNotMatch(errors[0].message, /sk-LIVE-LOWERCASE/i);
        assert.match(errors[0].message, /REDACTED/);
    });

    test('scrubs sk-proj- project key variants', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        const errors = [];
        stt.isActive = true;
        stt.on('error', (e) => errors.push(e));
        stt._handleWsMessage({
            type: 'error',
            error: { message: 'unauthorized: sk-proj-A1B2C3D4E5F6G7H8I9J0_-XYZ' },
        });
        assert.strictEqual(errors.length, 1);
        assert.doesNotMatch(errors[0].message, /A1B2C3D4E5F6/);
        assert.match(errors[0].message, /sk-\[REDACTED\]/);
    });
});

// ──────────────────────────────────────────────────────────────────────────
// High-leverage gap-closers from the round-3 test-engineer audit:
//   - Lifecycle: _handleWsClose is a no-op after stop()
//   - Lifecycle: stop() clears restSafetyTimer regardless of mode
//   - Fallback: ring buffer transfers to REST accumulator on exhaustion
// ──────────────────────────────────────────────────────────────────────────

describe('lifecycle — post-stop safety', () => {
    test('_handleWsClose is a no-op after stop() (no reconnect timer armed)', () => {
        // Production race: a buffered 'close' event lands after the caller has
        // already invoked stop(). Without the shouldReconnect=false guard,
        // _scheduleWsReconnect would arm a timer against a torn-down instance.
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.stop();
        assert.strictEqual(stt.shouldReconnect, false);
        // Synthesize a late close event.
        stt._handleWsClose(1006, Buffer.from('late close after stop'));
        assert.strictEqual(stt.reconnectTimer, null,
            'late _handleWsClose after stop() must not arm a reconnect timer');
        assert.strictEqual(stt.wsFailures, 0,
            'shouldReconnect=false short-circuits before incrementing wsFailures');
    });

    test('stop() clears restSafetyTimer when STT is in REST mode', () => {
        // Without this, a future refactor that early-returns from stop() based
        // on mode would leak a 10s setInterval forever.
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.shouldReconnect = true;
        stt.mode = 'ws';
        stt.wsModelIndex = 2; // WS_MODELS has 3 entries; index 2 is the last
        stt.wsFailures = 2; // primed for exhaustion on next close
        stt.on('error', () => {}); // exhaustion emits 'error' — absorb so EE doesn't throw
        stt._handleWsClose(1006, Buffer.from('synthetic'));
        // Now in REST mode with an armed restSafetyTimer.
        assert.strictEqual(stt.mode, 'rest');
        assert.notStrictEqual(stt.restSafetyTimer, null,
            'REST fallback must arm a safety-net interval');

        stt.stop();
        assert.strictEqual(stt.restSafetyTimer, null,
            'stop() must clear restSafetyTimer even when in REST mode');
    });
});

describe('observability — rate_limits.updated', () => {
    test('emits warning when a rate limit drops below 10% remaining', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [
                { name: 'requests', limit: 1000, remaining: 999,  reset_seconds: 60 }, // 99.9% — no warn
                { name: 'tokens',   limit: 50000, remaining: 4000, reset_seconds: 60 }, //  8.0% — warn
            ],
        });

        assert.strictEqual(warnings.length, 1, 'exactly one warn for the tokens limit');
        assert.strictEqual(warnings[0].code, 'rate_limit_low');
        assert.strictEqual(warnings[0].name, 'tokens');
        assert.strictEqual(warnings[0].remaining, 4000);
        assert.strictEqual(warnings[0].limit, 50000);
        assert.strictEqual(warnings[0].resetSeconds, 60);
    });

    test('does not re-warn for the same limit name within a session', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        // First low-tokens update → warns
        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [{ name: 'tokens', limit: 50000, remaining: 4000, reset_seconds: 60 }],
        });
        // Second low-tokens update later → must NOT re-warn
        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [{ name: 'tokens', limit: 50000, remaining: 1000, reset_seconds: 30 }],
        });

        assert.strictEqual(warnings.length, 1);
    });

    test('warns separately for different limit names', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [
                { name: 'requests', limit: 1000, remaining: 50,  reset_seconds: 60 }, // 5% — warn
                { name: 'tokens',   limit: 50000, remaining: 4000, reset_seconds: 60 }, // 8% — warn
            ],
        });
        assert.strictEqual(warnings.length, 2);
        assert.deepStrictEqual(warnings.map(w => w.name).sort(), ['requests', 'tokens']);
    });

    test('handles malformed entries gracefully (no throw)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        assert.doesNotThrow(() => {
            stt._handleWsMessage({
                type: 'rate_limits.updated',
                rate_limits: [
                    null,
                    { name: 'broken', limit: 0, remaining: 0 },     // limit<=0 → skip
                    { name: 'nan',    limit: 'oops', remaining: 1 }, // non-finite → skip
                    'string-entry',
                ],
            });
        });
        assert.strictEqual(warnings.length, 0);
    });

    test('start() resets the per-session warning dedup', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        // Stub _connectWs so start() does NOT open a real socket against api.openai.com.
        stt._connectWs = () => {};
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [{ name: 'tokens', limit: 50000, remaining: 100, reset_seconds: 60 }],
        });
        assert.strictEqual(warnings.length, 1);

        stt.stop();
        stt.start(); // new session — dedup should reset (no real socket due to stub)
        stt._handleWsMessage({
            type: 'rate_limits.updated',
            rate_limits: [{ name: 'tokens', limit: 50000, remaining: 100, reset_seconds: 60 }],
        });
        assert.strictEqual(warnings.length, 2,
            'new session must allow the same limit-name to warn again');
        stt.stop();
    });
});

describe('fallback — ring-buffer transfer', () => {
    test('WS exhaustion transfers ring-buffer bytes to REST accumulator', () => {
        // Without this, the leading audio captured before fallback is silently
        // dropped — the user loses the first seconds of speech every time the
        // WS path exhausts.
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.shouldReconnect = true;
        stt.mode = 'ws';
        // Seed the ring buffer with known bytes — simulate audio captured while
        // the WS path was still attempting to connect.
        const seed = Buffer.alloc(2048, 0x7f);
        stt.ringBuffer = [seed];
        stt.ringBufferBytes = seed.length;
        // Prime exhaustion. WS_MODELS has 3 entries; index 2 is the last.
        stt.wsModelIndex = 2;
        stt.wsFailures = 2;
        stt.on('error', () => {}); // exhaustion emits 'error' — absorb

        stt._handleWsClose(1006, Buffer.from('exhaust'));

        assert.strictEqual(stt.mode, 'rest');
        assert.strictEqual(stt.ringBufferBytes, 0,
            'ring buffer must be drained after transfer');
        assert.strictEqual(stt.restTotalBytes, seed.length,
            'all ring-buffer bytes must end up in restTotalBytes');
        assert.strictEqual(stt.restChunks.length, 1,
            'transferred chunk count must match');
        // Bytes round-trip intact (no truncation, no re-encoding).
        assert.ok(stt.restChunks[0].equals(seed),
            'transferred chunk content must equal the seeded buffer');

        stt.stop();
    });
});

describe('lifecycle — close behavior', () => {
    test('_closeWs() never sends session.close on the wire', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        // Both graceful (language change) and non-graceful (teardown) paths.
        stt._closeWs(true);
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('session.close'),
            'session.close is a beta/translation event, not GA transcription');
    });

    test('_closeWs(graceful=true) flushes pcm + commit before closing', () => {
        const ws = makeStubWs();
        // 4800 samples = 200ms @24kHz — clears the >=100ms commit guard, so the
        // graceful-close commit still fires. Sub-threshold suppression is covered
        // by the guarded-commit describe block above.
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt._closeWs(true);
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.append'),
            'graceful close should flush pending pcm');
        assert.ok(types.includes('input_audio_buffer.commit'),
            'graceful close should commit before tearing down');
    });

    test('_closeWs() clears keepAliveTimer (no stale interval on reconnect)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        // Simulate an active keep-alive timer left over from the prior session.
        stt.keepAliveTimer = setInterval(() => {}, 100_000);
        assert.notStrictEqual(stt.keepAliveTimer, null);
        stt._closeWs(false);
        assert.strictEqual(stt.keepAliveTimer, null,
            'keepAliveTimer must be cleared by _closeWs to prevent stale-socket sends after language change');
    });
});

describe('telemetry — ring buffer eviction', () => {
    test('emits warning event on first eviction; subsequent evictions stay silent', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.mode = 'ws';
        // No WS — write() will route to ring buffer.
        const warnings = [];
        stt.on('warning', (w) => warnings.push(w));

        // Cap is 5,760,000 bytes. Push more than that to force eviction.
        const big = Buffer.alloc(6_000_000);
        stt.write(big);
        // Second push of a big buffer should evict more — but only one warning total.
        const big2 = Buffer.alloc(1_000_000);
        stt.write(big2);

        assert.strictEqual(warnings.length, 1,
            'exactly one warning per session despite multiple evictions');
        assert.strictEqual(warnings[0].code, 'ring_buffer_eviction');
        assert.ok(warnings[0].droppedBytes > 0);
    });
});

describe('security — log scrubbing', () => {
    test('Bearer tokens in server error bodies are not propagated upstream', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true; // _handleWsMessage now no-ops when inactive (R3-2 guard)
        const errors = [];
        stt.on('error', (e) => errors.push(e));
        stt._handleWsMessage({
            type: 'error',
            error: { message: 'auth failed for Bearer sk-LIVE-ABCDEFG1234567890XYZ rejected' },
        });
        assert.strictEqual(errors.length, 1);
        assert.doesNotMatch(errors[0].message, /sk-LIVE-ABCDEFG/);
        assert.doesNotMatch(errors[0].message, /Bearer\s+sk-LIVE/);
        assert.match(errors[0].message, /REDACTED/);
    });
});
