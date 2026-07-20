import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const s = readFileSync(path.resolve(__dirname, '../../../src/components/SettingsOverlay.tsx'), 'utf8');

// Brace-matched extraction, mirroring AutoSentinelReconfigure.test.mjs's helper --
// anchors a slice to the actual construct rather than a fixed offset that
// could drift as the file changes.
function extractFrom(source, marker, openChar = '{', closeChar = '}', fromIndex = 0) {
  const i = source.indexOf(marker, fromIndex);
  assert.notEqual(i, -1, `marker not found: ${marker}`);
  const bodyStart = source.indexOf(openChar, i);
  let depth = 0;
  let end = bodyStart;
  for (let idx = bodyStart; idx < source.length; idx++) {
    if (source[idx] === openChar) depth++;
    else if (source[idx] === closeChar) {
      depth--;
      if (depth === 0) {
        end = idx;
        break;
      }
    }
  }
  return source.slice(i, end + 1);
}

// --- (a) Both selector option lists offer a real "Auto" entry ---
// NOTE: the plan's original assertion (counting raw "'auto'" occurrences)
// would pass vacuously -- 'auto' already appears >2 times from Tasks
// 3.7/3.10's discovery/migration/revert plumbing. These assertions instead
// pin the actual option-list construction: a function that builds an entry
// with deviceId 'auto' and an "Auto" label, used by BOTH the input and
// output CustomSelect option lists.
test('a reusable auto-option builder exists with deviceId "auto" and an Auto label', () => {
  const i = s.indexOf('withAutoOption');
  assert.notEqual(i, -1, 'expected a withAutoOption (or equivalent) helper building the Auto entry');
  const fn = extractFrom(s, 'const withAutoOption');
  assert.match(fn, /deviceId:\s*'auto'/, 'Auto entry must use deviceId \'auto\' so CustomSelect.find() resolves it');
  assert.match(fn, /label:\s*['"`][^'"`]*Auto[^'"`]*['"`]/, 'Auto entry must have a label containing "Auto"');
});

test('the input device selector prepends the Auto option to its option list', () => {
  assert.match(s, /options=\{withAutoOption\(inputDevices,\s*'audioinput'\)\}/,
    'Input Device CustomSelect must pass its options through withAutoOption');
});

test('the output device selector prepends the Auto option to its option list', () => {
  assert.match(s, /options=\{withAutoOption\(outputDevices,\s*'audiooutput'\)\}/,
    'Output Device CustomSelect must pass its options through withAutoOption');
});

// --- (b) loadDevices/save-restore treats stored 'auto' as a valid selected
// value, not a missing device that falls back to devices[0] ---
// Pre-fix: `if (savedInput && inputs.find(d => d.id === savedInput))` never
// matches 'auto' (no real device has that id), so the `else if` branch
// unconditionally overwrote the freshly-migrated/Reset 'auto' sentinel with
// inputs[0].id on the very next render -- silently defeating discovery
// before the user ever saw the selector.
test('loadDevices restores a stored "auto" selection without falling back to devices[0]', () => {
  const loadDevices = extractFrom(s, 'const loadDevices = async () => {', '{', '}');
  assert.match(
    loadDevices,
    /savedInput\s*===\s*'auto'/,
    'loadDevices must special-case savedInput === \'auto\' as a valid restore target',
  );
  assert.match(
    loadDevices,
    /savedOutput\s*===\s*'auto'/,
    'loadDevices must special-case savedOutput === \'auto\' as a valid restore target',
  );
});

// --- (c) Selecting Auto persists 'auto' to the right key, and the live
// mid-meeting device-setter path is handled honestly for 'auto' ---
// Investigation: main's setOutputDevice -> rebindSystemAudioCapture passes
// targetDeviceId straight to createSystemAudioCapture(targetDeviceId) --
// there is no 'auto' special-case anywhere in that call chain (only
// reconfigureAudio, the full meeting-start path, understands the sentinel).
// A live 'auto' set would therefore be treated as a literal, nonexistent
// device id: it fails open, and rebindSystemAudioCapture's catch-less path
// still broadcasts device-selection-applied with fellBack semantics --
// showing a bogus "auto couldn't be opened" fallback notice instead of
// re-arming discovery. Calling the live setter with 'auto' is actively
// wrong, not just unimplemented, so the onChange handler must persist the
// preference and skip the live IPC call for 'auto', leaving a loud TODO
// naming the Phase 4 pill work that will teach main to handle it.
test('picking Auto on the output selector persists it and skips the (unsafe) live setOutputDevice call', () => {
  const marker = 'label="Output Device"';
  const from = s.indexOf(marker);
  assert.notEqual(from, -1, 'Output Device selector not found');
  const onChangeMarker = 'onChange={(id) => {';
  const onChangeStart = s.indexOf(onChangeMarker, from);
  assert.notEqual(onChangeStart, -1, 'Output Device onChange handler not found');
  const body = extractFrom(s, onChangeMarker, '{', '}', from);
  // still persists regardless of value
  assert.match(body, /localStorage\.setItem\('preferredOutputDeviceId',\s*id\)/);
  const persistIdx = body.indexOf("localStorage.setItem('preferredOutputDeviceId', id)");
  const guardMatch = body.match(/if\s*\(\s*id\s*===\s*'auto'\s*\)\s*return;/);
  assert.ok(guardMatch, 'expected an `if (id === \'auto\') return;` guard before the live setOutputDevice call');
  const guardIdx = body.indexOf(guardMatch[0]);
  // Search for the actual IPC invocation, not just any mention of the name --
  // the surrounding doc comment discussing WHY the guard exists legitimately
  // mentions "setOutputDevice" too, ahead of the guard itself.
  const liveCallIdx = body.indexOf('electronAPI?.setOutputDevice?.(id)');
  assert.ok(persistIdx < guardIdx, 'persistence must happen even for Auto (guard must come after the localStorage write)');
  assert.ok(guardIdx < liveCallIdx, 'the auto guard must return before reaching the live setOutputDevice IPC call');
  assert.match(body, /Phase 4/, 'expected a loud TODO naming the Phase 4 pill work for live auto re-arm');
});
