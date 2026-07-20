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

test('Issue 1 (CRITICAL): discoveryOpenStt dispatches resolved ONLY after a successful rebind, and winnerFailed on rebind failure', () => {
  // Bug: 'resolved' was dispatched synchronously right after firing the
  // rebind (`void this.rebindMicrophoneCapture(...).catch(...)`), regardless
  // of whether the rebind actually succeeded. Persist+broadcast fired for a
  // device that might never open, and a real rebind failure was only
  // console.error'd -- the coordinator stayed stuck in LIVE with a wrong
  // persisted preference, never re-arming (design Section 3: "persisted
  // preference is not written until a winner survives to LIVE").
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

  assert.match(micThenBody, /type:\s*'resolved'/, 'BUG: mic-side success continuation must dispatch resolved');
  assert.match(spkThenBody, /type:\s*'resolved'/, 'BUG: speaker-side success continuation must dispatch resolved');
  assert.match(micCatchBody, /type:\s*'winnerFailed'/, 'BUG: mic-side failure continuation must dispatch winnerFailed');
  assert.match(spkCatchBody, /type:\s*'winnerFailed'/, 'BUG: speaker-side failure continuation must dispatch winnerFailed');

  // 'resolved' must never appear OUTSIDE the success continuation(s) --
  // i.e. no unconditional/synchronous dispatch alongside firing the rebind.
  const resolvedCount = (slice.match(/type:\s*'resolved'/g) || []).length;
  assert.equal(
    resolvedCount,
    1,
    `BUG: 'resolved' must be dispatched only from the shared/duplicated success continuation body (found ${resolvedCount} occurrences of the literal) -- it must not fire before the rebind promise settles`,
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
  const nearby = src.slice(anchorIdx, anchorIdx + 1200);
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
  const guardDefMatch = slice.match(new RegExp(`const\\s+${guardName}\\s*=\\s*([^;]+);`));
  assert.ok(guardDefMatch, `BUG: expected a \`const ${guardName} = ...;\` definition for the speaker-arm guard`);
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
