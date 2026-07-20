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
