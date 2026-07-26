/**
 * Pure helpers for shortcut key-chip display (unit-tested).
 *
 * Fixes two classes of bug at the kbd-chip render sites:
 *  1. Falsy-empty: ShortcutConfig fields are always string[] (never
 *     undefined), so `shortcuts.x || fallback` never engages on [] —
 *     resolveShortcutKeys is length-safe instead.
 *  2. Missing glyphs: stored keys may carry mac symbols (⌘ ⇧ ⌥ ⌃),
 *     arrow glyphs (↑ ↓ ← →), or the return glyph (↵) that the shipped
 *     Atkinson Hyperlegible woff2 (a ~231-codepoint latin subset) does
 *     not cover on Windows/Linux — normalizeKeysForPlatform maps them
 *     to text labels off-mac, eliminating the missing-glyph class.
 *
 * Plain .mjs so it is importable under bare `node --test` (no bundler);
 * platform is a PARAMETER — no window/navigator access at module scope
 * (unlike src/utils/platformUtils.ts, whose getPlatformShortcut this
 * module supersedes). Types for TS consumers: shortcutDisplay.d.mts.
 */

/**
 * Canonical fallback chips per shortcut. Mirror the DEFAULT_KEYBINDS
 * accelerators in electron/services/KeybindManager.ts (word forms;
 * normalizeKeysForPlatform renders them per platform).
 */
export const SHORTCUT_FALLBACK_KEYS = {
    selectiveScreenshot: ['Cmd', 'Shift', 'H'],
    takeScreenshot: ['Cmd', 'H'],
    toggleVisibility: ['Cmd', 'B'],
    processScreenshots: ['Cmd', 'Enter'],
    captureAndProcess: ['Cmd', 'Shift', 'Enter'],
};

/** Length-safe selection: fallback engages on missing OR empty stored keys. */
export function resolveShortcutKeys(storedKeys, fallbackKeys) {
    return Array.isArray(storedKeys) && storedKeys.length > 0 ? storedKeys : fallbackKeys;
}

/**
 * Normalize display keys for the current platform.
 * Off-mac: mac glyphs and word forms → text labels (Ctrl/Alt/Shift),
 * arrows → words (Up/Down/Left/Right). On mac: word forms → glyphs,
 * glyphs/arrows pass through (system fonts cover them); an explicit
 * Control stays ⌃ (never collapsed to ⌘).
 */
export function normalizeKeysForPlatform(keys, isMac) {
    return keys.map((key) => {
        const k = String(key).toLowerCase();
        if (k === '⌘' || k === 'cmd' || k === 'command' || k === 'meta' || k === 'commandorcontrol') {
            return isMac ? '⌘' : 'Ctrl';
        }
        if (k === '⌃' || k === 'ctrl' || k === 'control') {
            return isMac ? '⌃' : 'Ctrl';
        }
        if (k === '⌥' || k === 'alt' || k === 'option') {
            return isMac ? '⌥' : 'Alt';
        }
        if (k === '⇧' || k === 'shift') {
            return isMac ? '⇧' : 'Shift';
        }
        if (!isMac) {
            if (key === '↑') return 'Up';
            if (key === '↓') return 'Down';
            if (key === '←') return 'Left';
            if (key === '→') return 'Right';
            if (key === '↵' || key === '⏎') return 'Enter';
        }
        return key;
    });
}

/** The one call render sites make: length-safe fallback + platform normalization. */
export function displayShortcutKeys(storedKeys, fallbackKeys, isMac) {
    return normalizeKeysForPlatform(resolveShortcutKeys(storedKeys, fallbackKeys), isMac);
}
