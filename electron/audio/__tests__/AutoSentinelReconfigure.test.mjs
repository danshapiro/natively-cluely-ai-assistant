import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

test('AppState wires the AudioDiscoveryCoordinator', () => {
  assert.match(src, /AudioDiscoveryCoordinator/);
  assert.match(src, /from '\.\/audio\/AudioDiscoveryCoordinator'/);
});

test('reconfigureAudio recognizes the auto sentinel and arms discovery', () => {
  const i = src.indexOf('private async reconfigureAudio');
  assert.notEqual(i, -1, 'reconfigureAudio method definition not found');
  // Brace-matched extraction: find the opening brace of the method body and
  // walk forward counting braces, so the slice is anchored to the actual
  // function definition rather than a fixed offset that could drift onto a
  // doc comment or an unrelated later match.
  const bodyStart = src.indexOf('{', i);
  let depth = 0;
  let end = bodyStart;
  for (let idx = bodyStart; idx < src.length; idx++) {
    if (src[idx] === '{') depth++;
    else if (src[idx] === '}') {
      depth--;
      if (depth === 0) {
        end = idx;
        break;
      }
    }
  }
  const slice = src.slice(i, end + 1);
  assert.match(slice, /'auto'/);
});

test('coordinator effect deps reference the existing mutex flags', () => {
  assert.match(src, /isRecoveryInProgress/);
  assert.match(src, /isDefaultSwitchInProgress/);
});

test('armAudioDiscovery resolves the CURRENT per-side OS-default id via the native getters at arm time', () => {
  // Bug: osDefaultId was never threaded into the coordinator's DiscoveryConfig
  // (constructor falls back to DEFAULT_CONFIG's osDefaultId: undefined, and
  // nothing in main.ts ever assigned it), so the follow-default persist rule
  // (design Section 5) and the ~250ms tie-break's OS-default preference were
  // dead code. armAudioDiscovery must look up the REAL default for `side`
  // (mic -> getDefaultInputDeviceId, speaker -> getDefaultOutputDeviceId) --
  // brace-matched extraction, mirroring reconfigureAudio's slice above, so
  // this is anchored to the actual method body rather than a fixed offset.
  const i = src.indexOf('private armAudioDiscovery');
  assert.notEqual(i, -1, 'armAudioDiscovery method not found');
  const bodyStart = src.indexOf('{', i);
  let depth = 0;
  let end = bodyStart;
  for (let idx = bodyStart; idx < src.length; idx++) {
    if (src[idx] === '{') depth++;
    else if (src[idx] === '}') {
      depth--;
      if (depth === 0) {
        end = idx;
        break;
      }
    }
  }
  const slice = src.slice(i, end + 1);
  assert.match(slice, /getDefaultInputDeviceId/, 'expected mic-side default lookup via getDefaultInputDeviceId');
  assert.match(slice, /getDefaultOutputDeviceId/, 'expected speaker-side default lookup via getDefaultOutputDeviceId');
  // Must actually reach the coordinator, not just be read and discarded.
  assert.match(slice, /resetSide/, 'expected the resolved osDefaultId to be passed into resetSide');
});

// --- Fix iteration 1: code review of commit 5c67ef2's coordinator wiring ---

function extractMethodBody(source, marker) {
  const i = source.indexOf(marker);
  if (i === -1) return null;
  // Find the body-opening brace correctly even when the parameter list
  // spans multiple lines and itself contains object-type-literal braces
  // (e.g. `opts: { logPrefix: string; broadcastReason: string }`) -- naively
  // taking the FIRST '{' after `marker` would match that inline type literal
  // instead of the function body, truncating the extracted slice. Match the
  // parameter list's parens first, then take the first '{' after they close.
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

test('Issue 1 (CRITICAL) / Fix iteration 3: discoveryOpenStt dispatches resolved ONLY on PROVEN success, and winnerFailed on every other outcome', () => {
  // Bug (iteration 1): 'resolved' was dispatched synchronously right after
  // firing the rebind, regardless of whether it actually succeeded.
  // Bug (iteration 3, deeper review): even a SETTLED rebind promise does not
  // prove success -- three concrete leaks:
  //   Leak 1 -- mic fallback masks failure: rebindMicrophoneCapture fell back
  //     to the default device and still RESOLVED, so 'resolved' fired while
  //     the wrong device was actually capturing.
  //   Leak 2 -- silent-bail early returns resolve as success: quit/meeting-
  //     end/mutex-in-flight bails used to resolve too, firing 'resolved'
  //     with NO capture opened at all.
  //   Leak 3 -- speaker promise is meaningless: createSystemAudioCapture is
  //     LAZY (Rust resolves/falls back ASYNCHRONOUSLY via the
  //     'resolved_device' truth event); the promise essentially never
  //     rejects for a dead winner.
  // Fix: both rebinds report a status ('rebound' | 'bailed' | 'fell-back'
  // for mic; 'rebound' | 'bailed' for speaker, which additionally proves
  // itself via the truth event). dispatchResolved now fires ONLY once real
  // success is proven; every other outcome dispatches winnerFailed (design
  // Section 3: "persisted preference is not written until a winner survives
  // to LIVE").
  const slice = extractMethodBody(src, 'private discoveryOpenStt(');
  assert.ok(slice, 'discoveryOpenStt method not found');

  const micRebindIdx = slice.indexOf('this.rebindMicrophoneCapture(');
  const spkRebindIdx = slice.indexOf('this.rebindSystemAudioCapture(');
  assert.ok(micRebindIdx >= 0, 'sanity: rebindMicrophoneCapture call site must exist');
  assert.ok(spkRebindIdx >= 0, 'sanity: rebindSystemAudioCapture call site must exist');
  assert.ok(micRebindIdx < spkRebindIdx, 'sanity: mic branch must precede speaker branch (if/else order)');

  const micThenIdx = slice.indexOf('.then(', micRebindIdx);
  const micCatchIdx = slice.indexOf('.catch(', micRebindIdx);
  const spkThenIdx = slice.indexOf('.then(', spkRebindIdx);
  const spkCatchIdx = slice.indexOf('.catch(', spkRebindIdx);
  assert.ok(
    micThenIdx > micRebindIdx && micThenIdx < micCatchIdx,
    'BUG: rebindMicrophoneCapture must be chained .then(...).catch(...) -- success gated before failure',
  );
  assert.ok(
    spkThenIdx > spkRebindIdx && spkThenIdx < spkCatchIdx,
    'BUG: rebindSystemAudioCapture must be chained .then(...).catch(...) -- success gated before failure',
  );

  // The success/failure continuations may be named callbacks shared by both
  // branches (DRY) rather than duplicated inline -- resolve whichever form is
  // used by extracting the identifier passed to .then(...)/.catch(...) and
  // looking up ITS body if it's a bare identifier (not an inline arrow).
  const resolveCallbackBody = (siteIdx, kind) => {
    const m = slice.slice(siteIdx, siteIdx + 200).match(new RegExp(`\\.${kind}\\(\\s*([A-Za-z0-9_]+)\\s*\\)`));
    assert.ok(m, `BUG: expected a .${kind}(<callback>) call at this rebind site`);
    const name = m[1];
    const defIdx = slice.indexOf(`const ${name} = `);
    if (defIdx === -1) return name; // inline arrow already captured by the outer match's surroundings
    // Grab the const's own body (up to the closing `};` of the arrow fn).
    const defEnd = slice.indexOf('};', defIdx);
    return slice.slice(defIdx, defEnd === -1 ? undefined : defEnd + 2);
  };

  const micThenBody = resolveCallbackBody(micThenIdx, 'then');
  const micCatchBody = resolveCallbackBody(micCatchIdx, 'catch');
  const spkThenBody = resolveCallbackBody(spkThenIdx, 'then');
  const spkCatchBody = resolveCallbackBody(spkCatchIdx, 'catch');

  // Mic: the .then() status handler must gate dispatchResolved() on
  // status === 'rebound' specifically, and must not treat 'fell-back' the
  // same as real success (Leak 1).
  assert.match(
    micThenBody,
    /status\s*===\s*'rebound'/,
    "BUG: mic .then() handler must branch on status === 'rebound' before dispatching resolved",
  );
  assert.match(micThenBody, /dispatchResolved\(\)/, 'BUG: mic .then() handler must call dispatchResolved() on the rebound branch');
  assert.match(
    micThenBody,
    /'fell-back'/,
    "BUG: mic .then() handler must branch on the 'fell-back' status (Leak 1 -- mic fallback must not masquerade as success)",
  );
  assert.match(micCatchBody, /type:\s*'winnerFailed'/, 'BUG: mic-side rejection continuation must dispatch winnerFailed');

  // Speaker: dispatchResolved must be gated on the TRUTH event, not the
  // rebind promise settling (Leak 3).
  assert.match(
    spkThenBody,
    /waitForResolvedDeviceTruth/,
    'BUG: speaker .then() handler must await the resolved_device TRUTH event, not trust promise settlement',
  );
  assert.match(spkThenBody, /usedFallback/, "BUG: speaker .then() handler must check the truth event's usedFallback flag");
  assert.match(spkThenBody, /dispatchResolved\(\)/, 'BUG: speaker .then() handler must call dispatchResolved() once truth proves success');
  assert.match(spkCatchBody, /type:\s*'winnerFailed'/, 'BUG: speaker-side rejection continuation must dispatch winnerFailed');

  // 'resolved' must never appear OUTSIDE dispatchResolved's own definition --
  // i.e. no unconditional/synchronous dispatch alongside firing the rebind.
  const resolvedCount = (slice.match(/type:\s*'resolved'/g) || []).length;
  assert.equal(
    resolvedCount,
    1,
    `BUG: 'resolved' must be dispatched only from the shared dispatchResolved() definition (found ${resolvedCount} occurrences of the literal) -- it must not fire before real success is proven`,
  );
});

test('Issue 1 (CRITICAL): mutex-clearing sites replay deferred discovery events via retryAllDeferred (queued re-dispatch, not silently dropped)', () => {
  // Bug: the coordinator's dispatch() silently `return`ed (dropped) a
  // confirmTimeout/winnerFailed event while isRecoveryInProgress() /
  // isDefaultSwitchInProgress() was true, with nothing ever re-driving it --
  // a winnerFailed that lost this race would strand that side in HANDOFF
  // forever. Fix: AudioDiscoveryCoordinator queues the deferred event and
  // exposes retryAllDeferred(); every flow that owns one of the backing
  // mutex flags (_systemAudioRecoveryInProgress / _defaultOutputSwitchInProgress
  // / _defaultInputSwitchInProgress -- all THREE are OR'd together across
  // BOTH sides by isRecoveryInProgress()/isDefaultSwitchInProgress(), so
  // clearing any one of them can unblock either side) must call it from the
  // SAME finally block that clears its flag.
  const sites = [
    { name: 'rebindSystemAudioCapture', marker: 'private async rebindSystemAudioCapture(', flagReset: '_defaultOutputSwitchInProgress = false' },
    { name: 'rebindMicrophoneCapture', marker: 'private async rebindMicrophoneCapture(', flagReset: '_defaultInputSwitchInProgress = false' },
    { name: 'setupAudioRecoveryHandler (system-audio recovery)', marker: 'private setupAudioRecoveryHandler(): void', flagReset: '_systemAudioRecoveryInProgress = false' },
    { name: 'setupMicRecoveryHandler (mic recovery)', marker: 'private setupMicRecoveryHandler(): void', flagReset: '_micRecoveryInProgress = false' },
  ];
  for (const { name, marker, flagReset } of sites) {
    const slice = extractMethodBody(src, marker);
    assert.ok(slice, `${name} not found`);
    const flagIdx = slice.indexOf(flagReset);
    assert.ok(flagIdx >= 0, `sanity: ${name} must clear its mutex flag (${flagReset})`);
    const retryIdx = slice.indexOf('audioDiscoveryCoordinator.retryAllDeferred(');
    assert.ok(
      retryIdx >= 0,
      `BUG: ${name} must call this.audioDiscoveryCoordinator.retryAllDeferred() in the SAME finally block that clears ${flagReset} -- otherwise a discovery event deferred by this mutex can be stranded forever.`,
    );
  }
});

// --- Fix iteration 2: additional issues from the code-quality review of
// 5c67ef2/d245989/b22ad6a/cf6e89a (stale pre-roll leak) ---

test('Fix iteration 2 (Issue 3): discoveryOpenStt clears discoveryPendingPreroll on rebind failure (winnerFailed path)', () => {
  // Bug: a stale pre-roll buffer written by a HANDOFF that never reaches
  // LIVE (rebind failed) was never cleared, so it could survive to be
  // prepended to a LATER, unrelated capture's first chunk (even a different
  // meeting).
  const slice = extractMethodBody(src, 'private discoveryOpenStt(');
  assert.ok(slice, 'discoveryOpenStt method not found');
  const dispatchWinnerFailedIdx = slice.indexOf('const dispatchWinnerFailed');
  assert.ok(dispatchWinnerFailedIdx >= 0, 'sanity: dispatchWinnerFailed continuation must exist');
  const bodyEnd = slice.indexOf('};', dispatchWinnerFailedIdx);
  const body = slice.slice(dispatchWinnerFailedIdx, bodyEnd === -1 ? undefined : bodyEnd + 2);
  assert.match(
    body,
    /discoveryPendingPreroll\[side\]\s*=\s*null/,
    'BUG: the winnerFailed continuation must clear discoveryPendingPreroll[side] -- otherwise a stale pre-roll buffer from the failed winner survives into the re-armed discovery cycle.',
  );
});

test('Fix iteration 2 (Issue 3): armAudioDiscovery clears any stale discoveryPendingPreroll for the side being (re-)armed', () => {
  // Bug: discoveryPendingPreroll is only cleared at the chunkCount===1
  // injection site. If a meeting ends (or a winner fails) before any chunk
  // ever arrives, the stale buffer survives on AppState and gets prepended
  // to the FIRST CHUNK OF THE NEXT MEETING. armAudioDiscovery is the re-arm
  // entry point (meeting start AND winnerFailed re-arm), so it must clear
  // the buffer defensively for the side it's (re-)arming.
  const slice = extractMethodBody(src, 'private armAudioDiscovery(');
  assert.ok(slice, 'armAudioDiscovery method not found');
  assert.match(
    slice,
    /discoveryPendingPreroll\[side\]\s*=\s*null/,
    'BUG: armAudioDiscovery must clear discoveryPendingPreroll[side] on (re-)arm -- otherwise a stale pre-roll buffer from a previous latch/meeting survives into the new arm.',
  );
});

test('Fix iteration 2 (Issue 3): stopDiscoveryProbes clears discoveryPendingPreroll for every side it tears down', () => {
  // Bug: stopDiscoveryProbes (meeting-end / app-quit teardown) closed probes
  // and reset coordinator state but left discoveryPendingPreroll untouched --
  // a side torn down mid-HANDOFF (winner's probe already claimed, rebind
  // never resolved) could leak its pre-roll buffer into a later meeting.
  const slice = extractMethodBody(src, 'private stopDiscoveryProbes(');
  assert.ok(slice, 'stopDiscoveryProbes method not found');
  assert.match(
    slice,
    /discoveryPendingPreroll\[\w+\]\s*=\s*null/,
    'BUG: stopDiscoveryProbes must clear discoveryPendingPreroll for the side(s) it tears down.',
  );
});

// --- Issue 2 (CRITICAL): discovery probes leak on meeting-end and quit ---
//
// Bug: _discoveryProbes is only drained by teardownLosers/openStt
// (confirmTimeout/resolved path). A side still ARMED/CONFIRMING at meeting
// end or app quit leaves its probes open. Worse: discoveryOpenCandidates'
// `if (probes.has(deviceId)) continue;` then means the NEXT meeting's
// re-arm silently skips reopening candidates with stale leaked probes --
// repeated Auto meetings accumulate live CPAL/WASAPI handles.

test('Issue 2 (CRITICAL): stopDiscoveryProbes/stopAllDiscoveryProbes exist and close+clear every open probe', () => {
  const slice = extractMethodBody(src, 'private stopDiscoveryProbes(');
  assert.ok(slice, 'BUG: stopDiscoveryProbes(side?) method not found -- discovery probes have no teardown path');
  assert.match(slice, /\.pause\(\)|\.pause\?\.\(\)/, 'BUG: stopDiscoveryProbes must pause each open probe before discarding it (mirrors discoveryTeardownLosers)');
  assert.match(slice, /\.clear\(\)/, 'BUG: stopDiscoveryProbes must clear() the probes map so no stale entries survive to block the next re-arm');
  assert.match(
    slice,
    /audioDiscoveryCoordinator\.resetSide\(/,
    'BUG: stopDiscoveryProbes must also reset the coordinator\'s per-side state so it does not keep claiming ARMED/CONFIRMING/HANDOFF with no probes backing it',
  );

  const allSlice = extractMethodBody(src, 'private stopAllDiscoveryProbes(');
  assert.ok(allSlice, 'BUG: stopAllDiscoveryProbes() convenience method not found');
});

test('Issue 2 (CRITICAL): meeting-stop teardown closes all discovery probes alongside the capture teardown', () => {
  // Anchor on the synchronous capture-nulling block in endMeeting (the same
  // block that nulls systemAudioCapture/microphoneCapture and stops the
  // default-route watchers) so this is pinned to the real teardown path,
  // not a random later call site.
  const anchorIdx = src.indexOf('const dyingSystemCapture = this.systemAudioCapture;');
  assert.ok(anchorIdx >= 0, 'sanity: could not locate the meeting-stop capture-teardown block');
  // Task 6 widened this window (was 1200): the debug meeting-audio recorder's
  // plan-mandated stop block (Task 3, A5/C5 adjudication -- recorder.stop()
  // in the synchronous teardown right after the capture nulling) added ~460
  // chars between the anchor and the stopAllDiscoveryProbes() call.
  const nearby = src.slice(anchorIdx, anchorIdx + 2400);
  assert.match(
    nearby,
    /this\.stopAllDiscoveryProbes\(\)/,
    'BUG: meeting-stop teardown must call this.stopAllDiscoveryProbes() so a side still ARMED/CONFIRMING/HANDOFF at Stop does not leak its open probes into the next meeting',
  );
});

test('Issue 2 (CRITICAL): before-quit handler closes all discovery probes alongside the other shutdown teardown', () => {
  const quitHandlerStart = src.indexOf('app.on("before-quit"');
  assert.ok(quitHandlerStart >= 0, 'could not locate before-quit handler');
  const quitHandlerBlock = src.slice(quitHandlerStart, quitHandlerStart + 2000);
  assert.match(
    quitHandlerBlock,
    /appState\.stopAllDiscoveryProbesForShutdown\??\s*\.?\(\s*\)/,
    'BUG: before-quit must call appState.stopAllDiscoveryProbesForShutdown() (mirroring stopDefaultOutputWatcherForShutdown/stopDefaultInputWatcherForShutdown) so discovery probes do not stay open into/through V8 teardown',
  );
});

// --- Issue 3 (IMPORTANT): macOS speaker Auto false warning ---
//
// Native open_audio_probe only supports kind 'speaker' under
// #[cfg(target_os = "windows")] (native-module/src/lib.rs); on macOS every
// speaker candidate throws -> allCandidatesFailedToOpen -> a false "audio
// discovery" warning on EVERY meeting start. Design Section 2: macOS speaker
// Auto = follow the OS default route + latch on first sound, NO probing, no
// failure warning.

test('Issue 3 (IMPORTANT): macOS speaker Auto does not arm probe-based discovery (no false failure warning)', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  assert.match(
    slice,
    /process\.platform\s*===\s*'darwin'/,
    'BUG: reconfigureAudio must platform-gate speaker-side discovery arming on darwin -- native openAudioProbe(\'speaker\', ...) is Windows-only (native-module/src/lib.rs), so probing on macOS always fails every candidate',
  );

  // The armAudioDiscovery('speaker') call must be conditioned on BOTH
  // outputWantsAuto AND not-darwin -- i.e. it must not fire unconditionally
  // whenever outputWantsAuto is true. The guard may reference outputWantsAuto
  // directly, OR through a named intermediate (e.g. `speakerAutoUsesDiscovery`)
  // -- either way, that guard's OWN definition must combine outputWantsAuto
  // with a darwin exclusion.
  const armSpeakerIdx = slice.indexOf("armAudioDiscovery('speaker')");
  assert.ok(armSpeakerIdx >= 0, 'sanity: armAudioDiscovery(\'speaker\') call site must exist');
  const guardMatch = slice.slice(0, armSpeakerIdx).match(/if\s*\(\s*([A-Za-z0-9_]+)\s*\)\s*this\.\s*$/);
  assert.ok(guardMatch, "sanity: expected an `if (<guard>) this.armAudioDiscovery(` immediately before the 'speaker' call");
  const guardName = guardMatch[1];
  if (guardName === 'outputWantsAuto') {
    assert.fail("BUG: armAudioDiscovery('speaker') must not be guarded by outputWantsAuto alone -- it must also exclude darwin");
  }
  // Task 3.10 (design Section 5, stale-pinned-device revert to Auto) turned
  // this guard mutable ('let' instead of 'const'): a stale pinned speaker id
  // flips it to true further down so that revert path is treated exactly
  // like a literal 'auto' selection. Either keyword is acceptable here --
  // the invariant this test actually cares about is the guard's OWN
  // definition combining outputWantsAuto with a darwin exclusion, not which
  // declaration keyword it uses.
  const guardDefMatch = slice.match(new RegExp(`(?:const|let)\\s+${guardName}\\s*=\\s*([^;]+);`));
  assert.ok(guardDefMatch, `BUG: expected a \`const|let ${guardName} = ...;\` definition for the speaker-arm guard`);
  assert.match(guardDefMatch[1], /outputWantsAuto/, `BUG: ${guardName} must be derived from outputWantsAuto`);
  assert.match(guardDefMatch[1], /darwin/i, `BUG: ${guardName} must also exclude darwin (macOS) from probe-based discovery`);

  // A loud TODO must name the design's Section 2 latch-on-first-sound
  // behavior as the still-missing macOS work, so the deliberate deviation
  // isn't silently buried.
  assert.match(
    slice,
    /TODO[\s\S]{0,400}Section 2/,
    'BUG: expected a loud TODO referencing design Section 2 for the still-missing macOS speaker latch-on-first-sound behavior',
  );
});

test('Issue 3 (IMPORTANT): macOS speaker Auto still opens the normal production capture (follow-OS-default), not neither path', () => {
  // Regression guard: the pre-existing `if (!outputWantsAuto) { ... }` block
  // (which constructs the real SystemAudioCapture / DefaultOutputWatcher
  // path) must ALSO run for macOS speaker Auto once discovery is skipped for
  // it -- otherwise no production capture is ever created for that side at
  // all on macOS Auto.
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');
  assert.ok(
    !/if\s*\(\s*!outputWantsAuto\s*\)\s*\{/.test(slice),
    'BUG: the production-capture guard must no longer be a bare `if (!outputWantsAuto)` -- on macOS, outputWantsAuto is true but discovery is skipped, so this guard must also account for the darwin case (e.g. a named `speakerAutoUsesDiscovery` variable) or macOS Auto speaker never gets ANY capture at all',
  );
});

// --- Fix iteration 3: review proved promise resolution does NOT mean rebind
// success (task 3.4 fix iteration 2). Three concrete leaks:
//   Leak 1: mic fallback masks failure (rebindMicrophoneCapture resolves
//           even when it fell back to the default device).
//   Leak 2: silent-bail early returns (quit/meeting-end/mutex-in-flight)
//           resolve as success in both rebindMicrophoneCapture and
//           rebindSystemAudioCapture.
//   Leak 3: the speaker rebind promise is meaningless -- createSystemAudio-
//           Capture is lazy; Rust resolves/falls back ASYNCHRONOUSLY via the
//           'resolved_device' truth event (SystemAudioDeviceTruth.test.mjs).

test("Leak 1/2: rebindMicrophoneCapture returns a status distinguishing 'rebound' / 'bailed' / 'fell-back'", () => {
  const slice = extractMethodBody(src, 'private async rebindMicrophoneCapture(');
  assert.ok(slice, 'rebindMicrophoneCapture method not found');
  assert.match(
    slice,
    /Promise<\s*'rebound'\s*\|\s*'bailed'\s*\|\s*'fell-back'\s*>/,
    "BUG: rebindMicrophoneCapture must declare its return type as Promise<'rebound' | 'bailed' | 'fell-back'>",
  );
  assert.match(slice, /return\s+(usedFallback\s*\?\s*'fell-back'\s*:\s*)?'rebound'/, "BUG: rebindMicrophoneCapture must return 'rebound' on real success");
  assert.match(slice, /return\s+'bailed'/, "BUG: rebindMicrophoneCapture must return 'bailed' from its early-return guards");
  assert.match(
    slice,
    /return\s+usedFallback\s*\?\s*'fell-back'/,
    "BUG: rebindMicrophoneCapture must return 'fell-back' -- Leak 1: falling back to the default device must NOT be reported as plain success",
  );
});

test('Leak 1: rebindMicrophoneCapture derives rebound/fell-back from usedFallback, not unconditional success', () => {
  const slice = extractMethodBody(src, 'private async rebindMicrophoneCapture(');
  assert.ok(slice, 'rebindMicrophoneCapture method not found');
  const catchIdx = slice.indexOf('createMicrophoneCapture(targetDeviceId)');
  assert.ok(catchIdx >= 0, 'sanity: targeted createMicrophoneCapture call site must exist');
  const fallbackWindow = slice.slice(catchIdx, catchIdx + 500);
  assert.match(fallbackWindow, /usedFallback\s*=\s*true/, 'sanity: fallback branch must set usedFallback');
  assert.match(
    slice,
    /return\s+usedFallback\s*\?\s*'fell-back'\s*:\s*'rebound'/,
    "BUG: the success path must return 'fell-back' when usedFallback is true and 'rebound' otherwise -- not unconditionally 'rebound' (Leak 1: winner-unplugged-right-after-latch must not be masked as success)",
  );
});

test("Leak 2: every silent-bail early return in rebindMicrophoneCapture reports 'bailed' (not silently resolving)", () => {
  const slice = extractMethodBody(src, 'private async rebindMicrophoneCapture(');
  assert.ok(slice, 'rebindMicrophoneCapture method not found');
  const guards = [
    'if (this._isQuitting) return',
    'if (!isCurrentMeeting()) return',
    'if (this._defaultInputSwitchInProgress) return',
    'if (this._micRecoveryInProgress)',
    'if (this._systemAudioRecoveryInProgress)',
  ];
  for (const guard of guards) {
    const idx = slice.indexOf(guard);
    assert.ok(idx >= 0, `sanity: guard '${guard}' not found in rebindMicrophoneCapture`);
    const nearby = slice.slice(idx, idx + 220);
    assert.match(nearby, /return\s+'bailed'/, `BUG: guard '${guard}' must return 'bailed', not resolve with no capture opened (Leak 2)`);
  }
  // The post-destroy re-check -- a second bail point after the OLD capture
  // has already been torn down but before the new one is constructed.
  const secondCheckIdx = slice.indexOf('this._isQuitting || !isCurrentMeeting()');
  assert.ok(secondCheckIdx >= 0, 'sanity: post-destroy re-check not found');
  assert.match(
    slice.slice(secondCheckIdx, secondCheckIdx + 100),
    /return\s+'bailed'/,
    "BUG: the post-destroy re-check must also return 'bailed'",
  );
});

test("Leak 2: rebindSystemAudioCapture returns a status distinguishing 'rebound' / 'bailed', and every silent-bail early return reports bailed", () => {
  const slice = extractMethodBody(src, 'private async rebindSystemAudioCapture(');
  assert.ok(slice, 'rebindSystemAudioCapture method not found');
  assert.match(
    slice,
    /Promise<\s*'rebound'\s*\|\s*'bailed'\s*>/,
    "BUG: rebindSystemAudioCapture must declare its return type as Promise<'rebound' | 'bailed'>",
  );
  assert.match(slice, /return\s+'rebound'/, "BUG: rebindSystemAudioCapture must return 'rebound' on real success");

  const guards = [
    'if (this._isQuitting) return',
    'if (!isCurrentMeeting()) return',
    'if (this._defaultOutputSwitchInProgress) return',
    'if (this._systemAudioRecoveryInProgress)',
  ];
  for (const guard of guards) {
    const idx = slice.indexOf(guard);
    assert.ok(idx >= 0, `sanity: guard '${guard}' not found in rebindSystemAudioCapture`);
    const nearby = slice.slice(idx, idx + 220);
    assert.match(nearby, /return\s+'bailed'/, `BUG: guard '${guard}' must return 'bailed', not resolve with no capture rebound (Leak 2)`);
  }

  const screenDeniedIdx = slice.indexOf('screenCapability.effectiveDenied');
  assert.ok(screenDeniedIdx >= 0, 'sanity: screenCapability.effectiveDenied branch not found');
  assert.match(
    slice.slice(screenDeniedIdx, screenDeniedIdx + 550),
    /return\s+'bailed'/,
    "BUG: the screenCapability.effectiveDenied branch must return 'bailed' (analogous speaker-side leak the task calls out)",
  );

  // The post-await re-checks (this._isQuitting / !isCurrentMeeting()) right
  // after `await resolveMacScreenCaptureCapability(...)` -- the task's
  // explicitly-named "post-await !isCurrentMeeting()" speaker-side bail.
  const awaitIdx = slice.indexOf('await resolveMacScreenCaptureCapability(');
  assert.ok(awaitIdx >= 0, 'sanity: resolveMacScreenCaptureCapability await not found');
  const postAwaitWindow = slice.slice(awaitIdx, awaitIdx + 300);
  const bailedCount = (postAwaitWindow.match(/return\s+'bailed'/g) || []).length;
  assert.ok(
    bailedCount >= 2,
    `BUG: both post-await bail checks (_isQuitting and !isCurrentMeeting()) immediately following the screen-capability await must return 'bailed' (found ${bailedCount})`,
  );
});

test('Leak 3: discoveryOpenStt speaker branch gates dispatchResolved on the resolved_device TRUTH event via waitForResolvedDeviceTruth, not the rebind promise settling', () => {
  const slice = extractMethodBody(src, 'private discoveryOpenStt(');
  assert.ok(slice, 'discoveryOpenStt method not found');
  assert.match(
    slice,
    /this\.waitForResolvedDeviceTruth\(/,
    'BUG: discoveryOpenStt must call this.waitForResolvedDeviceTruth(...) for the speaker side -- a settled rebindSystemAudioCapture promise does not prove the winner survived',
  );
});

test('Leak 3: waitForResolvedDeviceTruth listens for resolved_device with a bounded (~10s) wait', () => {
  const slice = extractMethodBody(src, 'private waitForResolvedDeviceTruth(');
  assert.ok(slice, 'waitForResolvedDeviceTruth method not found');
  assert.match(slice, /'resolved_device'/, "BUG: waitForResolvedDeviceTruth must listen for the 'resolved_device' truth event");
  assert.match(
    slice,
    /setTimeout/,
    'BUG: waitForResolvedDeviceTruth must bound its wait with a timeout -- no event within the bound must be treated as failure by the caller',
  );
  assert.match(slice, /10_?000/, 'BUG: expected a ~10s bound per the design requirement');
});

test("Fix iteration 3 (Leak 2 resolution, both sides): discoveryOpenStt dispatches winnerFailed (re-arm, no persist) on a 'bailed' rebind status", () => {
  // Choice: on 'bailed', dispatch winnerFailed rather than a silent no-op.
  // This cannot strand the side or persist a wrong preference: 'winnerFailed'
  // is already one of AudioDiscoveryCoordinator's MUTEX_DEFERRED_EVENTS, so a
  // bail caused by an in-flight mutex (_micRecoveryInProgress /
  // _systemAudioRecoveryInProgress / _defaultInputSwitchInProgress /
  // _defaultOutputSwitchInProgress) gets QUEUED (not dropped) by dispatch()
  // itself and replayed via retryAllDeferred() from the SAME finally block
  // that clears that mutex. A bail caused by quit/meeting-end is a safe
  // no-op in effect -- stopDiscoveryProbes/resetSide already converge that
  // side by the time it would matter.
  const slice = extractMethodBody(src, 'private discoveryOpenStt(');
  assert.ok(slice, 'discoveryOpenStt method not found');

  const micHandlerIdx = slice.indexOf('const handleMicRebindStatus');
  assert.ok(micHandlerIdx >= 0, 'handleMicRebindStatus not found');
  const micHandlerEnd = slice.indexOf('};', micHandlerIdx);
  const micHandlerBody = slice.slice(micHandlerIdx, micHandlerEnd === -1 ? undefined : micHandlerEnd + 2);
  assert.match(micHandlerBody, /'bailed'/, "BUG: mic status handler must reference the 'bailed' status");
  assert.match(
    micHandlerBody,
    /dispatchWinnerFailed\(/,
    'BUG: mic status handler must dispatch winnerFailed for a bailed rebind (re-arm, not a silent no-op that could strand the side)',
  );

  const spkHandlerIdx = slice.indexOf('const handleSpeakerRebindStatus');
  assert.ok(spkHandlerIdx >= 0, 'handleSpeakerRebindStatus not found');
  const spkHandlerEnd = slice.indexOf('};', spkHandlerIdx);
  const spkHandlerBody = slice.slice(spkHandlerIdx, spkHandlerEnd === -1 ? undefined : spkHandlerEnd + 2);
  assert.match(spkHandlerBody, /status\s*===\s*'bailed'/, "BUG: speaker status handler must branch on status === 'bailed'");
  assert.match(spkHandlerBody, /dispatchWinnerFailed\(/, 'BUG: speaker status handler must dispatch winnerFailed for a bailed rebind');
});

test('Requirement 4: coordinator isRecoveryInProgress dep also surfaces _micRecoveryInProgress', () => {
  // Bug: isRecoveryInProgress only OR'd _systemAudioRecoveryInProgress, so
  // confirmTimeout/winnerFailed dispatches were never deferred while MIC
  // recovery (setupMicRecoveryHandler) was mid-flight.
  const idx = src.indexOf('isRecoveryInProgress: () =>');
  assert.ok(idx >= 0, 'isRecoveryInProgress dep definition not found');
  const line = src.slice(idx, src.indexOf('\n', idx));
  assert.match(line, /_micRecoveryInProgress/, 'BUG: isRecoveryInProgress dep must also OR in this._micRecoveryInProgress');
  assert.match(line, /_systemAudioRecoveryInProgress/, 'sanity: must still reference _systemAudioRecoveryInProgress');
});

test('Issue 2 (CRITICAL): discoveryOpenCandidates closes+replaces a stale probe instead of silently skipping it on re-arm', () => {
  // Bug: `if (probes.has(deviceId)) continue;` treated ANY existing map entry
  // as "already open and fine", so a leaked/orphaned probe from a side that
  // never got torn down was never replaced -- discovery would silently
  // proceed with a stale native handle instead of a fresh candidate.
  const slice = extractMethodBody(src, 'private discoveryOpenCandidates(');
  assert.ok(slice, 'discoveryOpenCandidates method not found');
  assert.ok(
    !/if\s*\(\s*probes\.has\(deviceId\)\s*\)\s*continue;/.test(slice),
    'BUG: discoveryOpenCandidates must not silently skip re-opening a candidate just because a (possibly stale/leaked) probe entry already exists for it',
  );
});

test('auto-detected and calendar starts without audio metadata reconfigure from remembered devices before lazy setup', () => {
  const slice = extractMethodBody(src, 'public async startMeeting(');
  assert.ok(slice, 'startMeeting method not found');

  const explicitIdx = slice.indexOf('if (metadata?.audio) {');
  assert.ok(explicitIdx >= 0, 'explicit metadata.audio branch not found');

  const fallbackHeader =
    /}\s*else if \((metadata\?\.source === 'auto-detected' \|\| metadata\?\.source === 'calendar')\) \{/;
  const fallbackMatch = fallbackHeader.exec(slice);
  assert.ok(fallbackMatch, 'missing source-gated fallback for auto-detected/calendar starts without metadata.audio');
  assert.ok(explicitIdx < fallbackMatch.index, 'explicit metadata.audio branch must remain first and authoritative');

  const fallbackIdx = fallbackMatch.index;
  const setupIdx = slice.indexOf('await this.setupSystemAudioPipeline();', fallbackIdx);
  assert.ok(setupIdx > fallbackIdx, 'fallback reconfiguration must run before setupSystemAudioPipeline()');
  const fallbackSlice = slice.slice(fallbackIdx, setupIdx);
  assert.match(
    fallbackSlice,
    /await this\.reconfigureAudio\(\s*this\._lastRequestedInputDeviceId \?\? 'auto',\s*this\._lastRequestedOutputDeviceId \?\? 'auto',?\s*\);/,
    "fallback must use remembered input/output device ids with an exact per-side 'auto' fallback",
  );

  const qualifies = Function('metadata', `return ${fallbackMatch[1]};`);
  assert.equal(qualifies({ source: 'auto-detected' }), true, 'auto-detected starts must qualify');
  assert.equal(qualifies({ source: 'calendar' }), true, 'calendar starts must qualify');
  assert.equal(qualifies({ source: 'manual' }), false, 'manual starts must not qualify');
  assert.equal(qualifies({}), false, 'empty metadata must not qualify');
  assert.equal(qualifies(undefined), false, 'missing metadata/source must not qualify');
});

test('explicit startMeeting audio remains authoritative and seeds proven state before reconfiguration', () => {
  const slice = extractMethodBody(src, 'public async startMeeting(');
  assert.ok(slice, 'startMeeting method not found');

  const explicitIdx = slice.indexOf('if (metadata?.audio) {');
  const fallbackIdx = slice.search(/}\s*else if \(metadata\?\.source === 'auto-detected'/);
  assert.ok(explicitIdx >= 0, 'explicit metadata.audio branch not found');
  assert.ok(fallbackIdx > explicitIdx, 'explicit metadata.audio branch must precede the source-gated fallback');

  const explicitSlice = slice.slice(explicitIdx, fallbackIdx);
  const inputProvenIdx = explicitSlice.indexOf('this.provenState.mic = metadata.audio.inputProven');
  const outputProvenIdx = explicitSlice.indexOf('this.provenState.speaker = metadata.audio.outputProven');
  const reconfigureIdx = explicitSlice.indexOf(
    'await this.reconfigureAudio(metadata.audio.inputDeviceId, metadata.audio.outputDeviceId);',
  );
  assert.ok(inputProvenIdx >= 0, 'explicit inputProven seeding must remain');
  assert.ok(outputProvenIdx >= 0, 'explicit outputProven seeding must remain');
  assert.ok(reconfigureIdx > inputProvenIdx, 'input proven-state seeding must happen before explicit reconfiguration');
  assert.ok(reconfigureIdx > outputProvenIdx, 'output proven-state seeding must happen before explicit reconfiguration');
});

test('auto-start fallback retains cancellation safety and refreshes audio/STT/RAG ownership', () => {
  const slice = extractMethodBody(src, 'public async startMeeting(');
  assert.ok(slice, 'startMeeting method not found');

  const fallbackIdx = slice.search(/}\s*else if \(metadata\?\.source === 'auto-detected'/);
  const setupIdx = slice.indexOf('await this.setupSystemAudioPipeline();', fallbackIdx);
  assert.ok(fallbackIdx >= 0, 'source-gated fallback not found');
  assert.ok(setupIdx > fallbackIdx, 'setupSystemAudioPipeline must follow the fallback');
  const fallbackSlice = slice.slice(fallbackIdx, setupIdx);

  assert.match(
    fallbackSlice,
    /if \(!isCurrentMeeting\(\)\) \{\s*abortStaleAudioInit\(\);\s*return;\s*\}/,
    'fallback must abort stale initialization after awaiting reconfigureAudio',
  );
  for (const assignment of [
    'systemCaptureOwnedByInit = this.systemAudioCapture;',
    'microphoneCaptureOwnedByInit = this.microphoneCapture;',
    'systemSttOwnedByInit = this.googleSTT;',
    'userSttOwnedByInit = this.googleSTT_User;',
    'ragManagerOwnedByInit = this.ragManager;',
  ]) {
    assert.ok(fallbackSlice.includes(assignment), `fallback must refresh ownership: ${assignment}`);
  }
});
