import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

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

const FAKE_TRANSPORT = { agent: { fake: 'agent' }, ca: 'FAKE-PEM' };

describe('late-binding gateway transport (gateway-first fix)', () => {
    test('construction with null transport, push later: next connect inputs are updated', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        assert.strictEqual(stt.gatewayTransport, null);
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(stt.gatewayTransport, FAKE_TRANSPORT);
        assert.strictEqual(stt.apiKey, 'onecli-managed');
        // _connectWs (:443) and _restUpload (:1335) read these fields fresh on
        // every attempt (shape pinned by OneCLISttWs.test.mjs), so the next
        // connect rides the gateway with the placeholder key.
    });

    test('push does NOT tear down a live socket (session may finish; next connect re-routes)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        stt.isActive = true;
        stt.mode = 'ws';
        let closed = 0;
        let connected = 0;
        stt._closeWs = () => { closed++; };
        stt._connectWs = () => { connected++; };
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(closed, 0, 'no mid-flight socket surgery');
        assert.strictEqual(connected, 0, 'no forced reconnect');
    });

    test('custom baseUrl bypass preserved: transport push is ignored on custom endpoints', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', 'https://speaches.example.com'));
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(stt.gatewayTransport, null, 'custom endpoints are never gateway-routed');
        assert.strictEqual(stt.apiKey, 'sk-stored-key', 'stored key untouched on the bypass path');
    });

    test('stored-key fallback preserved: pushing null transport restores the direct route', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        stt.setGatewayTransport(null, 'sk-stored-key');
        assert.strictEqual(stt.gatewayTransport, null);
        assert.strictEqual(stt.apiKey, 'sk-stored-key');
    });

    test('setGatewayTransport never logs key material', () => {
        const source = read('electron/audio/OpenAIStreamingSTT.ts');
        const idx = source.indexOf('public setGatewayTransport(');
        assert.notStrictEqual(idx, -1, 'method must exist');
        const end = source.indexOf('\n    public ', idx + 1);
        const body = source.slice(idx, end === -1 ? idx + 2000 : end);
        assert.doesNotMatch(body, /console\.[a-z]+\([^\n]*apiKey/, 'log lines must not interpolate the key');
    });
});
