// Structural guards against dead paint on the detached popup panels.
// bg-[#1E1E1E]/80 / bg-[#F3F4F6]/92 were silently overridden by
// .overlay-shell-surface (later source order; !important in modern skin)
// — dead classes that invite regressions. IagoInterfaceCard.tsx was an
// unreachable dead component (zero imports) — context poison, removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('popup panels rely on the token class alone (no hardcoded fills)', () => {
  for (const rel of ['src/components/SettingsPopup.tsx', 'src/components/ModelSelectorWindow.tsx']) {
    const src = read(rel);
    assert.ok(!src.includes('bg-[#1E1E1E]/80'), `BUG: dead dark fill in ${rel}`);
    assert.ok(!src.includes('bg-[#F3F4F6]/92'), `BUG: dead light fill in ${rel}`);
    assert.ok(src.includes('overlay-shell-surface'), `${rel} keeps the token class`);
  }
});

test('IagoInterfaceCard is deleted and unreferenced', () => {
  assert.ok(!existsSync(path.join(ROOT, 'src/components/IagoInterfaceCard.tsx')), 'BUG: dead component must be deleted');
  assert.ok(!read('electron/audio/__tests__/AccentGoldCrimson.test.mjs').includes('IagoInterfaceCard'),
    'BUG: the accent sweep must not reference the deleted file');
  assert.ok(!read('src/index.css').includes('IagoInterfaceCard'),
    'BUG: css prose comment must not reference the deleted component');
});
