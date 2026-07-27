import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('ProviderCard renders a gateway-managed hint without hiding or overwriting the stored key field', () => {
  const source = read('src/components/settings/ProviderCard.tsx');
  assert.match(source, /gatewayManaged\?: boolean/);
  assert.match(source, /Managed by OneCLI gateway/);
  // The hint must be additive: no conditional that disables/hides the key input.
  assert.doesNotMatch(source, /gatewayManaged\s*\?\s*null/);
  assert.doesNotMatch(source, /disabled=\{[^}]*gatewayManaged/);
});

test('AIProvidersSettings has the OneCLI section with mode select, status line, and live subscription', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  assert.match(source, /OneCLI Credential Gateway/);
  for (const mode of ["'auto'", "'on'", "'off'"]) assert.ok(source.includes(mode));
  assert.match(source, /getOneCLIGatewayStatus/);
  assert.match(source, /onOneCLIGatewayStatusChanged/);
  assert.match(source, /setOneCLIGatewayConfig/);
  // 'on'-mode failure warning surfaces in the UI (optional-chained access).
  assert.match(source, /onecliStatus\?\.warning/);
});

test('the five provider cards receive gatewayManaged from live routing status', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  for (const provider of ['openai', 'claude', 'groq', 'deepseek', 'gemini']) {
    assert.match(source, new RegExp(`onecliRouted\\.includes\\('${provider}'\\)`));
  }
});

test('the placeholder key never flows into any key-save path from the UI', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  assert.doesNotMatch(source, /ApiKey\([^)]*onecli-managed/);
});
