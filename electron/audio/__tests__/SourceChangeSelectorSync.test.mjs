// Regression/static-assertion test for the "widget pills + Settings selectors
// must update on EVERY source-change path, not just discovery" gap (design
// docs/designs/audio-device-auto-selection.md Section 5: "The widget pills
// and the full Settings selectors read/write the same preference keys and
// re-render on the existing device-selection-applied broadcast. One source
// of truth, two views.").
//
// Prior to this fix:
//   - main's `sendToSettingsSurfaces` (which carries device-selection-applied
//     / discovery-latched / device-proven) targeted the Settings window +
//     Launcher window only -- NOT the Overlay window, where IagoInterface.tsx
//     (the widget with the source pills) actually renders (src/App.tsx's
//     `isOverlayWindow` branch). So even a correct broadcast could never
//     reach the pills.
//   - setupMicRecoveryHandler's successful destroy+recreate path never
//     broadcast device-selection-applied at all (unlike its output-side
//     equivalent, which gets this for free via wireSystemCapture's
//     'resolved_device' listener) -- so a mic recovery that silently fell
//     back to the default device left both the widget pill AND Settings
//     showing the stale requested device.
//   - IagoInterface.tsx (the widget) subscribed ONLY to
//     onDiscoveryStateChanged -- never onDeviceSelectionApplied or
//     onDiscoveryLatched -- so DefaultInputWatcher/DefaultOutputWatcher
//     auto-follow and recovery-handler success recreates never updated the
//     pill even once the broadcast reached the right window.
//
// Strategy: main.ts/IagoInterface.tsx are too large/Electron-coupled to
// import in a unit test. Static source assertions instead, mirroring
// RebindMicrophoneCaptureMutex.test.mjs's extractFunctionBody helper.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
const iagoInterfaceSource = readFileSync(
  path.resolve(__dirname, '../../../src/components/IagoInterface.tsx'),
  'utf8',
);

// Extracts the exact `{ ... }` body of a function via brace-depth matching.
// See RebindMicrophoneCaptureMutex.test.mjs for full rationale on why this
// is more robust than a fixed-length slice.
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

// ─── Half 1a: broadcast must reach the Overlay window (the widget) ─────────

test('sendToSettingsSurfaces reaches the Overlay window, where the widget pills (IagoInterface.tsx) render -- not just Settings + Launcher', () => {
  const defStart = mainSource.indexOf('private sendToSettingsSurfaces');
  assert.ok(defStart !== -1, 'sendToSettingsSurfaces must exist');
  const body = extractFunctionBody(mainSource, defStart, '): void {');
  assert.match(
    body,
    /getOverlayWindow\(\)/,
    "BUG: sendToSettingsSurfaces must also send to this.windowHelper.getOverlayWindow() -- device-proven/discovery-latched/device-selection-applied all route through this helper, and the widget's source pills (IagoInterface.tsx) render in the Overlay window, not the Settings or Launcher window. Without this, no source-change broadcast can ever reach the pills.",
  );
});

// ─── Half 1b: mic recovery success path must broadcast ─────────────────────

test('setupMicRecoveryHandler broadcasts device-selection-applied on a successful recreate, mirroring rebindMicrophoneCapture', () => {
  const defStart = mainSource.indexOf('private setupMicRecoveryHandler');
  assert.ok(defStart !== -1, 'setupMicRecoveryHandler must exist');
  const body = extractFunctionBody(mainSource, defStart, '): void {');

  // The fallback flag is set in the createMicrophoneCapture try/catch,
  // BEFORE microphoneCapture.start() -- check the whole function body for it.
  assert.match(
    body,
    /usedFallback\s*=\s*true/,
    'BUG: recovery must track whether createMicrophoneCapture(...) fell back to the default device (mirrors rebindMicrophoneCapture) so the broadcast reports the truth, not the request',
  );

  // Isolate the success branch: after wireMicCapture(...)/start(), before the
  // outer `catch (recoveryErr` block begins.
  const successMatch = /this\.microphoneCapture\.start\(\);([\s\S]*?)\}\s*catch\s*\(\s*recoveryErr/.exec(body);
  assert.ok(successMatch, 'expected a success branch between microphoneCapture.start() and the catch(recoveryErr) block');
  const successBranch = successMatch[1];

  assert.match(
    successBranch,
    /this\.broadcastDeviceSelection\(\{/,
    'BUG: setupMicRecoveryHandler success path never calls broadcastDeviceSelection -- a successful mic recovery recreate is invisible to both the widget pill and Settings',
  );
  assert.match(
    successBranch,
    /kind:\s*'input'/,
    "BUG: the recovery broadcast must report kind:'input' (mic side)",
  );
  assert.match(
    successBranch,
    /fellBack:\s*usedFallback/,
    "BUG: fellBack must reflect the actual fallback outcome, not a hardcoded value (repo incident 51f6d09: never report the requested id as actual when a fallback occurred)",
  );
});

// ─── Half 2: renderer subscribes to ALL source-change signals ──────────────

test('IagoInterface.tsx subscribes to onDeviceSelectionApplied to keep the pills in sync outside active discovery', () => {
  assert.match(
    iagoInterfaceSource,
    /window\.electronAPI\?\.onDeviceSelectionApplied\?\.\(/,
    'BUG: IagoInterface.tsx (the widget) never subscribes to onDeviceSelectionApplied -- so DefaultInputWatcher/DefaultOutputWatcher auto-follow and recovery-handler success recreates never update the pill, even though Settings already reflects them',
  );
});

test('IagoInterface.tsx subscribes to onDiscoveryLatched (for the auto/"default" sentinel, e.g. the stale-pinned revert path)', () => {
  assert.match(
    iagoInterfaceSource,
    /window\.electronAPI\?\.onDiscoveryLatched\?\.\(/,
    'BUG: IagoInterface.tsx never subscribes to onDiscoveryLatched -- revertStalePinnedDeviceToAuto only broadcasts discovery-latched (no device-selection-applied), so the pill has no direct path back to Auto for that flow',
  );
});

test('the onDeviceSelectionApplied pill handler guards on the raw discovery phase so it cannot clobber an in-progress ARMED/CONFIRMING/HANDOFF pill', () => {
  const idx = iagoInterfaceSource.indexOf('onDeviceSelectionApplied?.(');
  assert.ok(idx !== -1, 'onDeviceSelectionApplied subscription must exist (see previous test)');
  // The handler body should reference the existing raw-phase refs
  // (micDiscoveryPhaseRef/speakerDiscoveryPhaseRef) already used by the
  // onAudioCaptureFailed ARMED-suppression gate, so discovery-state-changed
  // stays authoritative WHILE a side is actively discovering.
  const nearby = iagoInterfaceSource.slice(idx, idx + 1800);
  assert.match(
    nearby,
    /(micDiscoveryPhaseRef|speakerDiscoveryPhaseRef)/,
    'BUG: onDeviceSelectionApplied handler must consult the raw discovery-phase ref for the affected side before updating the pill, or a mid-discovery broadcast (e.g. a stray recovery event) will clobber the ARMED/CONFIRMING/HANDOFF pulsing-dot display',
  );
  assert.match(
    nearby,
    /ARMED|CONFIRMING|HANDOFF/,
    'BUG: onDeviceSelectionApplied handler must explicitly check for the in-progress discovery phases before applying the update',
  );
});

// ─── Also (from spec review): coordinator's global recovery-mutex dep ──────

test('the audio discovery coordinator wiring treats mic recovery as a global recovery-in-progress signal (isRecoveryInProgress includes _micRecoveryInProgress)', () => {
  const idx = mainSource.indexOf('isRecoveryInProgress:');
  assert.ok(idx !== -1, 'isRecoveryInProgress dependency must be wired into the AudioDiscoveryCoordinator');
  const line = mainSource.slice(idx, mainSource.indexOf('\n', idx));
  assert.match(
    line,
    /_micRecoveryInProgress/,
    'BUG: isRecoveryInProgress must OR in this._micRecoveryInProgress -- otherwise a confirmTimeout/winnerFailed dispatch is never deferred while mic recovery is mid-flight',
  );
});
