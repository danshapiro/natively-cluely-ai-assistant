// Static source-assertion test for per-side proven-flag persistence
// (Task 3.9, design docs/designs/audio-device-auto-selection.md Section 5
// "Warning semantics"): "The proven flag is persisted per side alongside the
// preference ... for a follow-default side, 'proven' tracks the side, not a
// single device ID."
//
// Closes two validation-review gaps left by Task 3.8 (commit 420c77e / types
// fix 3a8678a), which added the `proven` concept to
// SystemAudioHealthClassifier but never actually populated it:
//
//   (A) Cross-session loss: wireSystemCapture never passed options.proven,
//       so EVERY meeting start began unproven -- an ordinary quiet first 12s
//       on a pinned/latched device popped the "Audio capture issue" banner.
//       Fix: the renderer persists inputProven/outputProven in localStorage
//       and passes them through startMeeting's metadata.audio at meeting
//       start; main seeds them into the classifier construction.
//   (B) Same-session loss: wireSystemCapture constructs a FRESH classifier
//       on every reconfigure/resume/recovery/default-follow call, resetting
//       proven to false each time. Fix: an AppState-held per-side proven
//       state seeds every construction and is updated on the classifier's
//       own proven transition, so it survives recreation within one meeting.
//
// Mic-side parity (item C) is intentionally NOT asserted here as "gating" --
// see the doc-comment assertion near wireMicCapture's zero-fill detector,
// which asserts the asymmetry is called out as deliberate, deferred work.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

const mainSource = read('electron/main.ts');
const settingsSource = read('src/components/SettingsOverlay.tsx');
const appSource = read('src/App.tsx');
const preloadSource = read('electron/preload.ts');
const dtsSource = read('src/types/electron.d.ts');

function extractMethodBody(source, methodName) {
  const methodRe = new RegExp(`(?:public|private)\\s+(?:async\\s+)?${methodName}\\s*\\([^)]*\\)[^{]*\\{`);
  const match = methodRe.exec(source);
  assert.ok(match, `could not locate ${methodName}`);
  let i = match.index + match[0].length;
  let depth = 1;
  const start = i;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  assert.equal(depth, 0, `unbalanced braces while extracting ${methodName}`);
  return source.slice(start, i - 1);
}

test('per-side proven flag is persisted (base assertion)', () => {
  const combined = settingsSource + mainSource;
  assert.match(combined, /inputProven|outputProven|deviceProven/);
});

// --- (B) Same-session preservation: AppState-held proven state ---

test('AppState holds a per-side proven state field seeded independently of any single classifier instance', () => {
  assert.match(
    mainSource,
    /provenState\s*[:=][\s\S]{0,80}\{\s*mic:\s*false,\s*speaker:\s*false\s*\}/,
    'BUG: expected a per-side (mic/speaker) proven state field on AppState, distinct from any one SystemAudioHealthClassifier instance, so it survives classifier recreation.',
  );
});

test('every SystemAudioHealthClassifier construction site seeds options.proven from the AppState-held state', () => {
  const constructions = [...mainSource.matchAll(/new SystemAudioHealthClassifier\(([^)]*)\)/g)];
  assert.ok(constructions.length >= 1, 'could not find any SystemAudioHealthClassifier construction');
  for (const m of constructions) {
    assert.match(
      m[1],
      /proven:\s*this\.provenState\.speaker/,
      `BUG: SystemAudioHealthClassifier construction "${m[0]}" does not seed options.proven from the persisted/session proven state -- every meeting start (or classifier recreation) begins unproven.`,
    );
  }
});

test('wireSystemCapture updates the AppState proven state when the classifier itself becomes proven (not just at construction)', () => {
  const wireSystemBody = extractMethodBody(mainSource, 'wireSystemCapture');
  const dataListenerIndex = wireSystemBody.indexOf("capture.on('data'");
  assert.ok(dataListenerIndex >= 0, 'could not locate the data listener in wireSystemCapture');
  const dataListenerSlice = wireSystemBody.slice(dataListenerIndex, dataListenerIndex + 1500);
  assert.match(
    dataListenerSlice,
    /systemAudioHealth\.proven/,
    'BUG: the data listener should observe the classifier proven flag transitioning true so the AppState state (and any persistence broadcast) can be updated.',
  );
});

// --- (A) Cross-session persistence: main emits, renderer persists, App.tsx round-trips it back ---

test('main broadcasts a device-proven transition event via sendToSettingsSurfaces', () => {
  assert.match(
    mainSource,
    /sendToSettingsSurfaces\(\s*['"]device-proven['"]/,
    'BUG: expected main to broadcast a device-proven event (mirroring discovery-latched) so the renderer can persist the flag.',
  );
});

test('discovery latch marks that side proven immediately (proven by definition -- it heard sound)', () => {
  const persistBody = extractMethodBody(mainSource, 'persistDiscoveryLatch');
  assert.match(
    persistBody,
    /provenState\[side\]\s*=\s*true|markSideProven\(\s*side\s*\)/,
    'BUG: persistDiscoveryLatch should mark the latched side proven -- design Section 5: "a side is proven when it was latched by discovery ... by definition heard sound."',
  );
});

test('preload exposes onDeviceProven mirroring onDiscoveryLatched', () => {
  assert.match(preloadSource, /onDeviceProven/);
  assert.match(preloadSource, /ipcRenderer\.on\(\s*['"]device-proven['"]/);
  assert.match(dtsSource, /onDeviceProven/);
});

test('renderer subscribes to onDeviceProven and persists inputProven/outputProven in localStorage', () => {
  assert.match(settingsSource, /onDeviceProven/);
  const i = settingsSource.indexOf('onDeviceProven');
  const slice = settingsSource.slice(i, i + 500);
  assert.match(
    slice,
    /localStorage\.setItem\(\s*side === 'mic' \? 'inputProven' : 'outputProven'/,
    'BUG: expected the onDeviceProven handler to persist into inputProven/outputProven localStorage keys, mirroring the existing onDiscoveryLatched -> preferredInputDeviceId/preferredOutputDeviceId pattern.',
  );
});

test('App.tsx reads the persisted proven flags and passes them through startMeeting metadata.audio', () => {
  const i = appSource.indexOf('handleStartMeeting');
  assert.notEqual(i, -1, 'could not locate handleStartMeeting');
  const slice = appSource.slice(i, i + 3000);
  assert.match(slice, /localStorage\.getItem\(\s*['"]inputProven['"]\s*\)/);
  assert.match(slice, /localStorage\.getItem\(\s*['"]outputProven['"]\s*\)/);
  assert.match(slice, /inputProven/);
  assert.match(slice, /outputProven/);
  // Must actually land inside the startMeeting(...) call's audio payload, not
  // just be read and discarded.
  const startCallIndex = slice.indexOf('startMeeting({');
  assert.notEqual(startCallIndex, -1, 'could not locate the startMeeting({ ... }) call');
  const startCallSlice = slice.slice(startCallIndex, startCallIndex + 400);
  assert.match(startCallSlice, /inputProven/);
  assert.match(startCallSlice, /outputProven/);
});

test('main seeds provenState from metadata.audio at meeting start, before reconfiguring audio', () => {
  const startMeetingBody = extractMethodBody(mainSource, 'startMeeting');
  const metaIndex = startMeetingBody.indexOf('metadata?.audio');
  assert.notEqual(metaIndex, -1, 'could not locate the metadata?.audio branch in startMeeting');
  const slice = startMeetingBody.slice(metaIndex, metaIndex + 1200);
  assert.match(slice, /provenState\.mic\s*=/);
  assert.match(slice, /provenState\.speaker\s*=/);
  const reconfigureIndex = slice.indexOf('this.reconfigureAudio(');
  assert.notEqual(reconfigureIndex, -1, 'could not locate reconfigureAudio call in the metadata.audio branch');
  const provenMicIndex = slice.indexOf('provenState.mic');
  assert.ok(
    provenMicIndex >= 0 && provenMicIndex < reconfigureIndex,
    'BUG: provenState must be seeded BEFORE reconfigureAudio runs, so the freshly-constructed classifier picks it up.',
  );
});

// --- Preference-coupling: a manual pick of a NEW concrete device resets proven to false ---

test('preference-coupling: manual device pick resets proven to false for that side when the device actually changed', () => {
  // Renderer side: CustomSelect onChange handlers write the new preference;
  // a change away from the previously-stored device must reset that side's
  // proven flag so a never-heard device has to prove itself again.
  const inputChangeIndex = settingsSource.indexOf("localStorage.setItem('preferredInputDeviceId', id)");
  assert.notEqual(inputChangeIndex, -1, 'could not locate the Input Device onChange handler');
  const inputSlice = settingsSource.slice(Math.max(0, inputChangeIndex - 400), inputChangeIndex + 100);
  assert.match(
    inputSlice,
    /inputProven['"]\s*,\s*['"]false['"]/,
    'BUG: picking a new input device should reset inputProven to false when it differs from the previously-stored preference.',
  );

  const outputChangeIndex = settingsSource.indexOf("localStorage.setItem('preferredOutputDeviceId', id)");
  assert.notEqual(outputChangeIndex, -1, 'could not locate the Output Device onChange handler');
  const outputSlice = settingsSource.slice(Math.max(0, outputChangeIndex - 400), outputChangeIndex + 100);
  assert.match(
    outputSlice,
    /outputProven['"]\s*,\s*['"]false['"]/,
    'BUG: picking a new output device should reset outputProven to false when it differs from the previously-stored preference.',
  );
});

test('preference-coupling: mid-meeting live device swap (setOutputDevice/setInputDevice) resets AppState proven for a changed concrete device', () => {
  const setOutputBody = extractMethodBody(mainSource, 'setOutputDevice');
  assert.match(
    setOutputBody,
    /provenState\.speaker\s*=\s*false/,
    'BUG: setOutputDevice should reset provenState.speaker to false when the newly requested concrete device differs from the previously requested one.',
  );

  const setInputBody = extractMethodBody(mainSource, 'setInputDevice');
  assert.match(
    setInputBody,
    /provenState\.mic\s*=\s*false/,
    'BUG: setInputDevice should reset provenState.mic to false when the newly requested concrete device differs from the previously requested one.',
  );
});

// --- (C) Mic-side parity deliberately deferred ---

test('wireMicCapture documents that proven-gating parity with the system-audio side is deferred', () => {
  const wireMicBody = extractMethodBody(mainSource, 'wireMicCapture');
  const zeroFillIndex = wireMicBody.indexOf('ZEROFILL_OBSERVATION_MS');
  assert.ok(zeroFillIndex >= 0, 'could not locate ZEROFILL_OBSERVATION_MS in wireMicCapture');
  const slice = wireMicBody.slice(Math.max(0, zeroFillIndex - 200), zeroFillIndex + 2000);
  assert.match(
    slice,
    /deferred/i,
    'BUG: expected a doc-comment near the mic zero-fill detector noting proven-gating parity with the system-audio side is deferred (Phase 3 plan / design Section 5), so the asymmetry reads as intentional.',
  );
  assert.match(slice, /Section 5/);
});

test('wireMicCapture still marks the mic side proven on first real sound, for persistence parity', () => {
  const wireMicBody = extractMethodBody(mainSource, 'wireMicCapture');
  const peakIndex = wireMicBody.indexOf('peakToPeak > 100');
  assert.ok(peakIndex >= 0, 'could not locate the mic peak-to-peak check');
  const slice = wireMicBody.slice(peakIndex, peakIndex + 300);
  assert.match(
    slice,
    /provenState\.mic\s*=\s*true|markSideProven\(\s*['"]mic['"]\s*\)/,
    'BUG: the mic side should still mark itself proven on first real sound (for cross-session persistence), even though wireMicCapture does not yet CONSUME the proven flag to gate its own warnings.',
  );
});
