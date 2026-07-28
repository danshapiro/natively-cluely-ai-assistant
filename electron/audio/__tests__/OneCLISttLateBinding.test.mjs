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

describe('main.ts pushes gateway routing into live STT instances', () => {
    test('applySttGatewayRouting exists and mirrors the construction-time gate', () => {
        const source = read('electron/main.ts');
        const idx = source.indexOf('public applySttGatewayRouting()');
        assert.notStrictEqual(idx, -1, 'AppState.applySttGatewayRouting must exist');
        const body = source.slice(idx, idx + 3500);
        assert.match(body, /isProviderRouted\('openai'\)/);
        assert.match(body, /isRealtimeWsRoutable\(\)/);
        assert.match(body, /isDefaultSttEndpoint/);
        assert.match(body, /ONECLI_PLACEHOLDER_KEY/);
        assert.match(body, /setGatewayTransport\(/);
    });

    test('the gateway status-change subscriber re-applies STT routing (same hook as the LLM rebuild)', () => {
        const source = read('electron/main.ts');
        const idx = source.indexOf('onStatusChange(');
        assert.notStrictEqual(idx, -1);
        const region = source.slice(idx, idx + 800);
        assert.match(region, /applyGatewayRouting\(\)/, 'LLM rebuild must remain');
        assert.match(region, /applySttGatewayRouting\(\)/, 'STT push must ride the same hook');
    });

    test('the push method must be defined AFTER createSTTProvider (pinned-test anchor safety)', () => {
        const source = read('electron/main.ts');
        const createIdx = source.indexOf('private async createSTTProvider(');
        assert.notStrictEqual(createIdx, -1, 'anchor: private async createSTTProvider( must exist in main.ts');
        assert.ok(
            source.indexOf('public applySttGatewayRouting()') > createIdx,
            'OneCLISttWs.test.mjs anchors on the FIRST isRealtimeWsRoutable() occurrence, which must stay inside createSTTProvider'
        );
    });

    test('createSTTProvider probes coverage before the transport gate and waits (bounded) only before the keyless fallback', () => {
        const source = read('electron/main.ts');
        const start = source.indexOf('private async createSTTProvider(');
        assert.notStrictEqual(start, -1, 'createSTTProvider must be async (bounded coverage wait)');
        const openaiIdx = source.indexOf("sttProvider === 'openai'", start);
        assert.notStrictEqual(openaiIdx, -1, 'openai branch must exist inside createSTTProvider');
        const branch = source.slice(openaiIdx, openaiIdx + 6000);
        const waitIdx = branch.indexOf('awaitCoverage(');
        const gateIdx = branch.indexOf("isProviderRouted('openai')");
        const googleIdx = branch.indexOf('new GoogleSTT(speaker)');
        assert.notStrictEqual(waitIdx, -1, 'openai branch must call awaitCoverage');
        assert.ok(gateIdx !== -1 && waitIdx < gateIdx, 'coverage probe must precede the transport gate');
        assert.ok(googleIdx !== -1 && waitIdx < googleIdx, 'bounded wait must precede the keyless GoogleSTT fallback');
        assert.match(branch, /awaitCoverage\(apiKey \? 0 : STT_GATEWAY_COVERAGE_WAIT_MS\)/, 'keyed constructions must not block (instant probe); only the keyless decision waits the full shared bound');
    });

    test('prewarmSttProviders discards stale builds (post-await slot/epoch guard)', () => {
        const source = read('electron/main.ts');
        const start = source.indexOf('public async prewarmSttProviders(');
        assert.notStrictEqual(start, -1, 'prewarmSttProviders must be async');
        const body = source.slice(start, start + 3500);
        assert.match(body, /const epoch = this\.sttBuildEpoch/, 'must capture the build epoch before awaiting');
        assert.match(body, /if \(!this\.googleSTT && this\.sttBuildEpoch === epoch\) this\.googleSTT = built;/, 'interviewer slot: assign only when still empty and same epoch');
        assert.match(body, /if \(!this\.googleSTT_User && this\.sttBuildEpoch === epoch\) this\.googleSTT_User = built;/, 'user slot: assign only when still empty and same epoch');
    });

    test('createSTTProvider arms the first-connect deferral hook when coverage was unresolved', () => {
        const source = read('electron/main.ts');
        const openaiIdx = source.indexOf("sttProvider === 'openai'", source.indexOf('private async createSTTProvider('));
        const branch = source.slice(openaiIdx, openaiIdx + 6000);
        assert.match(
            branch,
            /gatewayCoverageSettled \? null : \(timeoutMs: number\) => oneCliGw\.awaitCoverage\(timeoutMs\)/,
            'the 4th OpenAIStreamingSTT arg must be the awaitCoverage hook, armed only while unresolved'
        );
    });

    test('deepgram/soniox/elevenlabs streaming STT are untouched (fixture-smoke safety)', () => {
        for (const file of ['electron/audio/DeepgramStreamingSTT.ts', 'electron/audio/SonioxStreamingSTT.ts', 'electron/audio/ElevenLabsStreamingSTT.ts']) {
            assert.doesNotMatch(read(file), /setGatewayTransport|applySttGatewayRouting/);
        }
    });
});

describe('direct-path auth-error breadcrumb (gateway-first diagnostic)', () => {
    test('a 401/invalid-key error on the direct path logs the gateway-first hint', () => {
        const source = read('electron/audio/OpenAIStreamingSTT.ts');
        const idx = source.indexOf("case 'error':");
        assert.notStrictEqual(idx, -1);
        const region = source.slice(idx, idx + 2500);
        assert.match(region, /!this\.gatewayTransport && .*(incorrect api key|401)/i, 'hint must be gated on the DIRECT path');
        assert.match(region, /gateway-first/, 'hint must name the policy');
    });
});
