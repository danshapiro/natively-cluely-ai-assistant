export declare const SHORTCUT_FALLBACK_KEYS: {
    selectiveScreenshot: string[];
    takeScreenshot: string[];
    toggleVisibility: string[];
    processScreenshots: string[];
    captureAndProcess: string[];
};
export declare function resolveShortcutKeys(
    storedKeys: string[] | null | undefined,
    fallbackKeys: string[],
): string[];
export declare function normalizeKeysForPlatform(keys: string[], isMac: boolean): string[];
export declare function displayShortcutKeys(
    storedKeys: string[] | null | undefined,
    fallbackKeys: string[],
    isMac: boolean,
): string[];
