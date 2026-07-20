// Regression coverage for the system-audio "silent fallback" incident: a
// persisted WASAPI output-device endpoint GUID went stale (Windows
// regenerated it), native-module/src/speaker/windows.rs::find_device_by_id()
// silently fell back to get_default_device(), and main.ts broadcast
// 'device-selection-applied' with the REQUESTED id (actual: wantedOutput,
// fellBack: false) synchronously after the lazy createSystemAudioCapture()
// constructor returned -- before Rust had resolved (or even opened) any
// device. Users captured the wrong physical output device for days with the
// UI claiming the opposite.
//
// The fix has three parts, each covered below:
//   1. TRUTH -- Rust reports the RESOLVED device + fallback flag on init;
//      main.ts broadcasts THAT instead of the requested id.
//   2. VALIDATE -- a persisted concrete device id is checked against the
//      live enumeration at meeting start; a stale id is treated as an
//      explicit fallback instead of being handed to the native layer.
//   3. FORENSICS -- the full output-device enumeration is logged once at
//      meeting start so a future incident like this one is diagnosable from
//      the logs alone.
//
// These are static source checks (same precedent as OutputDevicePicker.
// test.mjs) because:
//   - main.ts's AppState is a large, side-effect-heavy class not easily
//     instantiated in isolation.
//   - The Rust changes (native-module/src/speaker/{windows,core_audio,macos,
//     sck,mod}.rs) cannot be compiled or executed in this (WSL/Linux)
//     environment at all -- windows.rs is cfg-gated to target_os = "windows"
//     and core_audio.rs/sck.rs/macos.rs to target_os = "macos". Source-level
//     assertions are the only verification available until a Windows build
//     runs.
//
// Run via: node --test electron/audio/__tests__/SystemAudioDeviceTruth.test.mjs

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

// Brace-matched extraction, mirroring the sibling pattern established in
// AutoSentinelReconfigure.test.mjs / StalePinnedRevert.test.mjs -- anchors on
// the real method body (correctly skipping the parameter list's own parens)
// rather than a fixed char-offset window that can silently go stale as the
// method grows (fix iteration 1: this replaced a 900-char fixed window that
// no longer reached the assertion target after a comment block grew).
function extractMethodBody(source, marker) {
    const i = source.indexOf(marker);
    if (i === -1) return null;
    const parenStart = source.indexOf('(', i);
    let parenDepth = 0;
    let parenEnd = parenStart;
    for (let idx = parenStart; idx < source.length; idx++) {
        if (source[idx] === '(') parenDepth++;
        else if (source[idx] === ')') {
            parenDepth--;
            if (parenDepth === 0) {
                parenEnd = idx;
                break;
            }
        }
    }
    const bodyStart = source.indexOf('{', parenEnd);
    let depth = 0;
    let end = bodyStart;
    for (let idx = bodyStart; idx < source.length; idx++) {
        if (source[idx] === '{') depth++;
        else if (source[idx] === '}') {
            depth--;
            if (depth === 0) {
                end = idx;
                break;
            }
        }
    }
    return source.slice(i, end + 1);
}

describe('native-module/src/speaker/windows.rs: CaptureInit truth payload (static source check)', () => {
    const src = readSource('../../../native-module/src/speaker/windows.rs');

    test('CaptureInit carries sample_rate, resolved_device_id, and used_fallback', () => {
        const idx = src.indexOf('struct CaptureInit');
        assert.ok(idx >= 0, 'CaptureInit struct must exist');
        const body = src.slice(idx, idx + 500);
        assert.match(body, /sample_rate: u32/);
        assert.match(body, /resolved_device_id: String/);
        assert.match(body, /used_fallback: bool/);
    });

    test('capture_audio_loop tracks used_fallback per resolution branch (not hardcoded)', () => {
        const idx = src.indexOf('fn capture_audio_loop');
        assert.ok(idx >= 0);
        const body = src.slice(idx, idx + 2200);
        assert.match(body, /\(d, false\)/, 'the found-by-id and explicit-default branches must report used_fallback = false');
        assert.match(body, /\(d, true\)/, 'the not-found-so-defaulted branch must report used_fallback = true');
        assert.match(body, /let resolved_device_id = device\.get_id\(\)\.unwrap_or_default\(\);/);
    });

    test('SpeakerStream exposes resolved_device_id() and used_fallback() accessors', () => {
        assert.match(src, /pub fn resolved_device_id\(&self\) -> &str \{\s*&self\.resolved_device_id\s*\}/);
        assert.match(src, /pub fn used_fallback\(&self\) -> bool \{\s*self\.used_fallback\s*\}/);
    });

    test('keepalive (fix #4) is explicitly deferred with a follow-up marker, not silently dropped', () => {
        assert.match(src, /FOLLOW-UP \(deferred, not implemented here\)/);
        assert.match(src, /shared-mode RENDER IAudioClient/i);
    });
});

describe('native-module/src/speaker/core_audio.rs: macOS truth mirror (static source check)', () => {
    const src = readSource('../../../native-module/src/speaker/core_audio.rs');

    test('SpeakerInput/SpeakerStream carry resolved_device_id and used_fallback fields', () => {
        assert.match(src, /resolved_device_id: String,/);
        assert.match(src, /used_fallback: bool,/);
    });

    test('device resolution sets used_fallback = true only on the not-found branch', () => {
        const idx = src.indexOf('let mut used_fallback = false;');
        assert.ok(idx >= 0, 'used_fallback must default to false and be flipped explicitly');
        const body = src.slice(idx, idx + 1000);
        assert.match(body, /used_fallback = true;/);
    });

    test('SpeakerStream exposes resolved_device_id()/used_fallback() accessors', () => {
        assert.match(src, /pub fn resolved_device_id\(&self\) -> &str \{\s*&self\.resolved_device_id\s*\}/);
        assert.match(src, /pub fn used_fallback\(&self\) -> bool \{\s*self\.used_fallback\s*\}/);
    });
});

describe('native-module/src/speaker/macos.rs + sck.rs: facade parity (static source check)', () => {
    const macosSrc = readSource('../../../native-module/src/speaker/macos.rs');
    const sckSrc = readSource('../../../native-module/src/speaker/sck.rs');

    test('macos.rs facade SpeakerStream exposes resolved_device_id()/used_fallback(), delegating per backend', () => {
        assert.match(macosSrc, /pub fn resolved_device_id\(&self\) -> String \{/);
        assert.match(macosSrc, /pub fn used_fallback\(&self\) -> bool \{/);
        assert.match(macosSrc, /BackendStream::CoreAudio\(s\) => s\.resolved_device_id\(\)\.to_string\(\)/);
    });

    test('sck.rs hardcodes used_fallback=false with an explanatory comment (SCK has no per-device concept)', () => {
        const idx = sckSrc.indexOf('pub fn used_fallback(&self) -> bool');
        assert.ok(idx >= 0);
        const body = sckSrc.slice(idx, idx + 150);
        assert.match(body, /false/);
        assert.match(sckSrc, /no fallback\s*\n\s*\/\/\/ condition to detect/i);
    });
});

describe('native-module/src/lib.rs: SystemAudioCapture truth surface (static source check)', () => {
    const src = readSource('../../../native-module/src/lib.rs');

    test('get_resolved_device_id and get_used_fallback are exposed napi methods', () => {
        assert.match(src, /pub fn get_resolved_device_id\(&self\) -> String \{/);
        assert.match(src, /pub fn get_used_fallback\(&self\) -> bool \{/);
    });

    test('background init thread publishes resolved_device_id/used_fallback from the stream, not the request', () => {
        const idx = src.indexOf("let resolved_id = stream.resolved_device_id().to_string();");
        assert.ok(idx >= 0, 'must read the RESOLVED id from the stream, not device_id (the request)');
        const body = src.slice(idx, idx + 500);
        assert.match(body, /let fell_back = stream\.used_fallback\(\) \|\| outer_forced_fallback;/);
    });

    test('an outer full-init failure that retries with None is itself treated as a forced fallback', () => {
        assert.match(src, /let mut outer_forced_fallback = false;/);
        assert.match(src, /outer_forced_fallback = device_id\.is_some\(\);/);
    });
});

describe('electron/audio/SystemAudioCapture.ts: resolved-device polling surface (static source check)', () => {
    const src = readSource('../SystemAudioCapture.ts');

    test('getResolvedDeviceId and getUsedFallback are public accessors backed by the native monitor', () => {
        assert.match(src, /public getResolvedDeviceId\(\): string \| null \{/);
        assert.match(src, /public getUsedFallback\(\): boolean \{/);
        assert.match(src, /this\.monitor\.getResolvedDeviceId/);
        assert.match(src, /this\.monitor\.getUsedFallback/);
    });

    test('start() polls for the resolved device and emits a resolved_device event carrying {id, usedFallback}', () => {
        const idx = src.indexOf('pollResolvedDevice');
        assert.ok(idx >= 0);
        const body = src.slice(idx, idx + 500);
        assert.match(body, /this\.emit\('resolved_device', \{ id, usedFallback \}\);/);
    });

    test('resolvedDevicePollTimers are cleared in stop() alongside sampleRatePollTimers (no stale-monitor reads)', () => {
        const stopIdx = src.indexOf('public stop(): Promise<void>');
        assert.ok(stopIdx >= 0);
        const body = src.slice(stopIdx, stopIdx + 700);
        assert.match(body, /for \(const t of this\.resolvedDevicePollTimers\) clearTimeout\(t\);/);
        assert.match(body, /this\.resolvedDevicePollTimers = \[\];/);
    });
});

describe('main.ts: TRUTH -- wireSystemCapture broadcasts the Rust-resolved device (static source check)', () => {
    const src = readSource('../../main.ts');

    test('wireSystemCapture listens for resolved_device and broadcasts id/usedFallback from the EVENT, not wantedOutput', () => {
        const idx = src.indexOf("private wireSystemCapture(capture: SystemAudioCapture, label: string = '')");
        assert.ok(idx >= 0);
        const body = src.slice(idx, idx + 2200);
        assert.match(body, /capture\.on\('resolved_device', \(\{ id, usedFallback \}: \{ id: string; usedFallback: boolean \}\) => \{/);
        assert.match(body, /actual: usedFallback \? 'default' : id,/);
        assert.match(body, /fellBack: usedFallback,/);
        assert.match(body, /reason: usedFallback \? 'device-not-found' : undefined,/);
    });

    test('reconfigureAudio no longer broadcasts the optimistic actual: wantedOutput on the success path', () => {
        const idx = src.indexOf('console.log(\'[Main] Initializing SystemAudioCapture...\');');
        assert.ok(idx >= 0);
        const body = src.slice(idx, idx + 600);
        assert.doesNotMatch(
            body,
            /actual: wantedOutput \|\| 'default',/,
            'the success path must not assume wantedOutput was honored -- wireSystemCapture\'s resolved_device listener now owns this broadcast',
        );
    });

    test('the default-path pipeline setup no longer broadcasts an optimistic actual: \'default\' immediately after construction', () => {
        const idx = src.indexOf('this.systemAudioCapture = createSystemAudioCapture();\n          // Transparency');
        assert.ok(idx >= 0, 'construction + transparency comment must be adjacent');
        const body = src.slice(idx, idx + 500);
        assert.doesNotMatch(body, /this\.broadcastDeviceSelection\(\{/);
    });
});

describe('main.ts: VALIDATE -- stale persisted output device id is caught before use (static source check)', () => {
    const src = readSource('../../main.ts');
    const reconfigureIdx = src.indexOf('private async reconfigureAudio(');
    // Fix iteration 1: widened from a brittle fixed 4000-char window -- the
    // 'auto' sentinel / discovery-arming additions near the top of
    // reconfigureAudio (docs/designs/audio-device-auto-selection.md) pushed
    // the VALIDATE content this test checks for well past 4000 chars from
    // the method start. 20000 comfortably covers the whole method body with
    // headroom for future additions, without needing full brace-matching.
    const body = src.slice(reconfigureIdx, reconfigureIdx + 20000);

    test('reconfigureAudio fetches the live output device list before resolving the wanted device', () => {
        assert.match(body, /liveOutputDevices = AudioDevices\.getOutputDevices\(\);/);
    });

    test('a concrete wantedOutput not present in the live list is treated as stale and rebound to default', () => {
        assert.match(
            body,
            /if \(wantedOutput && liveOutputDevices\.length > 0 && !liveOutputDevices\.some\(d => d\.id === wantedOutput\)\) \{/,
        );
        assert.match(body, /wantedOutput = undefined;/);
    });

    // Task 3.10 (design Section 5) deliberately changed this branch's
    // OUTCOME: "If a pinned device is missing at meeting start, that side
    // silently reverts to Auto (re-arms discovery) instead of showing the
    // fallback banner." The pre-3.10 fellBack:true / 'device-not-found'
    // broadcast asserted here previously is exactly the fallback banner the
    // design says NOT to show for this case -- updated deliberately (not
    // incidentally) to encode the new pinnedMissing/revert-to-auto semantics.
    //
    // Fix iteration 1: the previous version of this test anchored on the
    // `liveOutputDevices.some(...)` clause and sliced a fixed 900-char
    // window looking for the armAudioDiscovery call. An explanatory isDarwin
    // comment block (Task 3.10, design Section 2/Issue 3) pushed that call
    // to ~1028 chars from the anchor, so the window no longer reached it and
    // the test failed against CORRECT production code. Fixed by extracting
    // the whole reconfigureAudio method body via brace-matching (same
    // pattern as StalePinnedRevert.test.mjs's extractMethodBody) instead of
    // a char-offset slice, so comment growth anywhere in the method can
    // never again shrink the searchable window out from under the anchor.
    test('the stale-id path re-arms discovery (pinnedMissing) and does NOT broadcast the fallback banner (Task 3.10, design Section 5 silent revert-to-Auto)', () => {
        const methodBody = extractMethodBody(src, 'private async reconfigureAudio(');
        assert.ok(methodBody, 'reconfigureAudio method not found');
        const staleIdx = methodBody.indexOf('liveOutputDevices.some(d => d.id === wantedOutput))');
        assert.ok(staleIdx >= 0);
        // The full remainder of the method body from the anchor onward --
        // no fixed window to go stale again.
        const staleBranch = methodBody.slice(staleIdx);
        assert.match(
            staleBranch,
            /armAudioDiscovery\(\s*'speaker'\s*,\s*\{\s*pinnedMissingId/,
            "BUG: the stale-id path must re-arm discovery via armAudioDiscovery('speaker', { pinnedMissingId: ... }), not silently bind 'default'",
        );
        assert.doesNotMatch(
            staleBranch,
            /fellBack:\s*true,\s*\n\s*reason:\s*'device-not-found',/,
            'BUG: design Section 5 says this revert must be silent -- the old fallback-banner broadcast (fellBack:true, device-not-found) must not fire here',
        );
    });

    test('wantedOutput is declared with let (reassignable) so the validated value propagates through the rest of the function', () => {
        assert.match(src, /let wantedOutput = this\.normalizeDeviceId\(outputDeviceId\);/);
    });
});

describe('main.ts: FORENSICS -- output device enumeration logged at meeting start (static source check)', () => {
    const src = readSource('../../main.ts');
    const reconfigureIdx = src.indexOf('private async reconfigureAudio(');
    // Fix iteration 1: widened from a brittle fixed 2000-char window -- see
    // the matching comment on the VALIDATE describe block above.
    const body = src.slice(reconfigureIdx, reconfigureIdx + 20000);

    test('the full output-device enumeration is logged once, id + name per line', () => {
        assert.match(body, /Output device enumeration at meeting start/);
        assert.match(body, /liveOutputDevices\.map\(d => `  - \$\{d\.id\} :: \$\{d\.name\}`\)\.join\('\\n'\)/);
    });
});
