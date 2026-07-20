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

// Extracts the exact `{ ... }` body of a function via brace-depth matching,
// starting the search for the opening brace from `defStart` and anchoring on
// `bodyOpenMarker` (the text immediately preceding the function's own opening
// brace, e.g. '): void {' or '): Promise<void> {'). This is deliberately
// precise rather than a fixed-length char slice: rebindMicrophoneCapture's
// signature contains a `{ logPrefix: string }` parameter-type brace before
// its real body opens, and setupMicRecoveryHandler's declaration is followed
// a few lines later by the unrelated `_defaultInputSwitchInProgress` FIELD
// declaration (outside the function) -- a generous fixed-length slice would
// wander far enough to swallow that field and make the assertion below pass
// even if the guard were deleted from inside the function body.
function extractFunctionBody(src, defStart, bodyOpenMarker) {
  const openIdx = src.indexOf(bodyOpenMarker, defStart) + bodyOpenMarker.length - 1;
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
  return src.slice(openIdx, i + 1);
}

test('rebindMicrophoneCapture defers to the mic-recovery mutex (_micRecoveryInProgress), mirroring rebindSystemAudioCapture\'s _systemAudioRecoveryInProgress guard', () => {
  const defStart = mainSource.indexOf('private async rebindMicrophoneCapture');
  const body = extractFunctionBody(mainSource, defStart, "): Promise<'rebound' | 'bailed' | 'fell-back'> {");
  assert.match(body, /_micRecoveryInProgress/);
});

test('setupMicRecoveryHandler defers to the default-input-switch mutex (_defaultInputSwitchInProgress), mirroring setupAudioRecoveryHandler\'s _defaultOutputSwitchInProgress guard', () => {
  const defStart = mainSource.indexOf('private setupMicRecoveryHandler');
  const body = extractFunctionBody(mainSource, defStart, '): void {');
  assert.match(body, /_defaultInputSwitchInProgress/);
});

test('setInputDevice is a public entry point', () => {
  assert.match(mainSource, /public\s+async\s+setInputDevice\s*\(/);
});

test('rebindMicrophoneCapture reports fellBack accurately when the target device fails to initialize', () => {
  // BUG (pre-fix): the catch branch that falls back to createMicrophoneCapture()
  // (default device) fell through to a single broadcastDeviceSelection call
  // hardcoded to `actual: targetDeviceId || 'default', fellBack: false` --
  // reporting the REQUESTED id as the actual device even when construction
  // of that device threw and the default was used instead. Mirrors
  // reconfigureAudio's correct per-branch broadcast (success: fellBack:false;
  // catch: fellBack:true, actual:'default').
  const defStart = mainSource.indexOf('private async rebindMicrophoneCapture');
  const body = extractFunctionBody(mainSource, defStart, "): Promise<'rebound' | 'bailed' | 'fell-back'> {");

  const catchMatch = /createMicrophoneCapture\(targetDeviceId\);\s*\}\s*catch\s*\(\s*err\s*\)\s*\{([\s\S]*?)\n(\s*)\}/.exec(body);
  assert.ok(catchMatch, 'expected a catch block around createMicrophoneCapture(targetDeviceId)');
  assert.match(
    catchMatch[1],
    /\busedFallback\s*=\s*true\b/,
    'BUG: catch branch must record that the fallback device was used, so the broadcast below can report it accurately',
  );

  assert.match(
    body,
    /actual:\s*usedFallback\s*\?\s*'default'\s*:\s*\(?targetDeviceId\s*\|\|\s*'default'\)?,/,
    "BUG: 'actual' must reflect usedFallback, not unconditionally echo targetDeviceId",
  );
  assert.match(
    body,
    /fellBack:\s*usedFallback,/,
    'BUG: fellBack must reflect whether the catch/fallback branch ran, not a hardcoded false',
  );
});
