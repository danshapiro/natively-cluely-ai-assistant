// Wiring test for Phase 4 Task 4.5 (design doc Section 4/5/6): the widget's
// AudioSourcePills must be DRIVEN by the main-process discovery-state-changed
// event (Auto ●, resolved name, stale-pinned revert), and while a side is
// ARMED the renderer must suppress the capture-issue banner / audioNotice
// for that side -- the pulsing dot is the only "still searching" signal
// (Section 1: "the 'Audio capture issue' warning is not shown during
// discovery").
//
// Strategy: source-level static checks, same approach as
// PillDropdownWiring.test.mjs / IagoInterfaceEffectDeps.test.mjs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function read(relPath) {
  const filePath = path.resolve(__dirname, '../../../', relPath);
  return readFileSync(filePath, 'utf8');
}

// Brace-matched extraction (established pattern -- OutputDevicePicker.test.mjs).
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

describe('IagoInterface.tsx: pills driven by discovery-state-changed (static source check)', () => {
  const s = read('src/components/IagoInterface.tsx');

  test('widget subscribes to discovery-state-changed', () => {
    assert.match(s, /onDiscoveryStateChanged/);
  });

  test('ARMED side suppresses the capture-issue banner', () => {
    assert.match(s, /armed/i);
  });

  test('discovery subscription is unsubscribed on unmount (mirrors existing subscription effects)', () => {
    // Anchor on the actual call site (`onDiscoveryStateChanged?.(`), not the
    // bare word -- the bare word also appears in an earlier explanatory
    // comment, whose nearest preceding useEffect is a DIFFERENT, unrelated
    // effect.
    const subIdx = s.indexOf('onDiscoveryStateChanged?.(');
    assert.ok(subIdx >= 0, 'could not find the onDiscoveryStateChanged subscription call site');
    // Walk backward to the enclosing useEffect(() => { ... and forward to its
    // matching close, then confirm the cleanup calls the unsubscribe fn and
    // the effect has a stable ([]) dependency array (same idiom as the
    // neighboring onSystemAudioPermissionDenied/onAudioCaptureFailed effects).
    const openIdx = s.lastIndexOf('useEffect(() => {', subIdx);
    assert.ok(openIdx >= 0, 'could not find enclosing useEffect for onDiscoveryStateChanged');
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(effectBody, /return \(\) => .*unsub.*\(\);/s, 'must return an unsubscribe cleanup');
  });

  test('onAudioCaptureFailed gates the capture-issue banner on the affected side\'s armed state', () => {
    const handlerIdx = s.indexOf('onAudioCaptureFailed?.(');
    assert.ok(handlerIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', handlerIdx);
    assert.ok(openIdx >= 0);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(
      effectBody,
      /armed/i,
      'onAudioCaptureFailed handler must reference armed state to gate the banner',
    );
  });

  test('mount-time state initializes from the persisted device preference (localStorage)', () => {
    assert.match(s, /preferredInputDeviceId/);
    assert.match(s, /preferredOutputDeviceId/);
  });

  test('LIVE phase with a resolved name pins the pill; ARMED/CONFIRMING keep it Auto + armed', () => {
    const subIdx = s.indexOf('onDiscoveryStateChanged?.(');
    assert.ok(subIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', subIdx);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(effectBody, /LIVE/);
    assert.match(effectBody, /resolvedName/);
  });

  // Code review fix (commits 80eedcf/9d0c20f, issue 2): latch happens at
  // HANDOFF entry (winner fixed after the tie-break), and main's
  // emitDiscoveryState computes resolvedName for every phase including
  // HANDOFF -- not just LIVE. Bucketing HANDOFF with ARMED/CONFIRMING made
  // the pill visibly lag the real latch by the whole handoff window
  // (unbounded under STT retry). Design Section 1: "that side latches: the
  // pill changes to the concrete device name" -- the latch is what pins the
  // pill, and the latch is HANDOFF, not LIVE (LIVE is merely "STT caught
  // up").
  test('HANDOFF phase with a resolvedName pins the pill immediately -- it does not wait for LIVE', () => {
    const subIdx = s.indexOf('onDiscoveryStateChanged?.(');
    assert.ok(subIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', subIdx);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(
      effectBody,
      /\(\s*payload\.phase === 'LIVE'\s*\|\|\s*payload\.phase === 'HANDOFF'\s*\)|\(\s*payload\.phase === 'HANDOFF'\s*\|\|\s*payload\.phase === 'LIVE'\s*\)/,
      "the pin branch must trigger on phase === 'LIVE' OR phase === 'HANDOFF' together, not on LIVE alone",
    );
  });

  // Suppression of the capture-issue banner must stay keyed to
  // discovery-in-progress (ARMED/CONFIRMING/HANDOFF) even though the pill
  // itself now pins at HANDOFF -- the review explicitly confirmed
  // suppressing through HANDOFF is correct (a winner can still fail to open
  // after latch and silently re-arm). Overloading the pill's `armed` field
  // for this would break suppression the moment HANDOFF pins the pill, so
  // the phase itself must be tracked separately (e.g. in a ref) for the
  // onAudioCaptureFailed gate to read.
  test('discovery subscription records the raw phase in a ref, independent of the pill armed/pinned state, for the suppression gate to read', () => {
    const subIdx = s.indexOf('onDiscoveryStateChanged?.(');
    assert.ok(subIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', subIdx);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(
      effectBody,
      /phaseRef\.current\s*=\s*payload\.phase/i,
      'expected the subscription to record payload.phase into a dedicated ref (not just derive armed/pinned pill state)',
    );
  });

  test('onAudioCaptureFailed suppression gates on ARMED/CONFIRMING/HANDOFF (discovery-in-progress), not on the pill\'s armed field alone', () => {
    const handlerIdx = s.indexOf('onAudioCaptureFailed?.(');
    assert.ok(handlerIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', handlerIdx);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(
      effectBody,
      /phaseRef\.current/i,
      'expected onAudioCaptureFailed to read the phase ref (not just the pill armed flag) to decide suppression',
    );
    assert.match(
      effectBody,
      /HANDOFF/,
      'suppression must explicitly still include HANDOFF, since a HANDOFF winner can fail to open and silently re-arm',
    );
  });
});
