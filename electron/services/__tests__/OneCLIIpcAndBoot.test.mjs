import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSafeHandle } from './ipcTestUtils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('AppSettings declares the two non-secret OneCLI settings (and no token field)', () => {
  const source = read('electron/services/SettingsManager.ts');
  assert.match(source, /onecliMode\?: 'auto' \| 'on' \| 'off';/);
  assert.match(source, /onecliDashboardUrl\?: string;/);
  // Tokens are secrets; they must never gain a settings field.
  assert.doesNotMatch(source, /onecli.*[Tt]oken/);
});

test('AppState boot restores OneCLI config, wires LLMHelper, and starts fire-and-forget', () => {
  const source = read('electron/main.ts');
  assert.match(source, /llmHelper\.setOneCLIGateway\(/);
  assert.match(source, /OneCLIGatewayService\.getInstance\(\)/);
  assert.match(source, /onStatusChange\(/);
  assert.match(source, /normalizeOneCLIMode\(settingsManager\.get\('onecliMode'\)\)/);
  // start() is fire-and-forget: no await on it in main.ts
  assert.doesNotMatch(source, /await\s+\w*[Oo]neCli\w*\.start\(\)/);
});

test('status changes are broadcast to all windows', () => {
  const source = read('electron/main.ts');
  assert.match(source, /onecli-gateway-status-changed/);
});

test('the three IPC handlers exist and set-config persists + reconfigures the live service', () => {
  const source = read('electron/ipcHandlers.ts');
  for (const channel of ['get-onecli-gateway-config', 'set-onecli-gateway-config', 'get-onecli-gateway-status']) {
    assert.ok(findSafeHandle(source, channel) >= 0, `${channel} handler missing`);
  }
  const start = findSafeHandle(source, 'set-onecli-gateway-config');
  const handler = source.slice(start, start + 1600);
  assert.match(handler, /sm\.set\('onecliMode'/);
  assert.match(handler, /sm\.set\('onecliDashboardUrl'/);
  assert.match(handler, /\.configure\(/);
});

test('preload exposes the four renderer APIs and the renderer type copy matches', () => {
  const preload = read('electron/preload.ts');
  const rendererTypes = read('src/types/electron.d.ts');
  for (const name of ['getOneCLIGatewayConfig', 'setOneCLIGatewayConfig', 'getOneCLIGatewayStatus', 'onOneCLIGatewayStatusChanged']) {
    assert.ok(preload.includes(name), `preload missing ${name}`);
    assert.ok(rendererTypes.includes(name), `src/types/electron.d.ts missing ${name}`);
  }
  assert.match(preload, /ipcRenderer\.invoke\('get-onecli-gateway-status'\)/);
});
