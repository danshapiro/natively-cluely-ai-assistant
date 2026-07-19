// Regression test for: white/light text hard to read on light backgrounds
// in the live meeting overlay.
//
// Bug: DynamicActionCard.tsx (rendered inside the meeting overlay via
// DynamicActionBar) painted its secondary text/icons with hardcoded
// `text-white/NN` opacity classes and `text-blue-300`, unconditionally,
// regardless of theme. Its surfaces (`overlay-control-surface`,
// `overlay-action-primary-surface`, `overlay-icon-surface`) are driven by
// the `--overlay-*` CSS custom properties, which correctly render LIGHT
// in the light theme (see `[data-theme='light']` overrides in index.css).
// With the overlay opacity default now 100% (fully opaque, see
// OverlayOpacityDefault.test.mjs), those light-theme surfaces render as a
// solid light background behind literal near-white text -- unreadable.
//
// Fix: replace every hardcoded `text-white/NN` with the existing
// theme-reactive `overlay-text-*` classes (already used elsewhere in this
// exact file for `action.label`), and replace `text-blue-300` with the
// theme-reactive `text-accent-primary` utility (backed by the
// `--accent-primary` CSS variable, which already flips between light and
// dark theme values in index.css). No new CSS -- follows the existing
// convention already established elsewhere in the overlay component tree.
//
// Strategy: source-level static check on
// src/components/dynamic-actions/DynamicActionCard.tsx. Renderer TSX has
// no vitest/jest harness in this repo (only electron/**/*.test.mjs via
// `node --test`), so per repo convention (see
// InterfaceThemeAllowlist.test.mjs) we do static source assertions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cardPath = path.resolve(__dirname, '../../../src/components/dynamic-actions/DynamicActionCard.tsx');
const cardSource = readFileSync(cardPath, 'utf8');

test('DynamicActionCard.tsx contains no hardcoded text-white/NN opacity classes', () => {
    const matches = cardSource.match(/text-white\/\d+/g) ?? [];
    assert.deepEqual(
        matches,
        [],
        'BUG: DynamicActionCard.tsx must not hardcode `text-white/NN` classes -- the card\'s background ' +
        '(overlay-control-surface / overlay-action-primary-surface / overlay-icon-surface) renders LIGHT ' +
        `in the light theme, so literal white text is unreadable there. Found: ${JSON.stringify(matches)}.`,
    );
});

test('DynamicActionCard.tsx contains no hardcoded text-blue-300 (theme-invariant accent)', () => {
    assert.ok(
        !cardSource.includes('text-blue-300'),
        'BUG: `text-blue-300` is a fixed light-blue tuned for dark backgrounds; it must be replaced with ' +
        'the theme-reactive `text-accent-primary` utility (backed by the --accent-primary CSS variable) ' +
        'so the primary-action icon stays readable in the light theme too.',
    );
});

test('DynamicActionCard.tsx uses the theme-reactive overlay-text-* convention for secondary/muted text', () => {
    for (const className of ['overlay-text-secondary', 'overlay-text-muted']) {
        assert.ok(
            cardSource.includes(className),
            `BUG: expected DynamicActionCard.tsx to use the \`${className}\` theme-reactive text class ` +
            '(the same convention already used for `action.label` via overlay-text-primary elsewhere in ' +
            'this file), so secondary text adapts to the effective (light/dark) background.',
        );
    }
});

test('DynamicActionCard.tsx uses text-accent-primary for the primary-action icon accent', () => {
    assert.ok(
        cardSource.includes('text-accent-primary'),
        'BUG: expected the isPrimary branch to use `text-accent-primary` (theme-reactive, backed by ' +
        '--accent-primary) instead of a fixed Tailwind blue shade.',
    );
});
