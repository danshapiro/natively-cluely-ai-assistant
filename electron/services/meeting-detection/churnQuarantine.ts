// Churn quarantine (compliance fix R4; addenda 3.1e: "high-frequency churners" — Dell
// SmartByte-class claimants hammer capability logging continuously; a Stop==0 watcher sees
// constant flapping; debounce must handle churn, not just startup).
//
// PURE module — no I/O, no clock; nowMs is injected. Policy: a claimant exceeding
// maxTransitions acquire/release transitions inside a rolling windowMs is quarantined
// (excluded from eligibility) for quarantineMs. Quarantine is visible in diagnostics (R8).
// Constants are injectable for tests.

import type { ConsentStoreEntry, UsageSnapshot } from './types';

export interface ChurnConfig {
    maxTransitions: number; // quarantine when transitions in window EXCEED this
    windowMs: number;
    quarantineMs: number;
}

export const DEFAULT_CHURN_CONFIG: ChurnConfig = {
    maxTransitions: 6,
    windowMs: 60_000,
    quarantineMs: 10 * 60 * 1000,
};

export interface ChurnState {
    /** claimant key → rolling transition timestamps (pruned to the window). */
    transitionsMs: Record<string, number[]>;
    /** claimant key → quarantine end (absolute ms). */
    quarantinedUntilMs: Record<string, number>;
}

export function createChurnState(): ChurnState {
    return { transitionsMs: {}, quarantinedUntilMs: {} };
}

/** Stable claimant identity across polls: decoded exe basename (NonPackaged — versioned
 * install paths must collapse to one claimant) or lowercase PFN (packaged). */
export function claimantKey(entry: Pick<ConsentStoreEntry, 'key' | 'packaged' | 'exePath'>): string {
    if (entry.packaged) return entry.key.toLowerCase();
    const p = entry.exePath ?? entry.key.replace(/#/g, '\\');
    const parts = p.split(/[\\/]/);
    return (parts[parts.length - 1] || '').toLowerCase();
}

/** In-use claimant keys of a snapshot (the per-poll observation the host diffs). */
export function inUseClaimants(snapshot: Pick<UsageSnapshot, 'mic' | 'webcam'>): string[] {
    const out = new Set<string>();
    for (const e of [...snapshot.mic, ...snapshot.webcam]) {
        if (e.inUse) out.add(claimantKey(e));
    }
    return [...out];
}

/** Claimants that flipped in-use state (either direction) between two polls. */
export function transitionsBetween(prev: readonly string[], curr: readonly string[]): string[] {
    const p = new Set(prev);
    const c = new Set(curr);
    const out: string[] = [];
    for (const k of p) if (!c.has(k)) out.push(k);
    for (const k of c) if (!p.has(k)) out.push(k);
    return out;
}

/** Record this poll's transitions; quarantine claimants whose rolling count exceeds the
 * limit. Returns a NEW state; expired data is pruned. */
export function recordTransitions(
    state: ChurnState,
    transitioned: readonly string[],
    nowMs: number,
    cfg: ChurnConfig = DEFAULT_CHURN_CONFIG,
): ChurnState {
    const next: ChurnState = { transitionsMs: {}, quarantinedUntilMs: {} };
    for (const [k, until] of Object.entries(state.quarantinedUntilMs)) {
        if (until > nowMs) next.quarantinedUntilMs[k] = until;
    }
    const cutoff = nowMs - cfg.windowMs;
    const touched = new Set(transitioned);
    for (const [k, times] of Object.entries(state.transitionsMs)) {
        const kept = times.filter((t) => t > cutoff);
        if (kept.length > 0 || touched.has(k)) next.transitionsMs[k] = kept;
    }
    for (const k of touched) {
        const times = [...(next.transitionsMs[k] ?? []), nowMs];
        next.transitionsMs[k] = times;
        if (times.length > cfg.maxTransitions) {
            next.quarantinedUntilMs[k] = nowMs + cfg.quarantineMs;
        }
    }
    return next;
}

export function isQuarantined(state: ChurnState, claimant: string, nowMs: number): boolean {
    const until = state.quarantinedUntilMs[claimant];
    return until !== undefined && until > nowMs;
}

export function activeQuarantines(state: ChurnState, nowMs: number): Array<{ claimant: string; untilMs: number }> {
    return Object.entries(state.quarantinedUntilMs)
        .filter(([, until]) => until > nowMs)
        .map(([claimant, untilMs]) => ({ claimant, untilMs }));
}

/** Exclude quarantined in-use entries from eligibility: remove them from the snapshot the
 * catalog sees (a quarantined churner must neither prompt nor satisfy a second signal).
 *
 * `exemptClaimants` (review P2): quarantine governs CANDIDATE SELECTION only — it must never
 * synthesize a mic release for the running session. The host exempts the active session's
 * claimant keys so a flapping session app stays visible to release/flap-cancel detection. */
export function dropQuarantinedEntries(
    snapshot: UsageSnapshot,
    state: ChurnState,
    nowMs: number,
    exemptClaimants?: ReadonlySet<string>,
): UsageSnapshot {
    if (activeQuarantines(state, nowMs).length === 0) return snapshot;
    const keep = (e: ConsentStoreEntry): boolean => {
        if (!e.inUse) return true;
        const key = claimantKey(e);
        if (exemptClaimants?.has(key)) return true;
        return !isQuarantined(state, key, nowMs);
    };
    return { ...snapshot, mic: snapshot.mic.filter(keep), webcam: snapshot.webcam.filter(keep) };
}
