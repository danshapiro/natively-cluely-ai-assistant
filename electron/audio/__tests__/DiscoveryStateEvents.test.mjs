// Static source-assertion test for the discovery-state-changed main -> renderer
// event (Task 3.6, design Section 4/6): the widget pills subscribe to this to
// render Auto ●, CONFIRMING, or the resolved device name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

test('main broadcasts discovery-state-changed', () => {
  assert.match(read('electron/main.ts'), /discovery-state-changed/);
});

test('discovery-state-changed is targeted at meeting surfaces (widget), not settings-only', () => {
  const src = read('electron/main.ts');
  const i = src.indexOf('private emitDiscoveryState');
  assert.notEqual(i, -1, 'emitDiscoveryState method not found');
  const slice = src.slice(i, i + 800);
  assert.match(slice, /sendToMeetingSurfaces\s*\(\s*'discovery-state-changed'/);
});

test('preload exposes an onDiscoveryStateChanged subscription', () => {
  const pre = read('electron/preload.ts');
  assert.match(pre, /onDiscoveryStateChanged/);
  assert.match(pre, /ipcRenderer\.on\('discovery-state-changed'/);
});

test('electron.d.ts types the discovery subscription', () => {
  assert.match(read('src/types/electron.d.ts'), /onDiscoveryStateChanged/);
});
