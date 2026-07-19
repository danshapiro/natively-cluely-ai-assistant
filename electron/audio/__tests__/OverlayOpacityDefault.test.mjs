// Regression test for: overlay opacity default should be 100% (fully opaque)
// so a user who never touches the Interface Opacity slider gets a solid
// overlay that reads clearly against any background.
//
// Bug: OVERLAY_OPACITY_DEFAULT was 0.65 (a legacy flat default), and
// getDefaultOverlayOpacity() branched to 0.70 (light theme) / 0.80 (dark
// theme) -- never 1.0. The isUserSet detection in App.tsx and
// SettingsOverlay.tsx compared stored localStorage values against
// OVERLAY_OPACITY_DEFAULT to decide "was this ever explicitly chosen?".
//
// Fix: OVERLAY_OPACITY_DEFAULT is now OVERLAY_OPACITY_MAX (1.0), and
// getDefaultOverlayOpacity() returns it unconditionally (no more per-theme
// branching -- 100% reads fine in both themes). A new
// OVERLAY_OPACITY_LEGACY_DEFAULT (0.65) constant preserves the old
// sentinel value so stored opacities from old installs that were never
// truly user-set still fall through to the new default instead of being
// pinned at 0.65 forever.
//
// Strategy: source-level static checks on src/lib/overlayAppearance.ts,
// src/App.tsx and src/components/SettingsOverlay.tsx. These are TSX/TS
// renderer files with no vitest/jest harness in this repo (only
// electron/**/*.test.mjs via `node --test`), so per repo convention
// (see InterfaceThemeAllowlist.test.mjs) we do static source assertions
// rather than importing/executing the modules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const overlayAppearancePath = path.resolve(__dirname, '../../../src/lib/overlayAppearance.ts');
const appPath = path.resolve(__dirname, '../../../src/App.tsx');
const settingsOverlayPath = path.resolve(__dirname, '../../../src/components/SettingsOverlay.tsx');

const overlayAppearanceSource = readFileSync(overlayAppearancePath, 'utf8');
const appSource = readFileSync(appPath, 'utf8');
const settingsOverlaySource = readFileSync(settingsOverlayPath, 'utf8');

test('OVERLAY_OPACITY_DEFAULT is defined as OVERLAY_OPACITY_MAX (100% / 1.0)', () => {
    const m = /export const OVERLAY_OPACITY_DEFAULT\s*=\s*([^;]+);/.exec(overlayAppearanceSource);
    assert.ok(m, 'could not locate `export const OVERLAY_OPACITY_DEFAULT = ...;` in overlayAppearance.ts');
    assert.equal(
        m[1].trim(),
        'OVERLAY_OPACITY_MAX',
        'BUG: OVERLAY_OPACITY_DEFAULT must equal OVERLAY_OPACITY_MAX (1.0 / 100%) so a user who never ' +
        `touches the opacity slider gets a fully opaque overlay. Found: \`${m[1].trim()}\`.`,
    );
});

test('OVERLAY_OPACITY_MAX is 1 (so the default really is 100% opacity)', () => {
    const m = /export const OVERLAY_OPACITY_MAX\s*=\s*([0-9.]+)\s*;/.exec(overlayAppearanceSource);
    assert.ok(m, 'could not locate `export const OVERLAY_OPACITY_MAX = ...;` in overlayAppearance.ts');
    assert.equal(Number(m[1]), 1, 'BUG: OVERLAY_OPACITY_MAX must be 1 for the new default to mean 100% opacity.');
});

test('getDefaultOverlayOpacity() returns OVERLAY_OPACITY_DEFAULT unconditionally (no per-theme branching)', () => {
    const m = /export const getDefaultOverlayOpacity\s*=\s*\(\)\s*:\s*number\s*=>\s*([^;\n]+);/.exec(
        overlayAppearanceSource,
    );
    assert.ok(m, 'could not locate `getDefaultOverlayOpacity` arrow function body in overlayAppearance.ts');
    assert.equal(
        m[1].trim(),
        'OVERLAY_OPACITY_DEFAULT',
        'BUG: getDefaultOverlayOpacity() must return OVERLAY_OPACITY_DEFAULT directly. Theme-conditional ' +
        `branching (e.g. reading document.documentElement) would defeat the 100%-for-everyone default. Found: \`${m[1].trim()}\`.`,
    );
    assert.ok(
        !/document\.documentElement\.getAttribute\(['"]data-theme['"]\)/.test(
            overlayAppearanceSource.slice(overlayAppearanceSource.indexOf('getDefaultOverlayOpacity')),
        ),
        'BUG: getDefaultOverlayOpacity must not branch on document-theme state anymore -- the default is ' +
        'now theme-independent (100% in both themes).',
    );
});

test('OVERLAY_OPACITY_LEGACY_DEFAULT preserves the old 0.65 sentinel value', () => {
    const m = /export const OVERLAY_OPACITY_LEGACY_DEFAULT\s*=\s*([0-9.]+)\s*;/.exec(overlayAppearanceSource);
    assert.ok(
        m,
        'BUG: OVERLAY_OPACITY_LEGACY_DEFAULT must be defined -- it is the sentinel used to detect stored ' +
        'opacity values from old installs that were never actually chosen by the user.',
    );
    assert.equal(
        Number(m[1]),
        0.65,
        'BUG: OVERLAY_OPACITY_LEGACY_DEFAULT must stay 0.65 (the original flat default) so old ' +
        `installs are correctly recognized as "not user-set". Found: ${m[1]}.`,
    );
});

for (const [label, source, filePath] of [
    ['App.tsx', appSource, appPath],
    ['SettingsOverlay.tsx', settingsOverlaySource, settingsOverlayPath],
]) {
    test(`${label}: isUserSet check compares stored opacity against OVERLAY_OPACITY_LEGACY_DEFAULT, not OVERLAY_OPACITY_DEFAULT`, () => {
        const isUserSetLines = source
            .split('\n')
            .filter((line) => /const\s+isUserSet\s*=/.test(line));
        assert.ok(isUserSetLines.length > 0, `could not locate any isUserSet opacity check in ${filePath}`);
        for (const line of isUserSetLines) {
            assert.ok(
                line.includes('OVERLAY_OPACITY_LEGACY_DEFAULT'),
                'BUG: after redefining OVERLAY_OPACITY_DEFAULT as the *new* default (1.0), the isUserSet ' +
                'check must compare against OVERLAY_OPACITY_LEGACY_DEFAULT (0.65) so users whose stored ' +
                `value equals the OLD default correctly fall through to the new 100% default. Found: \`${line.trim()}\` in ${label}.`,
            );
            assert.ok(
                !/parsed\s*!==\s*OVERLAY_OPACITY_DEFAULT\b/.test(line),
                'BUG: isUserSet must no longer compare against OVERLAY_OPACITY_DEFAULT directly -- since that ' +
                'constant now equals the current default (1.0), a user who deliberately drags the slider to ' +
                `100% would otherwise be indistinguishable from "never touched it". Found: \`${line.trim()}\` in ${label}.`,
            );
        }
    });

    test(`${label}: no longer imports the old OVERLAY_OPACITY_DEFAULT-as-sentinel usage without importing the legacy constant`, () => {
        // Imports may span multiple lines (`import {\n  a,\n  b,\n} from '...'`),
        // so match the whole import statement rather than a single line.
        const importRe = /import\s*\{([^}]+)\}\s*from\s*['"][^'"]*overlayAppearance['"]/;
        const importMatch = importRe.exec(source);
        assert.ok(importMatch, `could not locate overlayAppearance import in ${filePath}`);
        assert.ok(
            importMatch[1].includes('OVERLAY_OPACITY_LEGACY_DEFAULT'),
            `BUG: ${label} must import OVERLAY_OPACITY_LEGACY_DEFAULT from overlayAppearance to perform the ` +
            `legacy-default fallthrough check. Found import: \`${importMatch[0].trim()}\`.`,
        );
    });
}
