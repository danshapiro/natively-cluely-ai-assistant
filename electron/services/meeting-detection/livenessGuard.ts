// Asymmetric staleness guard (compliance fix R3; addenda 3.1d, Nudge #124): a crashed or
// force-killed app leaves LastUsedTimeStop == 0 FOREVER — a permanent false "in a meeting".
// For NonPackaged entries the key name IS the exe path, so "is that process still running"
// is a cheap check; packaged PFN entries are trusted UNCONDITIONALLY (no cheap PFN→process
// resolution exists — guarding would false-negative every Store app incl. Teams).
//
// PURE decision logic only (when to check, how to interpret) — the tasklist shell-out lives
// in the adapter (MeetingDetector). All functions return new objects; nothing mutates input.
//
// Policy:
// - Suspicious = already in-use at the baseline scan (never observed acquiring), OR
//   continuously in-use longer than CONTINUOUS_IN_USE_CHECK_MS (30 min).
// - Throttle: at most one liveness check per exe per LIVENESS_CHECK_INTERVAL_MS (60 s).
// - Dead process → drop the entry from the snapshot (treat as released); record for
//   diagnostics. A check FAILURE is treated as alive — dropping on tooling failure would
//   fake a mic release (same load-bearing rule as R7 scan failures).

import type { ConsentStoreEntry, UsageSnapshot } from './types';

export const CONTINUOUS_IN_USE_CHECK_MS = 30 * 60 * 1000;
export const LIVENESS_CHECK_INTERVAL_MS = 60 * 1000;

export interface LivenessTracking {
    /** lowercase exe basename → first poll (ms) it was observed continuously in-use. */
    firstInUseMs: Record<string, number>;
    /** exes already in-use on a baseline scan (boot/resume) — never observed acquiring. */
    baselineInUse: Record<string, true>;
    /** lowercase exe basename → last liveness check time (throttle cache). */
    lastCheckMs: Record<string, number>;
}

export function createLivenessTracking(): LivenessTracking {
    return { firstInUseMs: {}, baselineInUse: {}, lastCheckMs: {} };
}

export function exeBasenameLower(p: string): string {
    const parts = p.split(/[\\/]/);
    return (parts[parts.length - 1] || '').toLowerCase();
}

/** In-use NonPackaged exe basenames in a snapshot (the guard's subject population). */
export function inUseNonPackagedExes(snapshot: Pick<UsageSnapshot, 'mic' | 'webcam'>): string[] {
    const out = new Set<string>();
    for (const e of [...snapshot.mic, ...snapshot.webcam]) {
        if (e.packaged || !e.inUse) continue;
        const exe = exeBasenameLower(e.exePath ?? e.key);
        if (exe) out.add(exe);
    }
    return [...out];
}

/** Fold a successful scan into the tracking: released exes lose continuity; newly-seen
 * in-use exes start their clock (flagged baseline when this scan is a baseline scan). */
export function trackInUse(
    tracking: LivenessTracking,
    inUseExes: readonly string[],
    nowMs: number,
    isBaseline: boolean,
): LivenessTracking {
    const present = new Set(inUseExes);
    const next: LivenessTracking = {
        firstInUseMs: {},
        baselineInUse: {},
        lastCheckMs: { ...tracking.lastCheckMs }, // throttle cache survives releases
    };
    for (const exe of Object.keys(tracking.firstInUseMs)) {
        if (!present.has(exe)) continue; // released → continuity broken
        next.firstInUseMs[exe] = tracking.firstInUseMs[exe];
        if (tracking.baselineInUse[exe]) next.baselineInUse[exe] = true;
    }
    for (const exe of inUseExes) {
        if (next.firstInUseMs[exe] !== undefined) continue;
        next.firstInUseMs[exe] = nowMs;
        if (isBaseline) next.baselineInUse[exe] = true;
    }
    return next;
}

/** Which currently-tracked exes should get a liveness check right now. */
export function exesNeedingLivenessCheck(tracking: LivenessTracking, nowMs: number): string[] {
    return Object.keys(tracking.firstInUseMs).filter((exe) => {
        const suspicious = tracking.baselineInUse[exe] === true
            || nowMs - tracking.firstInUseMs[exe] > CONTINUOUS_IN_USE_CHECK_MS;
        if (!suspicious) return false;
        const last = tracking.lastCheckMs[exe];
        return last === undefined || nowMs - last >= LIVENESS_CHECK_INTERVAL_MS;
    });
}

/** Record that checks ran (starts the per-exe 60 s throttle window). */
export function recordChecks(
    tracking: LivenessTracking,
    exes: readonly string[],
    nowMs: number,
): LivenessTracking {
    if (exes.length === 0) return tracking;
    const lastCheckMs = { ...tracking.lastCheckMs };
    for (const exe of exes) lastCheckMs[exe] = nowMs;
    return { ...tracking, lastCheckMs };
}

/** Interpret check results: dead process → the entry is a zombie leaf; drop it from the
 * snapshot (treat as released). Packaged entries are never touched. */
export function dropDeadEntries(
    snapshot: UsageSnapshot,
    deadExes: ReadonlySet<string>,
): { snapshot: UsageSnapshot; dropped: string[] } {
    if (deadExes.size === 0) return { snapshot, dropped: [] };
    const dropped = new Set<string>();
    const keep = (e: ConsentStoreEntry): boolean => {
        if (e.packaged || !e.inUse) return true;
        const exe = exeBasenameLower(e.exePath ?? e.key);
        if (!deadExes.has(exe)) return true;
        dropped.add(exe);
        return false;
    };
    return {
        snapshot: { ...snapshot, mic: snapshot.mic.filter(keep), webcam: snapshot.webcam.filter(keep) },
        dropped: [...dropped],
    };
}
