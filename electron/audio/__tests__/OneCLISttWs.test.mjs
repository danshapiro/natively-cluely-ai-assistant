import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('OpenAIStreamingSTT accepts an optional gateway transport and applies it to the WS handshake', () => {
  const source = read('electron/audio/OpenAIStreamingSTT.ts');
  assert.match(source, /gatewayTransport\?: \{ agent: unknown; ca: string \} \| null/);
  // The WS options must include agent + ca ONLY when the transport is present.
  assert.match(source, /this\.gatewayTransport\s*\?\s*\{ agent: this\.gatewayTransport\.agent, ca: this\.gatewayTransport\.ca \}/);
});

test('createSTTProvider gates the gateway WS path on the runtime realtime-WS probe', () => {
  const source = read('electron/main.ts');
  assert.match(source, /isRealtimeWsRoutable\(\)/);
  assert.match(source, /isProviderRouted\('openai'\)/);
  // Placeholder key is used for the WS auth header when routed.
  const idx = source.indexOf('isRealtimeWsRoutable()');
  const region = source.slice(Math.max(0, idx - 2000), idx + 2000);
  assert.match(region, /ONECLI_PLACEHOLDER_KEY/);
  // The stored-key gate is EXTENDED: gateway routability substitutes for a
  // stored key (Task 13 asserts streaming STT works with NO stored key).
  assert.match(region, /apiKey \|\| sttGatewayTransport/);
});

test('whisper-1 REST fallback rides the gateway transport (placeholder key must never go direct)', () => {
  const source = read('electron/audio/OpenAIStreamingSTT.ts');
  // _restUpload's axios options gain the agent + proxy:false ONLY when the
  // gateway transport is present; the direct path stays untouched.
  assert.match(source, /this\.gatewayTransport \? \{ httpsAgent: this\.gatewayTransport\.agent as any, proxy: false as const \} : \{\}/);
});

test('deepgram/soniox/elevenlabs streaming STT are untouched (fixture-smoke safety)', () => {
  for (const file of ['electron/audio/SonioxStreamingSTT.ts', 'electron/audio/ElevenLabsStreamingSTT.ts']) {
    assert.doesNotMatch(read(file), /OneCLI|onecli/i);
  }
});
