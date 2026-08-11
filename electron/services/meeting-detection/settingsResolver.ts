// Pure resolver: raw optional AppSettings fields → defaulted + clamped config.
// Lives here (not in SettingsManager.ts) so node --test can import it without Electron.
// Defaults follow the repo idiom: `x !== false` = default-true; invalid values fall back.

import type { MeetingDetectionResolvedSettings } from './types';

export interface MeetingDetectionSettingsInput {
    meetingDetectionEnabled?: boolean;
    meetingDetectionMode?: 'off' | 'ask' | 'auto';
    meetingDetectionCountdownSec?: 5 | 10 | 15 | 30;
    meetingDetectionPromptSurface?: 'toast' | 'window';
    meetingDetectionIgnoredApps?: string[];
    meetingDetectionEndGraceSec?: number;
    meetingDetectionMinSessionSec?: number;
    meetingDetectionCooldownMin?: number;
    meetingDetectionDwellSec?: number;
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : dflt;
    return Math.min(hi, Math.max(lo, n));
}

const COUNTDOWN_VALUES: ReadonlyArray<5 | 10 | 15 | 30> = [5, 10, 15, 30];

export function resolveMeetingDetectionSettings(
    s: MeetingDetectionSettingsInput,
): MeetingDetectionResolvedSettings {
    const mode = s.meetingDetectionMode === 'off' || s.meetingDetectionMode === 'auto' ? s.meetingDetectionMode : 'ask';
    const countdownSec = COUNTDOWN_VALUES.includes(s.meetingDetectionCountdownSec as 5 | 10 | 15 | 30)
        ? (s.meetingDetectionCountdownSec as 5 | 10 | 15 | 30) : 10;
    // Default 'window' (decision #4): Windows toast display is unproven under the dynamic
    // AUMID; 'toast' is honored only when explicitly selected.
    const promptSurface = s.meetingDetectionPromptSurface === 'toast' ? 'toast' : 'window';
    const rawIgnored = Array.isArray(s.meetingDetectionIgnoredApps)
        ? s.meetingDetectionIgnoredApps.filter((x): x is string => typeof x === 'string') : [];
    return {
        enabled: s.meetingDetectionEnabled !== false, // default true
        mode,
        countdownSec,
        promptSurface,
        ignoredApps: rawIgnored.slice(-50), // cap 50, remove oldest on overflow (§6.3)
        endGraceSec: clampInt(s.meetingDetectionEndGraceSec, 5, 120, 25),
        minSessionSec: clampInt(s.meetingDetectionMinSessionSec, 0, 600, 120),
        cooldownMin: clampInt(s.meetingDetectionCooldownMin, 1, 120, 10),
        dwellSec: clampInt(s.meetingDetectionDwellSec, 3, 60, 12),
    };
}
