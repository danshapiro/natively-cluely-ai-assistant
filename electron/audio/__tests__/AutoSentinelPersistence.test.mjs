// Static source-assertion test for the 'auto' sentinel persistence path
// (Task 3.7, design Section 5): the one-time 'default'->'auto' migration,
// the Reset button re-arming discovery by writing 'auto' (not the bare
// 'default' sentinel), App.tsx passing the 'auto' sentinel through
// untouched to startMeeting, and the renderer subscribing to the
// discovery-latched event to persist the latch (Part B handoff -- main
// broadcasts discovery-latched; the renderer write was never wired up).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

test('one-time default->auto migration flag exists', () => {
  const s = read('src/components/SettingsOverlay.tsx');
  assert.match(s, /deviceAutoMigrated_v1|inputOutputAutoMigrated_v1/);
  assert.match(s, /'auto'/);
});

test('Reset button writes auto (re-arms discovery), not bare default', () => {
  const s = read('src/components/SettingsOverlay.tsx');
  // Anchor on the fallback-banner Reset button's onClick handler body
  // specifically -- "deviceFallbackNotice.kind === 'input'" also appears
  // earlier in the banner's display text, so match the `if (...)` form that
  // is unique to the onClick handler.
  const i = s.indexOf("if (deviceFallbackNotice.kind === 'input')");
  assert.notEqual(i, -1, 'could not locate Reset button onClick handler');
  const slice = s.slice(Math.max(0, i - 200), i + 600);
  assert.match(slice, /localStorage\.setItem\('preferred(Input|Output)DeviceId',\s*'auto'\)/);
  assert.doesNotMatch(slice, /localStorage\.removeItem\('preferred(Input|Output)DeviceId'\)/);
});

test('App start-meeting passes the auto sentinel through untouched', () => {
  const a = read('src/App.tsx');
  const i = a.indexOf('preferredInputDeviceId');
  const slice = a.slice(i, i + 1200);
  assert.doesNotMatch(slice, /=== 'auto'\s*\?\s*''/);
});

test('renderer subscribes to discovery-latched and persists the carried preference', () => {
  const pre = read('electron/preload.ts');
  assert.match(pre, /onDiscoveryLatched/);
  assert.match(pre, /ipcRenderer\.on\('discovery-latched'/);

  const dts = read('src/types/electron.d.ts');
  assert.match(dts, /onDiscoveryLatched/);

  const s = read('src/components/SettingsOverlay.tsx');
  assert.match(s, /onDiscoveryLatched/);
  const i = s.indexOf('onDiscoveryLatched');
  const slice = s.slice(i, i + 600);
  assert.match(slice, /localStorage\.setItem\(\s*side === 'mic' \? 'preferredInputDeviceId' : 'preferredOutputDeviceId'/);
});
