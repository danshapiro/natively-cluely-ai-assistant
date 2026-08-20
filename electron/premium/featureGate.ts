/**
 * Centralized Feature Gate for Premium Features.
 * 
 * Determines at runtime whether premium modules (license management
 * and similar gated capabilities) are available. This allows the
 * open-source version to compile and run without premium code.
 */

let _premiumAvailable: boolean | null = null;

/**
 * Check if premium modules are available in this build.
 * Result is cached after the first call.
 */
export function isPremiumAvailable(): boolean {
    if (_premiumAvailable !== null) return _premiumAvailable;

    try {
        // Probe for the critical premium module in the premium/ directory.
        // Task 8: only the LICENSE layer remains — the profile/knowledge/search
        // modules have been removed from the tracked import surface.
        require('../../premium/electron/services/LicenseManager');
        _premiumAvailable = true;
    } catch {
        _premiumAvailable = false;
        console.log('[FeatureGate] Premium modules not available — running in open-source mode.');
    }

    return _premiumAvailable;
}

/**
 * Reset the cached premium availability check.
 * Useful for testing.
 */
export function resetFeatureGate(): void {
    _premiumAvailable = null;
}
