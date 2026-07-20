// Wiring test for Phase 4 Task 4.4 (design doc Section 4): AudioSourcePills
// mounted in the widget, device dropdown reusing the tab-picker's
// overlay-dropdown-surface idiom, and a manual pick performing a live
// rebind (setInputDevice/setOutputDevice) plus persisting -- with an
// 'auto' option that must NOT be passed to the live setters (mirrors
// SettingsOverlay's output-device onChange guard).
//
// Strategy: source-level static checks, same approach as
// TwoLineTranscriptWiring.test.mjs / OutputDevicePicker.test.mjs --
// rendering this multi-thousand-line component in RTL would require a
// prohibitively large IPC/electronAPI mock surface.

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

// Brace-matched extraction (established pattern -- OutputDevicePicker.test.mjs):
// depth-matches from the first `{` at/after fromIdx to its balanced close, so
// growth inside the block never truncates the returned slice.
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

describe('IagoInterface.tsx: pill device picker wiring (static source check)', () => {
  const s = read('src/components/IagoInterface.tsx');

  test('pills are mounted in the widget', () => {
    assert.match(s, /AudioSourcePills/);
  });

  test('device picker reuses the existing overlay-dropdown idiom', () => {
    assert.match(s, /overlay-dropdown-surface/);
  });

  test('manual pick calls the live-rebind IPCs and includes an Auto option', () => {
    assert.match(s, /setInputDevice\(/);
    assert.match(s, /setOutputDevice\(/);
    assert.match(s, /'auto'/);
  });

  test("'auto' pick persists only -- it must not reach the live setInputDevice/setOutputDevice calls", () => {
    const pickFnIdx = s.indexOf('const pickSourceDevice');
    assert.ok(pickFnIdx >= 0, 'could not find pickSourceDevice handler');
    const fnBody = extractBraceBlock(s, s.indexOf('=>', pickFnIdx));

    const autoGuardIdx = fnBody.indexOf("if (id !== 'auto')");
    assert.ok(autoGuardIdx >= 0, "pickSourceDevice must gate live rebind behind an id !== 'auto' check");

    const setInputIdx = fnBody.indexOf('setInputDevice(id)');
    const setOutputIdx = fnBody.indexOf('setOutputDevice(id)');
    assert.ok(setInputIdx >= 0, 'setInputDevice(id) call not found in pickSourceDevice body');
    assert.ok(setOutputIdx >= 0, 'setOutputDevice(id) call not found in pickSourceDevice body');
    assert.ok(autoGuardIdx < setInputIdx, "the 'auto' guard must precede the live setInputDevice call");
    assert.ok(autoGuardIdx < setOutputIdx, "the 'auto' guard must precede the live setOutputDevice call");
  });

  test('manual pick persists to preferredInputDeviceId/preferredOutputDeviceId and mirrors the proven-reset same-device guard', () => {
    const pickFnIdx = s.indexOf('const pickSourceDevice');
    assert.ok(pickFnIdx >= 0);
    const fnBody = extractBraceBlock(s, s.indexOf('=>', pickFnIdx));

    assert.match(fnBody, /preferredInputDeviceId|preferredOutputDeviceId/);
    assert.match(fnBody, /inputProven|outputProven/);
    // Same-device no-reset guard, mirroring SettingsOverlay: only reset the
    // proven flag when the NEW id differs from what's currently persisted.
    assert.match(fnBody, /localStorage\.getItem\([^)]*\)\s*!==\s*id/);
  });

  test('device picker dropdown enumerates devices via getInputDevices/getOutputDevices on open', () => {
    const openFnIdx = s.indexOf('const openSourcePicker');
    assert.ok(openFnIdx >= 0, 'could not find openSourcePicker handler');
    const fnBody = extractBraceBlock(s, s.indexOf('=>', openFnIdx));
    assert.match(fnBody, /getInputDevices/);
    assert.match(fnBody, /getOutputDevices/);
  });

  // Code review fix (commits 80eedcf/9d0c20f, issue 1): the pills row was
  // gated on transcript TEXT already existing, so during the
  // armed-but-nobody-has-spoken state -- design Section 1's "Armed
  // indefinitely... the pill's pulsing dot is the only 'still searching'
  // signal" -- the row (and its pulsing dot) never mounted at all. The gate
  // must also mount the row whenever either side is still armed, regardless
  // of transcript content.
  test('pills row mounts whenever either side is armed, not only when transcript text already exists', () => {
    const pillsIdx = s.indexOf('<AudioSourcePills');
    assert.ok(pillsIdx >= 0, 'could not find the <AudioSourcePills mount site');
    const gateIdx = s.lastIndexOf('{(', pillsIdx);
    assert.ok(gateIdx >= 0, 'could not find the enclosing conditional-render gate for the pills row');
    const gateExpr = s.slice(gateIdx, pillsIdx);
    assert.match(
      gateExpr,
      /micSourceState\.armed/,
      'gate must mount the row while micSourceState.armed is true, even with no transcript text yet',
    );
    assert.match(
      gateExpr,
      /speakerSourceState\.armed/,
      'gate must mount the row while speakerSourceState.armed is true, even with no transcript text yet',
    );
  });
});
