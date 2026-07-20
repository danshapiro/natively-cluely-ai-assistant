// Regression/static-assertion test for the "set-input-device" live mic-rebind
// wiring introduced in Phase 3 (audio-device-auto-selection, Section 6).
//
// Output-device rebind already live-applies mid-meeting via
// `set-output-device` -> AppState.setOutputDevice -> rebindSystemAudioCapture.
// The mic side had no equivalent: a mid-meeting input-device change only
// updated localStorage and took effect on the NEXT meeting. This test pins
// the mirrored IPC + preload + type wiring so that gap can't silently
// reopen.
//
// Strategy: main.ts / ipcHandlers.ts / preload.ts are too large to safely
// import in a unit test (they boot Electron, register IPC handlers, spawn
// native modules). Static source assertions instead, mirroring the existing
// set-output-device tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

test('set-input-device IPC handler exists and mirrors set-output-device', () => {
  const ipc = read('electron/ipcHandlers.ts');
  assert.match(ipc, /safeHandle\('set-input-device'/);
  assert.match(ipc, /safeHandle\('set-output-device'/); // still present
});

test('preload exposes setInputDevice', () => {
  const pre = read('electron/preload.ts');
  assert.match(pre, /setInputDevice:\s*\(deviceId/);
  assert.match(pre, /ipcRenderer\.invoke\('set-input-device'/);
});

test('electron.d.ts types setInputDevice', () => {
  const dts = read('src/types/electron.d.ts');
  assert.match(dts, /setInputDevice:\s*\(deviceId: string \| null\) => Promise/);
});
