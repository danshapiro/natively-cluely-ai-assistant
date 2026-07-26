// Guards for the shortcut-chip fallback fix (docs/plans/2026-07-26-atkinson-font-followups.md).
// ShortcutConfig fields are always string[] — empty arrays are truthy, so
// `shortcuts.x || fallback` NEVER engaged and cleared/unset keybinds rendered
// zero <kbd> chips ("or  for selective screenshot"). All chip render sites
// must route through the length-safe, platform-normalizing displayShortcutKeys
// helper (src/lib/shortcutDisplay.mjs), which is unit-tested separately in
// src/lib/__tests__/shortcutDisplay.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function* walkSources(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walkSources(p);
        else if (/\.(ts|tsx)$/.test(entry.name)) yield p;
    }
}

test('no shortcuts.<x> || fallback patterns remain (empty arrays are truthy — the fallback never engaged)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/shortcuts\.[A-Za-z]+\s*\|\|/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: `shortcuts.x || fallback` is dead code (ShortcutConfig fields are always arrays); use displayShortcutKeys(shortcuts.x, SHORTCUT_FALLBACK_KEYS.x, isMac)');
});

test('all three chip-rendering components import and use the shared display helper', () => {
    for (const rel of [
        'src/components/IagoInterface.tsx',
        'src/components/SettingsPopup.tsx',
        'src/components/settings/HelpSettings.tsx',
    ]) {
        const text = read(rel);
        assert.ok(text.includes("lib/shortcutDisplay.mjs"),
            `BUG: ${rel} must import from lib/shortcutDisplay.mjs`);
        assert.ok(text.includes('displayShortcutKeys('),
            `BUG: ${rel} must render chips via displayShortcutKeys(...)`);
    }
});

test('the dead getPlatformShortcut normalizer is gone (superseded by shortcutDisplay.mjs)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('getPlatformShortcut')) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: getPlatformShortcut had zero call sites and is superseded by normalizeKeysForPlatform; keeping two normalizers invites drift');
});
