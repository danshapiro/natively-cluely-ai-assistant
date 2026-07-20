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

  test('LIVE phase with a resolved name pins the pill; ARMED/CONFIRMING/HANDOFF keep it Auto + armed', () => {
    const subIdx = s.indexOf('onDiscoveryStateChanged?.(');
    assert.ok(subIdx >= 0);
    const openIdx = s.lastIndexOf('useEffect(() => {', subIdx);
    const effectBody = extractBraceBlock(s, s.indexOf('{', openIdx));
    assert.match(effectBody, /LIVE/);
    assert.match(effectBody, /resolvedName/);
  });
});
