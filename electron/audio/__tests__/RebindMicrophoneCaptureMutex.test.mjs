// Regression/static-assertion test for the missing live mic-rebind path
// (docs/designs/audio-device-auto-selection.md Section 6): output already
// live-rebinds mid-meeting via rebindSystemAudioCapture; the mic side had no
// equivalent. This pins rebindMicrophoneCapture + setInputDevice and their
// participation in the existing teardown mutex discipline
// (_systemAudioRecoveryInProgress / a default-input-switch-in-progress flag)
// so a future refactor can't silently drop the guard and reintroduce the
// orphaned-stream race that rebindSystemAudioCapture was built to avoid.
//
// Strategy: main.ts is a 6000+ line module that cannot be safely imported in
// a unit test (it boots Electron, registers IPC handlers, spawns native
// modules). Static source assertions instead, mirroring
// BeforeQuitShutdownRace.test.mjs / DefaultOutputWatcherShutdown.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

test('rebindMicrophoneCapture exists and mirrors rebindSystemAudioCapture', () => {
  assert.match(mainSource, /private\s+async\s+rebindMicrophoneCapture\s*\(/);
  assert.match(mainSource, /private\s+async\s+rebindSystemAudioCapture\s*\(/); // still present
});

test('rebindMicrophoneCapture honors the teardown mutex discipline', () => {
  const start = mainSource.indexOf('rebindMicrophoneCapture');
  const slice = mainSource.slice(start, start + 2500);
  assert.match(slice, /_systemAudioRecoveryInProgress|_defaultOutputSwitchInProgress|_defaultInputSwitchInProgress/);
});

test('setInputDevice is a public entry point', () => {
  assert.match(mainSource, /public\s+async\s+setInputDevice\s*\(/);
});
