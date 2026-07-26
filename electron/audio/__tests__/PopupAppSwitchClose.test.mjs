// Structural guards for the app-level popup close-on-app-switch handler.
// ModelSelectorWindowHelper's close-path comment promised a main.ts
// 'browser-window-blur' / 'did-resign-active' subscription that was never
// implemented — the model selector stayed open when the user clicked into
// another application. This guard fails loudly if the handler (or the
// comment honesty) regresses. Source-grep style per repo convention; an
// import-from-main behavioral test is impossible (main.ts has heavy
// load-time side effects — see StealthIpcHandlerRegistration.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('main.ts registers the app-level popup close handler', () => {
  const src = read('electron/main.ts');
  assert.match(src, /app\.on\('browser-window-blur'/, 'BUG: browser-window-blur handler missing');
  assert.match(src, /BrowserWindow\.getFocusedWindow\(\)\s*===\s*null/, 'BUG: must close only when focus left the app');
  assert.match(src, /did-resign-active/, 'BUG: macOS needs did-resign-active (nonactivating panels never blur)');
  assert.match(src, /settingsWindowHelper\.closeIfOpen\(\)/, 'BUG: must close the settings popup');
  assert.match(src, /modelSelectorWindowHelper[\s\S]{0,200}?hideWindow\(\)/, 'BUG: must close the model selector');
});

test('ModelSelectorWindowHelper comments no longer describe nonexistent close paths', () => {
  const src = read('electron/ModelSelectorWindowHelper.ts');
  assert.ok(!src.includes("model selector also uses `on('blur')`"),
    'BUG: stale ready-to-show comment describes a blur handler that does not exist');
});
