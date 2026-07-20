import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

// Brace-matched extraction, mirroring the sibling pattern established in
// AutoSentinelReconfigure.test.mjs -- anchors on the real method body
// (correctly skipping any object-type-literal braces in a multi-line
// parameter list) rather than a fixed offset that could drift.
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

// --- Task 3.10 (design Section 5): "If a pinned device is missing at
// meeting start, that side silently reverts to Auto (re-arms discovery)
// instead of showing the fallback banner." ---

test('missing pinned device at start reverts that side to auto (re-arms discovery)', () => {
  const i = src.indexOf('private async reconfigureAudio');
  const slice = src.slice(i, i + 5000);
  assert.match(slice, /pinnedMissing|revert.*auto|arm.*discovery/i);
});

test('armAudioDiscovery accepts an optional pinnedMissingId and dispatches "pinnedMissing" (not "start") when provided', () => {
  const slice = extractMethodBody(src, 'private armAudioDiscovery(');
  assert.ok(slice, 'armAudioDiscovery method not found');
  assert.match(
    slice,
    /pinnedMissingId/,
    'BUG: armAudioDiscovery must accept a pinnedMissingId option so callers can thread a stale pinned id into the coordinator reset',
  );
  assert.match(
    slice,
    /type:\s*'pinnedMissing'/,
    'BUG: armAudioDiscovery must dispatch a pinnedMissing event (the pure core\'s handlePinnedMissing re-arms and emits state so the pill flips to Auto \u25cf)',
  );
  assert.match(
    slice,
    /resetSide\([^)]*pinnedMissingId/,
    'BUG: the stale pinned id must be threaded into resetSide so the pure core state actually carries pinnedId before pinnedMissing is dispatched',
  );
  // Sanity: the plain 'start' dispatch (genuine 'auto' sentinel arm) must
  // still exist for the non-stale case.
  assert.match(slice, /type:\s*'start'/, 'sanity: plain start-arm path must remain for genuine auto selection');
});

test('reconfigureAudio validates the persisted OUTPUT id and, on staleness, dispatches pinnedMissing instead of the old fallback-to-default broadcast', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  const anchorIdx = slice.indexOf("Persisted output device id");
  assert.ok(anchorIdx >= 0, 'sanity: stale-output warn log must still exist');
  const window = slice.slice(anchorIdx, anchorIdx + 1200);

  assert.match(
    window,
    /armAudioDiscovery\(\s*'speaker'\s*,\s*\{\s*pinnedMissingId/,
    'BUG: a stale pinned OUTPUT id must re-arm discovery via armAudioDiscovery(\'speaker\', { pinnedMissingId: ... }) instead of silently binding \'default\'',
  );
  assert.ok(
    !/fellBack:\s*true,\s*\n\s*reason:\s*'device-not-found'/.test(window),
    "BUG: the old fallback-to-default + fallback-notice ('device-not-found') broadcast must be removed from the meeting-start stale-id check (design Section 5: no fallback banner for this case)",
  );
});

test('reconfigureAudio platform-gates the OUTPUT stale-revert discovery arm on darwin (macOS speaker never probes)', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  const anchorIdx = slice.indexOf('Persisted output device id');
  assert.ok(anchorIdx >= 0, 'sanity: stale-output warn log must still exist');
  const window = slice.slice(anchorIdx, anchorIdx + 1200);

  assert.match(
    window,
    /isDarwin/,
    'BUG: the stale OUTPUT revert branch must check isDarwin -- native openAudioProbe(\'speaker\', ...) is Windows-only, so arming discovery for a stale speaker pin on darwin would race exactly the false-warning bug Issue 3 already fixed for the plain Auto path',
  );

  const darwinMatch = window.match(/if\s*\(\s*isDarwin\s*\)\s*\{/);
  assert.ok(darwinMatch, 'BUG: expected an `if (isDarwin) { ... }` branch guarding the stale speaker revert');
  const darwinBranchStart = window.indexOf(darwinMatch[0]);
  const elseIdx = window.indexOf('} else {', darwinBranchStart);
  assert.ok(elseIdx >= 0, 'BUG: expected an else branch (non-darwin) that arms discovery for the stale speaker pin');
  const darwinBranch = window.slice(darwinBranchStart, elseIdx);
  const nonDarwinBranch = window.slice(elseIdx, elseIdx + 400);

  assert.ok(
    !/armAudioDiscovery\('speaker'/.test(darwinBranch),
    'BUG: the darwin branch must NOT arm probe-based speaker discovery -- it must fall through to the existing follow-default (normalizeDeviceId) path instead',
  );
  assert.match(
    nonDarwinBranch,
    /armAudioDiscovery\('speaker'/,
    'BUG: the non-darwin branch must arm speaker discovery for the stale pinned device',
  );
});

test('reconfigureAudio adds symmetric stale-INPUT (mic) validation that reverts to Auto (parity with output)', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  assert.match(
    slice,
    /liveInputDevices/,
    'BUG: reconfigureAudio must enumerate live input devices to validate a persisted pinned mic id, mirroring the existing liveOutputDevices validation',
  );

  const anchorIdx = slice.indexOf('Persisted input device id');
  assert.ok(anchorIdx >= 0, 'BUG: expected a stale-input warn log (mirroring the stale-output warn log) -- input-side stale-pin validation appears to be missing');
  const window = slice.slice(anchorIdx, anchorIdx + 900);

  assert.match(
    window,
    /armAudioDiscovery\(\s*'mic'\s*,\s*\{\s*pinnedMissingId/,
    'BUG: a stale pinned INPUT id must re-arm discovery via armAudioDiscovery(\'mic\', { pinnedMissingId: ... }), symmetric with the output side',
  );
  // Mic-side probe discovery is not platform-gated (unlike speaker, whose
  // native probe is Windows-only) -- the revert must not be wrapped in an
  // isDarwin conditional.
  assert.ok(
    !/if\s*\(\s*isDarwin\s*\)/.test(window),
    'BUG: the stale-input (mic) revert must NOT be platform-gated on darwin -- mic-side probe discovery has no such native restriction',
  );
});

test('neither stale-revert branch (mic or speaker) broadcasts the fallback banner (broadcastDeviceSelection)', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  const outputAnchor = slice.indexOf('Persisted output device id');
  const inputAnchor = slice.indexOf('Persisted input device id');
  assert.ok(outputAnchor >= 0 && inputAnchor >= 0, 'sanity: both stale-id warn logs must exist');

  // Bound each branch's window to just before the NEXT top-level statement
  // that is known to follow (the I/O conflict check), so a bare
  // broadcastDeviceSelection call check doesn't accidentally spill into
  // unrelated later code.
  const conflictAnchor = slice.indexOf('checkSameInputOutputDevice(wantedInput, wantedOutput)');
  assert.ok(conflictAnchor > outputAnchor && conflictAnchor > inputAnchor, 'sanity: I/O conflict check must follow both stale-id blocks');

  const firstAnchor = Math.min(outputAnchor, inputAnchor);
  const combinedWindow = slice.slice(firstAnchor, conflictAnchor);

  assert.ok(
    !/broadcastDeviceSelection\(/.test(combinedWindow),
    'BUG: design Section 5 says the stale-pinned revert to Auto must be SILENT -- no fallback banner (broadcastDeviceSelection) may fire from either stale-id branch',
  );
});

test('the stale-revert persistence write reuses the discovery-latched channel with value \'auto\' for both sides', () => {
  const slice = extractMethodBody(src, 'private async reconfigureAudio(');
  assert.ok(slice, 'reconfigureAudio method not found');

  const outputAnchor = slice.indexOf('Persisted output device id');
  const inputAnchor = slice.indexOf('Persisted input device id');
  assert.ok(outputAnchor >= 0 && inputAnchor >= 0, 'sanity: both stale-id warn logs must exist');

  const outputWindow = slice.slice(outputAnchor, inputAnchor);
  const inputWindow = slice.slice(inputAnchor, inputAnchor + 1700);

  // Either a direct sendToSettingsSurfaces('discovery-latched', ...) call or
  // a shared helper method call is acceptable -- resolve a helper call to
  // its own definition in main.ts if used, so the assertion holds either way.
  const resolveDiscoveryLatchedAuto = (window, label) => {
    if (/sendToSettingsSurfaces\(\s*'discovery-latched'/.test(window) && /value:\s*'auto'/.test(window)) {
      return true;
    }
    const helperCallMatch = window.match(/this\.(\w+)\(\s*'(?:mic|speaker)'\s*\)/);
    if (helperCallMatch) {
      const helperBody = extractMethodBody(src, `private ${helperCallMatch[1]}(`);
      if (helperBody && /discovery-latched/.test(helperBody) && /'auto'/.test(helperBody)) {
        return true;
      }
    }
    return false;
  };

  assert.ok(
    resolveDiscoveryLatchedAuto(outputWindow, 'output'),
    "BUG: the stale OUTPUT revert must persist 'auto' via the existing discovery-latched channel (directly or via a helper) so the revert survives restarts",
  );
  assert.ok(
    resolveDiscoveryLatchedAuto(inputWindow, 'input'),
    "BUG: the stale INPUT revert must persist 'auto' via the existing discovery-latched channel (directly or via a helper) so the revert survives restarts",
  );
});
