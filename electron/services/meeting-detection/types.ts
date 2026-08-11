// Shared types for the meeting-detection feature (docs/designs/meeting-detection-ui.md §6.2,
// docs/research/meeting-detection.md §9 Phase 1). Type-only module: no runtime imports, so the
// pure core/catalog/parser modules stay dependency-free and node --test-able without Electron.

export type MeetingAppCategory = 'meeting' | 'call' | 'huddle';

export type DetectionOutcome =
    | 'recorded' | 'declined' | 'expired' | 'cancelled'
    | 'suppressed-cooldown' | 'suppressed-ignored' | 'suppressed-recording'
    | 'kept-recording' | 'ended'
    // Extension over design §6.2: the optimistic auto-start was rolled back because
    // AppState.startMeeting failed/never confirmed (A10 host↔core contract, Task 4).
    | 'start-failed';

export type PromptAction =
    | 'start'           // Start meeting / Start recording (PROMPTING confirm)
    | 'not-a-meeting'   // tier-1 dismiss
    | 'ignore-always'   // tier-3, from the escalation toast or settings
    | 'cancel-auto'     // cancel a running countdown
    | 'start-now'       // skip the remainder of a countdown
    | 'keep-recording'  // ENDING_GRACE undo
    | 'end-now'         // ENDING_GRACE confirm
    | 'undo-cooldown';  // launcher quiet-line undo (appId-scoped)

export interface MeetingPromptPayload {
    detectionId: string;
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    mode: 'ask' | 'auto';
    countdownSeconds?: number; // present only in auto mode
    // Extension over design §6.2: true when the app was already holding the mic when Iago
    // launched (cold start, §2e) — switches body copy to T4 "already using".
    coldStart?: boolean;
}

export interface MeetingDetectionSnapshot {
    detectorState: 'idle' | 'evaluating' | 'prompting'
        | 'countdown' | 'recording-auto' | 'ending-grace';
    activePrompt?: MeetingPromptPayload;
    cooldowns: Array<{ appId: string; appName: string; until: number }>;
    // Extension over design §6.2: the overlay provenance badge (§3.5) needs the live
    // session's app name and kept flag.
    session?: { detectionId: string; appId: string; appName: string; kept: boolean };
}

export interface RecentDetection {
    at: number;
    // Extension over design §6.2 (its noted gap #6): appId enables per-app actions later.
    appId: string;
    appName: string;
    outcome: DetectionOutcome;
}

// Resolved (defaulted + clamped) settings, produced by
// SettingsManager.getMeetingDetectionSettings() and injected into the detector core as config.
export interface MeetingDetectionResolvedSettings {
    enabled: boolean;                 // default true
    mode: 'off' | 'ask' | 'auto';     // default 'ask'
    countdownSec: 5 | 10 | 15 | 30;   // default 10
    promptSurface: 'toast' | 'window'; // default 'window' (toast display unproven under the dynamic AUMID — decision #4)
    ignoredApps: string[];            // appIds, default [], cap 50
    endGraceSec: number;              // default 25, clamp 5..120
    minSessionSec: number;            // default 120, clamp 0..600
    cooldownMin: number;              // default 10, clamp 1..120
    dwellSec: number;                 // default 12, clamp 3..60
}

// ── ConsentStore adapter seam ────────────────────────────────────────────────────────────────

export interface ConsentStoreEntry {
    key: string;          // raw registry child key: PackageFamilyName or '#'-encoded exe path
    exePath?: string;     // decoded absolute path (NonPackaged only)
    packaged: boolean;    // true = PFN child key (MSIX), false = NonPackaged
    inUse: boolean;       // LastUsedTimeStop === 0  ⇝ currently holds the capability
    lastStartMs?: number; // FILETIME → epoch ms
    lastStopMs?: number;  // FILETIME → epoch ms (undefined while in use)
}

export interface UsageSnapshot {
    mic: ConsentStoreEntry[];
    webcam: ConsentStoreEntry[];
}

// Phase 1: 3 s polling via `reg query` (consentStorePoller.ts). A future native
// RegNotifyChangeKeyValue watcher (research doc §3.1: one-shot registration, watchSubtree=TRUE,
// REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_THREAD_AGNOSTIC, hybrid with
// a safety poll) replaces the implementation behind this same interface without touching the
// detector core or service.
export interface MicUsageProvider {
    scanOnce(): Promise<UsageSnapshot>;
}
