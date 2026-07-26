// Structural guard: ALL overlay-family windows (overlay, settings popup,
// model selector) must write --overlay-opacity and subscribe to the live
// overlay-opacity-changed IPC. Before this fix the two popup windows
// early-returned on `if (!isOverlayWindow)` and rendered forever at the
// CSS default 0.65 regardless of the user's slider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const src = readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');

test('App.tsx defines the overlay-family window set', () => {
  assert.match(src, /const isOverlayFamilyWindow = isOverlayWindow \|\| isSettingsWindow \|\| isModelSelectorWindow;/);
});

test('the --overlay-opacity writer effect covers the whole family', () => {
  assert.match(src, /if \(!isOverlayFamilyWindow\) return;\s*\n\s*document\.documentElement\.style\.setProperty\('--overlay-opacity'/,
    'BUG: the setProperty effect must gate on isOverlayFamilyWindow');
});

test('the live opacity IPC listener covers the whole family', () => {
  assert.match(src, /if \(!isOverlayFamilyWindow\) return;\s*\n\s*const removeOpacityListener/,
    'BUG: the onOverlayOpacityChanged effect must gate on isOverlayFamilyWindow');
});
