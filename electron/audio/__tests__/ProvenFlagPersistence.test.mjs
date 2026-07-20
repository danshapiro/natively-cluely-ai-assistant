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

test('discovery latch marks that side proven immediately (proven by definition -- it heard sound), via the shared markSideProven helper', () => {
  const persistBody = extractMethodBody(mainSource, 'persistDiscoveryLatch');
  // Fix iteration 1 (Issue 2, review of commit 5ab56d3): this used to inline
  // `this.provenState[side] = true;` + its own sendToSettingsSurfaces call,
  // duplicating markSideProven's body and bypassing its idempotency guard
  // (a redundant device-proven broadcast on re-latch). Require the shared
  // helper call only -- no more inline reimplementation.
  assert.match(
    persistBody,
    /markSideProven\(\s*side\s*\)/,
    'BUG: persistDiscoveryLatch should mark the latched side proven by calling this.markSideProven(side) -- design Section 5: "a side is proven when it was latched by discovery ... by definition heard sound." Do not reimplement markSideProven\'s body inline.',
  );
  assert.doesNotMatch(
    persistBody,
    /provenState\[side\]\s*=\s*true/,
    'BUG: persistDiscoveryLatch should delegate to markSideProven(side) instead of inlining `this.provenState[side] = true` -- the inline form bypasses markSideProven\'s idempotency guard and duplicates its broadcast.',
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

// --- Fix iteration 1 (review of commit 5ab56d3) ---
//
// ISSUE 1: setOutputDevice's proven-reset could silently self-undo when the
// live rebind bails: it reset provenState.speaker=false unconditionally
// *before* attempting rebindSystemAudioCapture, which can bail (mutex
// in-flight, quitting, stale generation) WITHOUT touching the running
// capture. wireSystemCapture's data handler re-checked
// systemAudioHealth.proven on EVERY chunk with no one-shot guard, so the
// OLD (still-running, already-proven) classifier would immediately
// re-latch provenState.speaker back to true and re-broadcast
// device-proven -- persisted by the renderer against the NEWLY-selected,
// never-actually-opened device. Fixed two ways (defense in depth):
//   (a) a one-shot false->true transition guard in wireSystemCapture's data
//       handler, mirroring wireMicCapture's zerofillLatched pattern;
//   (b) setOutputDevice/setInputDevice no longer commit the provenState
//       reset themselves before the rebind -- they pass the intent through,
//       and rebindSystemAudioCapture/rebindMicrophoneCapture commit it only
//       once past their last bail point (so a bailed rebind never touches
//       provenState.speaker/mic, and the reset still lands before the fresh
//       capture/classifier is constructed, so genuine new devices are
//       correctly seeded unproven).

test('wireSystemCapture guards markSideProven(\'speaker\') with a one-shot false->true transition flag, mirroring wireMicCapture\'s zerofillLatched pattern', () => {
  const wireSystemBody = extractMethodBody(mainSource, 'wireSystemCapture');
  const dataListenerIndex = wireSystemBody.indexOf("capture.on('data'");
  assert.ok(dataListenerIndex >= 0, 'could not locate the data listener in wireSystemCapture');
  const dataListenerSlice = wireSystemBody.slice(dataListenerIndex, dataListenerIndex + 1500);

  // A one-shot flag must be declared once per wireSystemCapture invocation
  // (outside/before the data listener), not re-initialized every chunk.
  const flagDeclMatch = wireSystemBody.slice(0, dataListenerIndex).match(/let\s+(\w*[Pp]roven\w*)\s*=\s*false;/);
  assert.ok(
    flagDeclMatch,
    'BUG: expected a one-shot proven-transition flag declared before the data listener (e.g. `let speakerProvenMarked = false;`), so it survives across chunks for this capture instance -- mirrors wireMicCapture\'s zerofillLatched.',
  );
  const flagName = flagDeclMatch[1];

  // The markSideProven('speaker') call must be gated on BOTH the flag being
  // false AND systemAudioHealth.proven being true (the transition), and must
  // set the flag before/along with marking -- never fire unconditionally
  // just because systemAudioHealth.proven is already (still) true.
  assert.match(
    dataListenerSlice,
    new RegExp(`if\\s*\\(\\s*!${flagName}\\s*&&\\s*systemAudioHealth\\.proven\\s*\\)\\s*\\{[\\s\\S]{0,200}${flagName}\\s*=\\s*true;[\\s\\S]{0,200}markSideProven\\(\\s*['"]speaker['"]\\s*\\)`),
    'BUG: markSideProven(\'speaker\') must only fire on the false->true TRANSITION (one-shot guard) -- otherwise a bailed rebind that reset provenState.speaker=false gets immediately re-latched true by the OLD (still-running) capture/classifier on its very next chunk.',
  );
  assert.doesNotMatch(
    dataListenerSlice,
    /if\s*\(\s*systemAudioHealth\.proven\s*\)\s*this\.markSideProven\(\s*['"]speaker['"]\s*\)/,
    'BUG: found the unguarded pre-fix form `if (systemAudioHealth.proven) this.markSideProven(\'speaker\')` -- this re-fires on every chunk once proven, with no one-shot transition guard.',
  );
});

test("rebindSystemAudioCapture (not setOutputDevice) commits the provenState.speaker reset, only once past its last bail point, and before the fresh capture/classifier is constructed", () => {
  const rebindBody = extractMethodBody(mainSource, 'rebindSystemAudioCapture');
  const freshIndex = rebindBody.indexOf('createSystemAudioCapture(targetDeviceId)');
  assert.ok(freshIndex >= 0, 'could not locate fresh SystemAudioCapture construction in rebindSystemAudioCapture');

  const resetIndex = rebindBody.search(/provenState\.speaker\s*=\s*false/);
  assert.ok(
    resetIndex >= 0,
    "BUG: rebindSystemAudioCapture should own committing the provenState.speaker reset (gated on an opts flag), so a bailed rebind never applies it and leaves the old, still-proven capture's state intact.",
  );
  assert.ok(
    resetIndex < freshIndex,
    'BUG: the provenState.speaker reset must happen BEFORE the fresh capture is created -- wireSystemCapture (called right after) seeds the new classifier from this.provenState.speaker, so resetting any later would wrongly seed a genuinely new device as already-proven.',
  );

  const between = rebindBody.slice(resetIndex, freshIndex);
  assert.doesNotMatch(
    between,
    /return\s*['"]bailed['"]/,
    "BUG: a 'bailed' return path exists between the provenState.speaker reset and fresh capture creation -- the reset would commit even on a bailed rebind.",
  );

  const setOutputBody = extractMethodBody(mainSource, 'setOutputDevice');
  const rebindCallIndex = setOutputBody.indexOf('this.rebindSystemAudioCapture(');
  assert.ok(rebindCallIndex >= 0, 'could not locate the rebindSystemAudioCapture call in setOutputDevice');
  assert.match(
    setOutputBody.slice(rebindCallIndex, rebindCallIndex + 250),
    /resetProvenOnRebind\s*:/,
    'BUG: setOutputDevice should pass the new-device intent through to rebindSystemAudioCapture (e.g. resetProvenOnRebind), instead of committing provenState.speaker=false itself before the rebind.',
  );
  // The OLD (buggy) shape committed the reset unconditionally right before
  // recording the requested device id -- assert that shape is gone from
  // the code that precedes the live-rebind call (an early reset in the
  // "no meeting active" early-return branch, which has no capture to bail
  // from, is fine and intentionally left out of this slice).
  const earlyReturnEnd = setOutputBody.indexOf('return;');
  assert.ok(earlyReturnEnd >= 0, 'could not locate the no-meeting-active early return in setOutputDevice');
  const liveMeetingBranch = setOutputBody.slice(earlyReturnEnd, rebindCallIndex);
  assert.doesNotMatch(
    liveMeetingBranch,
    /provenState\.speaker\s*=\s*false/,
    'BUG: setOutputDevice must not unconditionally commit provenState.speaker=false on the live-meeting path before attempting the rebind -- pass the intent through to rebindSystemAudioCapture instead, which only commits it once the rebind is guaranteed to proceed.',
  );
});

test("rebindMicrophoneCapture (not setInputDevice) commits the provenState.mic reset, only once past its last bail point", () => {
  const rebindBody = extractMethodBody(mainSource, 'rebindMicrophoneCapture');
  const lastBailIndex = rebindBody.lastIndexOf("return 'bailed'");
  assert.ok(lastBailIndex >= 0, 'could not locate a bailed return in rebindMicrophoneCapture');

  const resetIndex = rebindBody.search(/provenState\.mic\s*=\s*false/);
  assert.ok(
    resetIndex >= 0,
    "BUG: rebindMicrophoneCapture should own committing the provenState.mic reset (gated on an opts flag), mirroring rebindSystemAudioCapture.",
  );
  assert.ok(
    resetIndex > lastBailIndex,
    'BUG: the provenState.mic reset must happen AFTER the last possible bailed return, so a bailed rebind never applies it.',
  );

  const setInputBody = extractMethodBody(mainSource, 'setInputDevice');
  const rebindCallIndex = setInputBody.indexOf('this.rebindMicrophoneCapture(');
  assert.ok(rebindCallIndex >= 0, 'could not locate the rebindMicrophoneCapture call in setInputDevice');
  assert.match(
    setInputBody.slice(rebindCallIndex, rebindCallIndex + 250),
    /resetProvenOnRebind\s*:/,
    'BUG: setInputDevice should pass the new-device intent through to rebindMicrophoneCapture (e.g. resetProvenOnRebind), instead of committing provenState.mic=false itself before the rebind.',
  );
  // Mirror of the setOutputDevice check above: the no-meeting-active
  // early-return branch legitimately resets immediately (no capture to bail
  // from) -- only the code between that branch and the live rebind call
  // must NOT contain the unconditional reset.
  const earlyReturnEnd = setInputBody.indexOf('return;');
  assert.ok(earlyReturnEnd >= 0, 'could not locate the no-meeting-active early return in setInputDevice');
  const liveMeetingBranch = setInputBody.slice(earlyReturnEnd, rebindCallIndex);
  assert.doesNotMatch(
    liveMeetingBranch,
    /provenState\.mic\s*=\s*false/,
    'BUG: setInputDevice must not unconditionally commit provenState.mic=false on the live-meeting path before attempting the rebind -- pass the intent through to rebindMicrophoneCapture instead.',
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
