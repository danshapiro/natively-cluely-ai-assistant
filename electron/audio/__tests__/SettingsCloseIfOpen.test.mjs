// Structural guards for the Settings popup close redesign.
// The popup used a per-window 'blur' listener as its ONLY close path —
// unreliable under NSPanel-nonactivating, and spuriously fired by the
// overlay's setFocusable(true) hover churn (popup vanished while the
// pointer travelled from the gear button to the panel). It now mirrors
// ModelSelector: renderer mousedown-capture -> settings:close-if-open IPC,
// guarded by data-settings-toggle. Source-grep style per
// SettingsAnchorDeterministic.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('SettingsWindowHelper: blur is no longer a close path; closeIfOpen exists', () => {
  const src = read('electron/SettingsWindowHelper.ts');
  assert.ok(!/\.on\(\s*['"]blur['"]/.test(src),
    'BUG: per-window blur close must be gone (races with overlay focus churn)');
  assert.match(src, /public closeIfOpen\(\): void/,
    'BUG: closeIfOpen() is the outside-click/app-switch close path');
  assert.match(src, /closeIfOpen[\s\S]*?lastBlurTime\s*=\s*Date\.now\(\)/,
    'BUG: closeIfOpen must arm the 250ms toggle-race guard (lastBlurTime)');
});

test('settings:close-if-open IPC is wired end-to-end', () => {
  assert.match(read('electron/ipcHandlers.ts'), /safeHandle\('settings:close-if-open'/);
  assert.match(read('electron/preload.ts'), /settingsCloseIfOpen:.*settings:close-if-open/s);
  assert.match(read('src/types/electron.d.ts'), /settingsCloseIfOpen: \(\) => Promise<void>/);
});

test('outside-click close is registered in BOTH renderer windows; guard attr on overlay gear ONLY', () => {
  const overlay = read('src/components/IagoInterface.tsx');
  const launcher = read('src/components/Launcher.tsx');
  for (const [name, src] of [['IagoInterface', overlay], ['Launcher', launcher]]) {
    assert.ok(src.includes('settingsCloseIfOpen'), `BUG: ${name} must fire settings:close-if-open on mousedown`);
    assert.ok(src.includes('[data-settings-toggle="true"]'), `BUG: ${name} capture handler must skip the toggle button`);
  }
  // Occurrence counting: the closest() selector string itself contains
  // data-settings-toggle="true", so a bare includes() cannot see the JSX
  // attribute. The overlay gear (the popup's SOLE toggler) must carry it
  // (selector + JSX attribute = 2 occurrences). The launcher gear must
  // NOT: it opens the in-window SettingsOverlay, not the popup, and
  // exempting it would strand a screenshot-restored popup open.
  const count = (src) => src.split('data-settings-toggle="true"').length - 1;
  assert.ok(count(overlay) >= 2, 'BUG: IagoInterface gear button needs the JSX guard attribute');
  assert.equal(count(launcher), 1, 'BUG: Launcher must contain only the selector occurrence — its gear gets NO guard attribute');
});
