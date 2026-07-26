import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    SHORTCUT_FALLBACK_KEYS,
    resolveShortcutKeys,
    normalizeKeysForPlatform,
    displayShortcutKeys,
} from '../shortcutDisplay.mjs';

test('resolveShortcutKeys: empty stored array engages the fallback (the reported bug — [] is truthy so || never worked)', () => {
    assert.deepEqual(resolveShortcutKeys([], ['Cmd', 'Shift', 'H']), ['Cmd', 'Shift', 'H']);
});

test('resolveShortcutKeys: undefined and null engage the fallback', () => {
    assert.deepEqual(resolveShortcutKeys(undefined, ['Cmd', 'B']), ['Cmd', 'B']);
    assert.deepEqual(resolveShortcutKeys(null, ['Cmd', 'B']), ['Cmd', 'B']);
});

test('resolveShortcutKeys: populated stored keys win over the fallback', () => {
    assert.deepEqual(resolveShortcutKeys(['Ctrl', 'Alt', 'P'], ['Cmd', 'B']), ['Ctrl', 'Alt', 'P']);
});

test('normalizeKeysForPlatform: mac modifier glyphs become text labels on Windows/Linux', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌘', '⇧', 'H'], false), ['Ctrl', 'Shift', 'H']);
    assert.deepEqual(normalizeKeysForPlatform(['⌃', '⌥', 'X'], false), ['Ctrl', 'Alt', 'X']);
});

test('normalizeKeysForPlatform: arrow glyphs become words on Windows/Linux (Atkinson has no arrow glyphs)', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Ctrl', '↑'], false), ['Ctrl', 'Up']);
    assert.deepEqual(normalizeKeysForPlatform(['↓', '←', '→'], false), ['Down', 'Left', 'Right']);
});

test('normalizeKeysForPlatform: return glyph becomes Enter on Windows/Linux (↵ appears in the static Help card data and escapes the old inline normalizer)', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌃', '↵'], false), ['Ctrl', 'Enter']);
    assert.deepEqual(normalizeKeysForPlatform(['↵'], true), ['↵']);
});

test('normalizeKeysForPlatform: on macOS, glyphs and arrows pass through; word forms become glyphs', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌘', '⇧', '↑'], true), ['⌘', '⇧', '↑']);
    assert.deepEqual(normalizeKeysForPlatform(['Cmd', 'Shift', 'H'], true), ['⌘', '⇧', 'H']);
    assert.deepEqual(normalizeKeysForPlatform(['⌃'], true), ['⌃'],
        'explicit Control must stay ⌃ on mac, not collapse to ⌘');
});

test('normalizeKeysForPlatform: idempotent on already-normalized Windows labels', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Ctrl', 'Shift', 'H'], false), ['Ctrl', 'Shift', 'H']);
});

test('normalizeKeysForPlatform: non-modifier keys pass through untouched', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Enter', 'F5', 'H'], false), ['Enter', 'F5', 'H']);
});

test('displayShortcutKeys: cleared shortcut on Windows renders the normalized fallback chips end-to-end', () => {
    assert.deepEqual(
        displayShortcutKeys([], SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, false),
        ['Ctrl', 'Shift', 'H']
    );
});

test('displayShortcutKeys: stored mac-glyph keys render as text labels on Windows (no tofu)', () => {
    assert.deepEqual(
        displayShortcutKeys(['⌘', '⇧', 'H'], SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, false),
        ['Ctrl', 'Shift', 'H']
    );
});

test('SHORTCUT_FALLBACK_KEYS mirror the KeybindManager DEFAULT_KEYBINDS accelerators', () => {
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, ['Cmd', 'Shift', 'H']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.takeScreenshot, ['Cmd', 'H']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.toggleVisibility, ['Cmd', 'B']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.processScreenshots, ['Cmd', 'Enter']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.captureAndProcess, ['Cmd', 'Shift', 'Enter']);
});
