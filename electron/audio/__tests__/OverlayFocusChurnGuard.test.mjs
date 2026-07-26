// Structural guard: syncOverlayInteractionPolicy must not flip
// setFocusable(true) on the overlay while the settings popup is visible.
// That flip fires as the pointer crosses painted overlay content en route
// to the popup; on Windows, Electron's SetFocusable unconditionally
// Deactivates the widget, shoving foreground focus away from the popup —
// before Task 4 that blur-closed it, and it remains pointless focus
// churn while the panel is open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const source = readFileSync(path.join(ROOT, 'electron/WindowHelper.ts'), 'utf8');

test('syncOverlayInteractionPolicy guards setFocusable(true) on settings visibility', () => {
  const start = source.indexOf('public syncOverlayInteractionPolicy');
  assert.ok(start > -1, 'method exists');
  const body = source.slice(start, source.indexOf('\n  }', start));
  assert.match(body, /settingsWindowHelper[\s\S]*?getSettingsWindow\(\)[\s\S]*?setFocusable\(true\)/,
    'BUG: setFocusable(true) must be gated on the settings window NOT being visible');
});
