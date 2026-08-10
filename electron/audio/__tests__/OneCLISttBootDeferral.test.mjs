// Boot-race suspenders: OpenAIStreamingSTT defers its FIRST connect (bounded)
// while OneCLI gateway coverage is unresolved, so the first meeting connect
// doesn't burn auth attempts on a stale stored key. The applySttGatewayRouting
// push (the belt) lands the route during the deferral; the ring buffer holds
// pre-session audio, so no speech is lost.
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
const { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } = await import(pathToFileURL(compiledPath).href);

const FAKE_TRANSPORT = { agent: { fake: true }, ca: '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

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

// Hand-rolled controllable wait function (house style: no mocking library).
function deferredWait() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const calls = [];
    return { wait: (timeoutMs) => { calls.push(timeoutMs); return promise; }, resolve, calls };
}

describe('OneCLI STT bounded first-connect deferral', () => {
    test('exports the 3s bound', () => {
        assert.strictEqual(STT_GATEWAY_COVERAGE_WAIT_MS, 3_000);
    });

    test('no coverage hook: start() connects immediately (current behavior preserved)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 1);
    });

    test('gateway route already resolved at construction: no deferral', () => {
        const { wait, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('onecli-managed', undefined, FAKE_TRANSPORT, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 1, 'transport known — nothing to wait for');
        assert.strictEqual(calls.length, 0, 'wait function never consulted');
    });

    test('coverage pending: first connect waits, then uses the route pushed mid-deferral', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 0, 'connect deferred while coverage pending');
        assert.deepStrictEqual(calls, [STT_GATEWAY_COVERAGE_WAIT_MS], 'wait bounded by the exported constant');
        // The applySttGatewayRouting push lands during the deferral:
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one connect after coverage settles');
        assert.strictEqual(stt.gatewayTransport, FAKE_TRANSPORT, 'connect will ride the pushed gateway route');
        assert.strictEqual(stt.apiKey, 'onecli-managed');
    });

    test('coverage wait times out: connects anyway with what is known (stored key, direct)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(false); // the service-side timeout fired
        await tick();
        assert.strictEqual(connected, 1);
        assert.strictEqual(stt.gatewayTransport, null, 'no route known — direct');
        assert.strictEqual(stt.apiKey, 'sk-stored-key');
    });

    test('write() during the deferral ring-buffers and never opens a second connect path', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        let buffered = 0;
        stt._connectWs = () => { connected++; };
        stt._ringBufferPush = () => { buffered++; };
        stt.start();
        stt.write(Buffer.alloc(320));
        stt.write(Buffer.alloc(320));
        stt.write(Buffer.alloc(320));
        assert.strictEqual(connected, 0, 'lazy write-connect must respect the deferral');
        assert.strictEqual(buffered, 3, 'audio is ring-buffered while deferred — no speech lost');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'still exactly one connect');
    });

    test('stop() during the deferral cancels the pending connect', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        stt.stop();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 0, 'no zombie connect after stop()');
    });

    test('the gate runs at most once per instance (reconnects and later starts go straight through)', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1);
        stt.stop();
        stt.start();
        assert.strictEqual(connected, 2, 'second start connects synchronously');
        assert.strictEqual(calls.length, 1, 'wait consulted exactly once per instance');
    });

    test('custom endpoint never defers (REST-only bypass preserved)', () => {
        const { wait, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-key', 'https://speaches.local:8000', null, wait));
        let rest = 0;
        stt._switchToRest = () => { rest++; };
        stt.start();
        assert.strictEqual(rest, 1, 'custom endpoint goes straight to REST');
        assert.strictEqual(calls.length, 0, 'wait function never consulted');
    });

    test('GUARD: the deferral path never logs key material (behavioral console capture)', async () => {
        const SENTINEL = 'sk-SENTINEL-DO-NOT-LOG';
        const captured = [];
        const orig = { log: console.log, warn: console.warn, error: console.error };
        console.log = (...a) => { captured.push(a.join(' ')); };
        console.warn = (...a) => { captured.push(a.join(' ')); };
        console.error = (...a) => { captured.push(a.join(' ')); };
        try {
            // Branch 1: deferral settles with a gateway route pushed mid-wait.
            {
                const { wait, resolve } = deferredWait();
                const stt = trackStt(new OpenAIStreamingSTT(SENTINEL, undefined, null, wait));
                stt._connectWs = () => {};
                stt.start();
                stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
                resolve(true);
                await tick();
            }
            // Branch 2: deferral times out and proceeds direct with the stored key.
            {
                const { wait, resolve } = deferredWait();
                const stt = trackStt(new OpenAIStreamingSTT(SENTINEL, undefined, null, wait));
                stt._connectWs = () => {};
                stt.start();
                resolve(false);
                await tick();
            }
        } finally {
            console.log = orig.log; console.warn = orig.warn; console.error = orig.error;
        }
        assert.ok(captured.some((l) => l.includes('Deferring first connect')),
            'sanity: the deferral actually ran and logged');
        for (const line of captured) {
            assert.ok(!line.includes(SENTINEL), `log line leaks the API key: ${line}`);
            assert.doesNotMatch(line, /Bearer/i, `log line leaks a bearer token: ${line}`);
        }
    });
});

describe('setters during the deferral are gated (no ungated or duplicate socket)', () => {
    test('setRecognitionLanguage mid-deferral coalesces into the pending deferral', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 0, 'first connect deferred');
        assert.deepStrictEqual(calls, [STT_GATEWAY_COVERAGE_WAIT_MS]);

        stt.setRecognitionLanguage('spanish');
        assert.strictEqual(connected, 0,
            'language change during the deferral must NOT open an ungated socket');

        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket after the deferral settles');
        assert.strictEqual(stt.languageKey, 'spanish', 'new language in place for the deferred connect');
    });

    test('setApiKey mid-deferral coalesces into the pending deferral (rotation applies to the single deferred connect)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stale-key', undefined, null, wait));
        let connected = 0;
        let keyAtConnect = null;
        stt._connectWs = () => { connected++; keyAtConnect = stt.apiKey; };
        stt.start();
        assert.strictEqual(connected, 0);

        stt.setApiKey('sk-rotated-key');
        assert.strictEqual(connected, 0,
            'key rotation during the deferral must NOT open an ungated socket');

        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket after the deferral settles');
        assert.strictEqual(keyAtConnect, 'sk-rotated-key', 'the deferred connect uses the rotated key');
    });

    test('both setters plus write() mid-deferral still produce exactly one socket', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt._ringBufferPush = () => {};
        stt.start();
        stt.write(Buffer.alloc(320));
        stt.setRecognitionLanguage('german');
        stt.setApiKey('sk-rotated-key');
        stt.write(Buffer.alloc(320));
        assert.strictEqual(connected, 0, 'nothing connects while coverage is pending');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket total — never a duplicate');
    });

    test('after the gate is done, setters reconnect immediately (live rotation preserved)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1);
        stt.setRecognitionLanguage('french');
        assert.strictEqual(connected, 2, 'post-gate language change reconnects synchronously');
        stt.setApiKey('sk-second-rotation');
        assert.strictEqual(connected, 3, 'post-gate key rotation reconnects synchronously');
    });
});
