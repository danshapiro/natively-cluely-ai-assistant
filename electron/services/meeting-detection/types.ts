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
    | 'start'           // "Yes" — PROMPTING confirm (starts recording)
    | 'not-a-meeting'   // "No" — tier-1 dismiss; also the timeout default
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
    // Orthogonal to detectorState (compliance fix R7; addenda 3.1c/3.1e three-outcome rule):
    // 'cannot-detect' = scans are failing or the Windows mic privacy toggle denies usage
    // recording — "no meeting detected" claims are currently untrustworthy.
    detectionHealth: 'ok' | 'cannot-detect';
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

export type ConsentHive = 'HKCU' | 'HKLM';

export interface ConsentStoreEntry {
    key: string;          // normalized child key: PackageFamilyName or '#'-encoded exe path
                          // (container prefixes NonPackaged\ / Executables\ stripped)
    rawChildKey: string;  // child key path relative to the capability root, exactly as reg.exe printed it
    hive: ConsentHive;    // which registry hive the leaf came from (addenda 3.1d: read both; diagnostics need it)
    exePath?: string;     // decoded absolute path or bare exe name (NonPackaged only)
    packaged: boolean;    // true = PFN child key (MSIX), false = NonPackaged
    inUse: boolean;       // Start != 0 && Stop == 0  ⇝ currently holds the capability
    lastStartMs?: number; // FILETIME → epoch ms
    lastStopMs?: number;  // FILETIME → epoch ms (undefined while in use)
}

// Compliance fix R7 (addenda 3.1c/3.1e three-outcome rule): a scan has THREE outcomes —
// success (possibly empty), failure (results unusable), and blindness (privacy toggle denies
// usage recording). Failure/blindness must never read as "no apps hold the mic".
export interface UsageSnapshot {
    mic: ConsentStoreEntry[];
    webcam: ConsentStoreEntry[];
    /** The reg scan itself failed (subprocess/exec error). mic/webcam are UNUSABLE, not empty. */
    scanFailed?: boolean;
    scanError?: string;
    /** Global microphone consent Value=Deny (root or NonPackaged): camsvc likely records no
     * usage — detection is blind even though the scan succeeded. */
    consentDenied?: boolean;
}

// ── Diagnostics (compliance fix R8; addenda 3.1d "diagnostic surface is a product
// requirement"). On-demand only — never logged or persisted (app-name privacy). ────────────

export interface MeetingDetectionDiagnosticLeaf {
    capability: 'microphone' | 'webcam';
    hive: ConsentHive;
    keyPath: string;      // full raw registry key path
    claimant: string;     // decoded exe path (NonPackaged) or PFN (packaged)
    packaged: boolean;
    classification: 'known' | 'denied' | 'unknown';
    appId?: string;
    appName?: string;
    category?: MeetingAppCategory;
    inUse: boolean;
    lastStartMs?: number;
    lastStartIso?: string;
    lastStopMs?: number;
    lastStopIso?: string;
    /** Why this leaf cannot/does not produce a prompt right now (in-use leaves only). */
    suppressReason?: 'denied' | 'unknown' | 'quarantined' | 'cooldown' | 'ignored'
        | 'liveness-dropped' | 'second-signal-missing';
}

export interface MeetingDetectionDiagnostics {
    at: number;
    detectionHealth: 'ok' | 'cannot-detect';
    scanFailed?: boolean;
    lastScanError?: string;
    consentDenied?: boolean;
    quarantined: Array<{ claimant: string; untilMs: number }>;
    leaves: MeetingDetectionDiagnosticLeaf[];
}

// Phase 1: 3 s polling via `reg query` (consentStorePoller.ts). A future native
// RegNotifyChangeKeyValue watcher (research doc §3.1: one-shot registration, watchSubtree=TRUE,
// REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_THREAD_AGNOSTIC, hybrid with
// a safety poll) replaces the implementation behind this same interface without touching the
// detector core or service.
export interface MicUsageProvider {
    scanOnce(): Promise<UsageSnapshot>;
    /** R8 diagnostics: like scanOnce but returns EVERY leaf, including consent-only keys. */
    scanAllLeaves?(): Promise<UsageSnapshot>;
}
