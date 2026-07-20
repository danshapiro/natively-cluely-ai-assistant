// Regression coverage for the output-device picker fix (2026-07-17 incident):
// the output picker pinned a WASAPI/CoreAudio endpoint id forever because
// (a) the native device list never offered a "follow system default" entry,
// (b) the Settings picker mislabeled every output device as an input device
// via a hardcoded `kind: 'audioinput'`, and (c) a stale pinned device
// silently disabled DefaultOutputWatcher's follow-the-OS-default behavior
// with no escalation path when the capture then produced zero chunks for
// the rest of the meeting.
//
// These are static source checks (following the LocalWhisperWaitForDrain.
// test.mjs precedent) rather than executed-behavior tests because:
//   - main.ts's AppState is a large, side-effect-heavy class not easily
//     instantiated in isolation (Electron app singletons, native module
//     loading, window management).
//   - The Rust changes (native-module/src/speaker/{windows,sck}.rs) cannot
//     be compiled or executed in this (WSL/Linux) environment at all --
//     windows.rs is cfg-gated to target_os = "windows" and sck.rs to
//     target_os = "macos". Source-level assertions are the only verification
//     available until the Windows build runs.
//
// Run via: node --test electron/audio/__tests__/OutputDevicePicker.test.mjs
// (no build:electron required -- these read .ts/.rs source directly, not
// the compiled dist-electron output.)

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readSource(relPath) {
    const resolved = path.resolve(__dirname, relPath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`Source file not found: ${resolved}`);
    }
    return fs.readFileSync(resolved, 'utf8');
}

// Brace-matched extraction, mirroring the pattern SystemAudioDeviceTruth.
// test.mjs established (Task 3.10 fix iteration 1, commit 5166935) for
// exactly this fragility class: a fixed-size char slice from an anchor
// silently goes stale as soon as an unrelated comment grows between the
// anchor and the assertion target. Fix iteration 1 (Task 3.11 review of
// commit 723bfb7) hit this again -- the onChange block's fixed 2800-char
// window no longer reached window.electronAPI?.setOutputDevice?.(id) once
// the id==='auto' guard and its explanatory comment were added (actual
// distance from the `label="Output Device"` anchor grew to ~3215 chars).
// `fromIdx` should point at (or before) the block's own opening brace --
// depth-matching runs from the first `{` at/after fromIdx to its balanced
// close, so the returned slice can never be truncated by content growth
// inside the block, only by content growth *before* fromIdx (which the
// caller controls by anchoring on a marker immediately preceding the brace).
function extractBraceBlock(source, fromIdx) {
    const braceStart = source.indexOf('{', fromIdx);
    let depth = 0;
    let end = braceStart;
    for (let idx = braceStart; idx < source.length; idx++) {
        if (source[idx] === '{') depth++;
        else if (source[idx] === '}') {
            depth--;
            if (depth === 0) {
                end = idx;
                break;
            }
        }
    }
    return source.slice(fromIdx, end + 1);
}

describe('main.ts: DefaultOutputWatcher default-following gate (static source check)', () => {
    const mainSource = readSource('../../main.ts');

    test('normalizeDeviceId treats null/empty/"default" as "no preference" (undefined)', () => {
        assert.match(
            mainSource,
            /private normalizeDeviceId\(id: string \| null \| undefined\): string \| undefined \{\s*if \(!id\) return undefined;\s*const trimmed = id\.trim\(\);\s*if \(!trimmed\) return undefined;\s*if \(trimmed\.toLowerCase\(\) === 'default'\) return undefined;\s*return trimmed;\s*\}/,
            'normalizeDeviceId must map the literal "default" sentinel (case-insensitive) to undefined, ' +
            'not just null/empty -- otherwise the DefaultOutputWatcher gate below sees a truthy string ' +
            'and never re-arms even when the user picked "System Default".'
        );
    });

    test('DefaultOutputWatcher only polls when no explicit device was requested', () => {
        assert.match(
            mainSource,
            /if \(this\._lastRequestedOutputDeviceId\) return;/,
            'the watcher must gate on _lastRequestedOutputDeviceId being falsy -- since normalizeDeviceId ' +
            'maps "default" to undefined, selecting "System Default" keeps this gate open and the watcher active.'
        );
    });

    test('reconfigureAudio and setOutputDevice both route through normalizeDeviceId before setting _lastRequestedOutputDeviceId', () => {
        // reconfigureAudio's wantedOutput is `let`, not `const`, as of the
        // stale-device-id validation fix: it may be reassigned to `undefined`
        // when the persisted id isn't found in the live enumeration (see
        // SystemAudioDeviceTruth.test.mjs's VALIDATE suite).
        assert.match(mainSource, /let wantedOutput = this\.normalizeDeviceId\(outputDeviceId\);/);
        assert.match(mainSource, /const wantedOutput = this\.normalizeDeviceId\(deviceId\);/);
    });
});

describe('main.ts: rebindSystemAudioCapture shared device-swap core (static source check)', () => {
    const mainSource = readSource('../../main.ts');

    test('rebindSystemAudioCapture exists and accepts a target device id plus broadcast options', () => {
        // Fix iteration 1 (Task 3.9 review of commit 5ab56d3, Issue 1): opts
        // grew an optional resetProvenOnRebind flag so setOutputDevice can pass
        // its proven-reset intent through instead of committing it itself
        // before the rebind is known to succeed (see ProvenFlagPersistence.
        // test.mjs's matching assertions).
        assert.match(
            mainSource,
            /private async rebindSystemAudioCapture\(\s*targetDeviceId: string \| undefined,\s*opts: \{ logPrefix: string; broadcastReason: string; resetProvenOnRebind\?: boolean \},\s*\): Promise<'rebound' \| 'bailed'>/,
        );
    });

    test('handleDefaultOutputChanged delegates to rebindSystemAudioCapture with undefined (follow default)', () => {
        assert.match(
            mainSource,
            /private async handleDefaultOutputChanged\(\): Promise<void> \{\s*await this\.rebindSystemAudioCapture\(undefined, \{\s*logPrefix: '\[DefaultOutputWatcher\]',\s*broadcastReason: 'output-route-changed',\s*\}\);\s*\}/,
        );
    });

    test('setOutputDevice is public, normalizes the id, and delegates to rebindSystemAudioCapture when a meeting is active', () => {
        const setOutputDeviceIdx = mainSource.indexOf('public async setOutputDevice(');
        assert.ok(setOutputDeviceIdx >= 0, 'setOutputDevice must be a public method (called from ipcHandlers.ts)');

        const body = mainSource.slice(setOutputDeviceIdx, setOutputDeviceIdx + 2000);
        assert.match(body, /this\._lastRequestedOutputDeviceId = wantedOutput;/);
        assert.match(body, /if \(!this\.isMeetingActive\) \{/, 'must handle the no-meeting-active case (remember for next start)');
        // Fix iteration 1 (Task 3.9 review of commit 5ab56d3, Issue 1): the
        // proven-reset intent is now passed through as resetProvenOnRebind
        // (computed from isNewOutputDevice) rather than setOutputDevice
        // committing provenState.speaker itself before the rebind -- see
        // rebindSystemAudioCapture's matching comment and
        // ProvenFlagPersistence.test.mjs for why.
        assert.match(
            body,
            /await this\.rebindSystemAudioCapture\(wantedOutput, \{\s*logPrefix: '\[SetOutputDevice\]',\s*broadcastReason: 'output-device-changed',\s*resetProvenOnRebind: isNewOutputDevice,\s*\}\);/,
            'must live-rebind through the same shared core the route-change watcher uses',
        );
    });

    test('createSystemAudioCapture is invoked with the caller-supplied targetDeviceId, not a hardcoded value', () => {
        const helperIdx = mainSource.indexOf('private async rebindSystemAudioCapture(');
        assert.ok(helperIdx >= 0);
        const helperBody = mainSource.slice(helperIdx, helperIdx + 4500);
        assert.match(helperBody, /const fresh = createSystemAudioCapture\(targetDeviceId\);/);
    });
});

describe('main.ts: zero-chunk escalation wiring (static source check)', () => {
    const mainSource = readSource('../../main.ts');

    test('handleSystemAudioHealthDecision reacts to the classifier\'s no-chunks-ever-received warn-user decision', () => {
        assert.match(
            mainSource,
            /decision\.type === 'warn-user' && decision\.reason === 'no-chunks-ever-received'/,
        );
    });

    test('the escalation branch synthesizes a capture error to trigger the existing capped\\/mutexed recovery path', () => {
        const idx = mainSource.indexOf("decision.reason === 'no-chunks-ever-received'");
        assert.ok(idx >= 0);
        const branch = mainSource.slice(idx, idx + 900);
        assert.match(
            branch,
            /capture\.emit\('error', new Error\(decision\.message\)\);/,
            'must mirror the mid-session heartbeat\'s synthetic-error pattern so recovery is capped/mutexed, not reimplemented',
        );
        assert.match(branch, /this\.sendAudioCaptureFailed\(/, 'must surface a user-facing failure alongside triggering recovery');
    });
});

describe('ipcHandlers.ts: set-output-device IPC wiring (static source check)', () => {
    const ipcSource = readSource('../../ipcHandlers.ts');

    test('set-output-device handler exists and delegates to appState.setOutputDevice', () => {
        assert.match(
            ipcSource,
            /safeHandle\('set-output-device', async \(_, deviceId\?: string \| null\) => \{\s*await appState\.setOutputDevice\(deviceId\);\s*return \{ success: true \};\s*\}\);/,
        );
    });
});

describe('preload.ts: setOutputDevice exposed on electronAPI (static source check)', () => {
    const preloadSource = readSource('../../preload.ts');

    test('setOutputDevice invokes the set-output-device IPC channel', () => {
        assert.match(
            preloadSource,
            /setOutputDevice: \(deviceId: string \| null\) => ipcRenderer\.invoke\('set-output-device', deviceId\),/,
        );
    });
});

describe('SettingsOverlay.tsx: output-device kind fix and stale-pin migration (static source check)', () => {
    const settingsSource = readSource('../../../src/components/SettingsOverlay.tsx');

    test('formatDevices takes an explicit kind parameter instead of hardcoding audioinput for both lists', () => {
        assert.match(
            settingsSource,
            /const formatDevices = \(devs: any\[\], kind: MediaDeviceKind\) => devs\.map\(d => \(\{/,
        );
        assert.match(settingsSource, /setInputDevices\(formatDevices\(inputs, 'audioinput'\)\);/);
        assert.match(settingsSource, /setOutputDevices\(formatDevices\(outputs, 'audiooutput'\)\);/);
    });

    test('one-time migration resets a pre-existing concrete output pin to "default" and sets a guard flag', () => {
        assert.match(
            settingsSource,
            /if \(!localStorage\.getItem\('outputDeviceMigratedToDefault_v1'\)\) \{\s*const existingOutput = localStorage\.getItem\('preferredOutputDeviceId'\);\s*if \(existingOutput && existingOutput !== 'default'\) \{\s*localStorage\.setItem\('preferredOutputDeviceId', 'default'\);\s*\}\s*localStorage\.setItem\('outputDeviceMigratedToDefault_v1', 'true'\);\s*\}/,
        );
    });

    test('migration runs before the saved-preference read so the reset value is honored on the same load', () => {
        const migrationIdx = settingsSource.indexOf("outputDeviceMigratedToDefault_v1");
        const savedOutputReadIdx = settingsSource.indexOf("const savedOutput = localStorage.getItem('preferredOutputDeviceId');");
        assert.ok(migrationIdx >= 0 && savedOutputReadIdx >= 0);
        assert.ok(migrationIdx < savedOutputReadIdx, 'migration must run before savedOutput is read');
    });

    test('output device onChange live-applies the change via electronAPI.setOutputDevice for concrete picks, but returns before it for \'auto\'', () => {
        const outputSelectIdx = settingsSource.indexOf('label="Output Device"');
        assert.ok(outputSelectIdx >= 0);
        // Fix iteration 1 (Task 3.11 review of commit 723bfb7): this
        // previously sliced a fixed 2800-char window from outputSelectIdx
        // looking for the setOutputDevice call. The added id==='auto' guard
        // and its explanatory comment pushed that call to ~3215 chars from
        // the anchor -- past the window, so the test failed against CORRECT
        // production code. Fixed the same way SystemAudioDeviceTruth.
        // test.mjs's stale-id test was fixed in commit 5166935: anchor on
        // the onChange handler's own opening brace and brace-match to its
        // balanced close, instead of a fixed-size char slice, so comment
        // growth anywhere inside the handler can never shrink the window
        // out from under the assertion again.
        const onChangeMarker = 'onChange={(id) => {';
        const onChangeIdx = settingsSource.indexOf(onChangeMarker, outputSelectIdx);
        assert.ok(onChangeIdx >= 0, 'onChange handler not found after the Output Device select');
        const onChangeBlock = extractBraceBlock(settingsSource, onChangeIdx);
        assert.match(onChangeBlock, /localStorage\.setItem\('preferredOutputDeviceId', id\);/);

        // Task 3.11: setOutputDevice/rebindSystemAudioCapture have NO
        // 'auto' special-case, so the live-apply call must be reachable for
        // concrete device ids, and the id==='auto' guard must return BEFORE
        // it is reached -- picking 'auto' persists to localStorage only and
        // never attempts a live rebind.
        const autoGuardIdx = onChangeBlock.indexOf("if (id === 'auto') return;");
        assert.ok(autoGuardIdx >= 0, "the id === 'auto' early-return guard must exist in the onChange body");
        const liveApplyIdx = onChangeBlock.indexOf('window.electronAPI?.setOutputDevice?.(id)');
        assert.ok(liveApplyIdx >= 0, 'the live setOutputDevice call must exist in the onChange body');
        assert.ok(
            autoGuardIdx < liveApplyIdx,
            "the 'auto' guard must precede the live setOutputDevice call so choosing Auto skips the live rebind",
        );
    });
});

describe('native-module/src/speaker/windows.rs: synthetic "System Default" entry (static source check)', () => {
    const windowsRsSource = readSource('../../../native-module/src/speaker/windows.rs');

    test('list_output_devices prepends a synthetic ("default", "System Default") entry', () => {
        const listFnIdx = windowsRsSource.indexOf('pub fn list_output_devices()');
        assert.ok(listFnIdx >= 0);
        const body = windowsRsSource.slice(listFnIdx, listFnIdx + 1500);
        assert.match(body, /list\.push\(\("default"\.to_string\(\), "System Default"\.to_string\(\)\)\);/);
    });

    test('SpeakerInput::new already special-cases the literal "default" id (filters to None -> default device)', () => {
        assert.match(
            windowsRsSource,
            /let device_id = device_id\.filter\(\|id\| !id\.is_empty\(\) && id != "default"\);/,
        );
    });
});

describe('native-module/src/speaker/sck.rs: synthetic "System Default" entry, mac parity (static source check)', () => {
    const sckRsSource = readSource('../../../native-module/src/speaker/sck.rs');

    test('list_output_devices prepends a synthetic ("default", "System Default") entry', () => {
        const listFnIdx = sckRsSource.indexOf('pub fn list_output_devices()');
        assert.ok(listFnIdx >= 0);
        const body = sckRsSource.slice(listFnIdx, listFnIdx + 700);
        assert.match(body, /list\.push\(\("default"\.to_string\(\), "System Default"\.to_string\(\)\)\);/);
    });
});

describe('native-module/src/speaker/core_audio.rs: "default" id already special-cased (parity check, no change needed)', () => {
    const coreAudioRsSource = readSource('../../../native-module/src/speaker/core_audio.rs');

    test('SpeakerInput::new falls through to the default output device for id == "default"', () => {
        assert.match(
            coreAudioRsSource,
            /Some\(ref uid\) if !uid\.is_empty\(\) && uid != "default" =>/,
        );
    });
});
