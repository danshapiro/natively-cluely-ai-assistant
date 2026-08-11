// Pure app catalog + classification for meeting detection (research doc § Phase 1).
// No I/O, no Electron, no clock — unit-tested directly via node --test.
//
// Catalog notes:
// - exeNames are matched on the lowercased basename of the DECODED NonPackaged path — never
//   the raw registry key. Classification and dedupe key on that decoded exe basename:
//   versioned install paths accumulate forever under NonPackaged (live validation 2026-08-10
//   observed 36 `aqua-voice\app-x.y.z\Aqua Voice.exe` keys for ONE product —
//   reports/regdump-microphone.txt), and eligibleCandidates dedupes by appId so multiple
//   versioned paths of one app yield exactly one candidate.
// - pfnSubstrings match lowercased PackageFamilyName child keys (MSIX apps). The new-Teams
//   ConsentStore identity was CONFIRMED live 2026-08-10 (`MSTeams_8wekyb3d8bbwe` present under
//   mic + webcam; zero msedgewebview2.exe entries); whether Teams WRITES usage values is still
//   unverified (consent was `Prompt`, no LastUsedTime*) — see the Windows manual-verification
//   checklist. Adding/adjusting entries is a data-only edit.
// - Deny support exists in TWO shapes: exe basenames (NonPackaged) AND PFN substrings
//   (packaged/MSIX) — ChatGPT and Claude are PACKAGED on the target box, so deny-by-exe alone
//   cannot express them (validator V1, 2026-08-10).
// - Discord requires a second signal (webcam in use by Discord) so an idle voice channel
//   never prompts — research doc Q7; webcam ConsentStore read pulled into Phase 1.

import type { ConsentStoreEntry, MeetingAppCategory, UsageSnapshot } from './types';

export interface CatalogApp {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    exeNames: string[];        // lowercase basenames
    pfnSubstrings?: string[];  // lowercase PFN substrings
    requiresSecondSignal?: boolean;
}

export const MEETING_APPS: CatalogApp[] = [
    { appId: 'zoom', appName: 'Zoom', category: 'meeting', exeNames: ['zoom.exe'] },
    {
        appId: 'teams', appName: 'Microsoft Teams', category: 'meeting',
        exeNames: ['ms-teams.exe', 'teams.exe'],
        pfnSubstrings: ['msteams', 'microsoftteams'],
    },
    {
        appId: 'webex', appName: 'Webex', category: 'meeting',
        exeNames: ['webex.exe', 'webexmta.exe', 'ciscocollabhost.exe', 'atmgr.exe'],
    },
    { appId: 'slack', appName: 'Slack', category: 'huddle', exeNames: ['slack.exe'] },
    {
        appId: 'discord', appName: 'Discord', category: 'call',
        exeNames: ['discord.exe', 'discordptb.exe', 'discordcanary.exe'],
        requiresSecondSignal: true,
    },
    { appId: 'chrome', appName: 'Chrome', category: 'meeting', exeNames: ['chrome.exe'] },
    { appId: 'msedge', appName: 'Edge', category: 'meeting', exeNames: ['msedge.exe'] },
    { appId: 'brave', appName: 'Brave', category: 'meeting', exeNames: ['brave.exe'] },
    { appId: 'arc', appName: 'Arc', category: 'meeting', exeNames: ['arc.exe'] },
    { appId: 'firefox', appName: 'Firefox', category: 'meeting', exeNames: ['firefox.exe'] },
];

// Known non-meeting mic holders: never prompt, never debug-log (they are expected).
// Dictation, screen recorders, notetakers, IDEs, AI assistants, and Iago itself (incl.
// dev-mode electron). Matched on the DECODED lowercase exe basename (note 'aqua voice.exe'
// contains a space — real basenames do).
export const DENY_LIST_EXES: string[] = [
    // dictation / voice input (last two observed live 2026-08-10, reports/regdump-microphone.txt)
    'wisprflow.exe', 'wispr-flow.exe', 'superwhisper.exe', 'voiceink.exe', 'voiceaccess.exe',
    'aqua voice.exe', 'winpepper.exe',
    // screen recording ('loom-recorder-production.exe' is Loom's ACTUAL recorder child binary,
    // observed live — 'loom.exe' alone never covers the entry that holds the mic)
    'obs64.exe', 'obs32.exe', 'obs.exe', 'loom.exe', 'loom-recorder-production.exe', 'cap.exe', 'sharex.exe',
    // competing meeting notetakers (observed live; their mic use correlates with meetings but
    // must never trigger Iago prompts)
    'granola.exe', 'meetily-frontend-app.exe',
    // IDEs / terminals
    'code.exe', 'code-insiders.exe', 'cursor.exe', 'warp.exe', 'devenv.exe', 'idea64.exe', 'rider64.exe',
    // AI assistants (ALSO deny-listed by PFN below — both are packaged on the target box)
    'chatgpt.exe', 'claude.exe',
    // Iago itself (packaged + dev)
    'iago.exe', 'electron.exe',
];

// Packaged (MSIX) apps that must be denied: deny-by-exe cannot express them. Matched as
// lowercase substrings of the PackageFamilyName child key. Exact keys observed live on the
// target box, 2026-08-10 (reports/regdump-microphone.txt):
//   'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0'  (Value=Prompt)
//   'Claude_pzs8sxrjxfjjc'                  (Value=Deny)
export const DENY_LIST_PFN_SUBSTRINGS: string[] = [
    'openai.chatgpt', 'claude_',
    // Windows Hello face sign-in (Microsoft.BioEnrollment) — observed live under webcam
    // (addenda 3.1e); every lock-screen sign-in would otherwise read as camera-in-use and
    // could satisfy Discord's second signal (compliance fix R4).
    'microsoft.bioenrollment',
];

export type Classification =
    | { kind: 'known'; appId: string; appName: string; category: MeetingAppCategory; requiresSecondSignal: boolean }
    | { kind: 'denied' }
    | { kind: 'unknown'; exeName?: string };

// Compliance fix R2 (addenda 3.1e: resolve the Teams PFN DYNAMICALLY via Get-AppxPackage,
// never hardcode — SEM.WebCamMonitor's approach). The catalog stays pure: the adapter
// (MeetingDetector) resolves the PFN at startup and injects it here; the exact match is
// tried FIRST, the existing substring match remains the fallback.
export interface CatalogConfig {
    teamsPfn?: string; // exact PackageFamilyName, e.g. 'MSTeams_8wekyb3d8bbwe'
}

export function decodeNonPackagedKey(key: string): string {
    // NonPackaged child keys are the absolute exe path with every '\' replaced by '#'
    // (research doc §3.1). Practical paths do not contain literal '#'.
    return key.replace(/#/g, '\\');
}

function basenameLower(p: string): string {
    const parts = p.split(/[\\/]/);
    return (parts[parts.length - 1] || '').toLowerCase();
}

export function classifyEntry(entry: ConsentStoreEntry, config?: CatalogConfig): Classification {
    if (entry.packaged) {
        const pfn = entry.key.toLowerCase();
        if (DENY_LIST_PFN_SUBSTRINGS.some((s) => pfn.includes(s))) return { kind: 'denied' };
        // R2: exact match against the runtime-resolved Teams PFN wins before any substring.
        if (config?.teamsPfn && pfn === config.teamsPfn.toLowerCase()) {
            const teams = MEETING_APPS.find((a) => a.appId === 'teams')!;
            return {
                kind: 'known', appId: teams.appId, appName: teams.appName,
                category: teams.category, requiresSecondSignal: teams.requiresSecondSignal === true,
            };
        }
        for (const app of MEETING_APPS) {
            if ((app.pfnSubstrings || []).some((s) => pfn.includes(s))) {
                return {
                    kind: 'known', appId: app.appId, appName: app.appName,
                    category: app.category, requiresSecondSignal: app.requiresSecondSignal === true,
                };
            }
        }
        return { kind: 'unknown' };
    }
    const exe = basenameLower(entry.exePath ?? decodeNonPackagedKey(entry.key));
    if (!exe) return { kind: 'unknown' };
    if (DENY_LIST_EXES.includes(exe)) return { kind: 'denied' };
    for (const app of MEETING_APPS) {
        if (app.exeNames.includes(exe)) {
            return {
                kind: 'known', appId: app.appId, appName: app.appName,
                category: app.category, requiresSecondSignal: app.requiresSecondSignal === true,
            };
        }
    }
    return { kind: 'unknown', exeName: exe };
}

export interface EligibleCandidate {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    /** LastUsedTimeStart (epoch ms) of the mic entry that made this app eligible — feeds
     * the core's start-credit dwell (the OS-recorded hold start predates our observation
     * by camsvc-write + poll latency). Omitted when the entry carries no Start. */
    lastStartMs?: number;
}

// Baseline-scan zombie guard threshold (addenda 3.1b/3.1d; banner divergence D2): crashed
// apps can leave LastUsedTimeStop == 0 forever, and orphaned `<app>_old` leaves survive
// reboots and reinstalls. Real meetings worth prompting for are far shorter than 8 h;
// zombie leaves observed in the wild are days-to-months old.
export const MAX_BASELINE_START_AGE_MS = 8 * 60 * 60 * 1000;

// Known apps currently holding the mic, with the second-signal rule applied:
// an app with requiresSecondSignal is eligible only if the SAME app also has the
// webcam in use. Deduped by appId (multiple install paths of the same app).
//
// `baseline` is passed ONLY for baseline scans (boot cold start, first poll after system
// resume — Task 9): an in-use entry is then trusted only if its Start is recent. A genuinely
// fresh acquisition observed by transition has Start ≈ now, so steady-state polling (no
// `baseline` argument) is never age-filtered — filtering there would fake a mic release for
// legitimately long meetings.
export function eligibleCandidates(
    snapshot: UsageSnapshot,
    baseline?: { nowMs: number },
    config?: CatalogConfig,
): EligibleCandidate[] {
    const trusted = (e: ConsentStoreEntry): boolean =>
        !baseline || (e.lastStartMs !== undefined && baseline.nowMs - e.lastStartMs <= MAX_BASELINE_START_AGE_MS);
    const webcamApps = new Set<string>();
    for (const e of snapshot.webcam) {
        if (!e.inUse || !trusted(e)) continue;
        const c = classifyEntry(e, config);
        if (c.kind === 'known') webcamApps.add(c.appId);
    }
    const out: EligibleCandidate[] = [];
    const seen = new Set<string>();
    for (const e of snapshot.mic) {
        if (!e.inUse || !trusted(e)) continue;
        const c = classifyEntry(e, config);
        if (c.kind !== 'known' || seen.has(c.appId)) continue;
        if (c.requiresSecondSignal && !webcamApps.has(c.appId)) continue;
        seen.add(c.appId);
        const cand: EligibleCandidate = { appId: c.appId, appName: c.appName, category: c.category };
        // Start-credit dwell plumbing: carry the OS-recorded acquisition time. Field is set
        // only when present so candidate shapes without it stay deep-equal to before. The
        // dedupe takes the FIRST kept entry's Start — always safe: a stale duplicate path's
        // old Start exceeds the core's 60 s credit-trust bound and falls back to full dwell.
        if (e.lastStartMs !== undefined) cand.lastStartMs = e.lastStartMs;
        out.push(cand);
    }
    return out;
}
