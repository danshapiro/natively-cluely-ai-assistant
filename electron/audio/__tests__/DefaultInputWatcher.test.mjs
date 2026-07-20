// Regression/static-assertion test for DefaultInputWatcher -- the mic-side
// mirror of the existing DefaultOutputWatcher (docs/designs/audio-device-
// auto-selection.md Section 6). When the mic is latched to follow-default
// ('default' sentinel), this watcher follows OS default-input-route changes
// mid-session and live-rebinds via rebindMicrophoneCapture, so a Bluetooth-
// headset swap re-routes the mic automatically just as it already does for
// output. It must be inert when the mic is pinned to a concrete device.
//
// Strategy: main.ts is a 6000+ line module that cannot be safely imported in
// a unit test (it boots Electron, registers IPC handlers, spawns native
// modules). Static source assertions instead, mirroring
// DefaultOutputWatcherShutdown.test.mjs / BeforeQuitShutdownRace.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

test('DefaultInputWatcher start/stop exist, mirroring DefaultOutputWatcher', () => {
  assert.match(src, /startDefaultInputWatcher\s*\(/);
  assert.match(src, /stopDefaultInputWatcher(ForShutdown)?\s*\(/);
  assert.match(src, /startDefaultOutputWatcher\s*\(/); // still present
});

test('DefaultInputWatcher rebinds the mic on default-input route change', () => {
  const i = src.indexOf('startDefaultInputWatcher');
  const slice = src.slice(i, i + 2000);
  assert.match(slice, /rebindMicrophoneCapture/);
});

test('DefaultInputWatcher only follows when mic is in follow-default mode', () => {
  // NOTE: a loose /default|follow/i match here is tautological -- the anchor
  // string 'startDefaultInputWatcher' itself contains "Default", so the
  // assertion would be satisfied at position 0 even if the pinned-device
  // gate were deleted entirely. Assert on the actual gate line instead: the
  // watcher's setInterval callback must bail out early when the user (or
  // discovery) has pinned a specific input device, mirroring the output
  // watcher's `if (this._lastRequestedOutputDeviceId) return;` guard.
  const i = src.indexOf('startDefaultInputWatcher');
  const slice = src.slice(i, i + 2000);
  assert.match(slice, /if\s*\(\s*this\._lastRequestedInputDeviceId\s*\)\s*return;/);
});

test('stopDefaultInputWatcherForShutdown is wired into the before-quit handler, mirroring stopDefaultOutputWatcherForShutdown', () => {
  const startRe = /app\.on\(\s*["']before-quit["']\s*,\s*\(([^)]*)\)\s*=>\s*\{/;
  const startMatch = startRe.exec(src);
  assert.ok(startMatch, 'could not locate app.on("before-quit", ...) handler');
  const openIdx = src.indexOf('{', startMatch.index + startMatch[0].length - 1);
  let depth = 0;
  let i = openIdx;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  const body = src.slice(openIdx + 1, i);
  assert.match(
    body,
    /stopDefaultInputWatcher(ForShutdown)?\s*\??\.?\s*\(/,
    'BUG: before-quit handler must cancel the DefaultInputWatcher interval, mirroring stopDefaultOutputWatcherForShutdown.',
  );
});
