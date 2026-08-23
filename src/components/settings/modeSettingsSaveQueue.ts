/**
 * modeSettingsSaveQueue — the single merged, revision-checked settings-save
 * path for the Modes editor (Task 6).
 *
 * Every settings field that the editor can change (User Prompt, system prompt,
 * transcript windows, trigger policy, dynamic actions) flows through this
 * queue and out via `modes:update-settings` / `modes:get-settings` — there is
 * no second, unrevisioned writer.
 *
 * Guarantees:
 *  - Patches are keyed by the mode id captured AT EDIT TIME, never by whatever
 *    mode happens to be selected when a debounce flushes (edit-then-switch can
 *    never apply mode A's edits to mode B).
 *  - Near-simultaneous edits merge into one save (transcriptPolicy and
 *    triggerConfig deep-merge; the dynamicActions array replaces wholesale; a
 *    later same-field user edit always wins over a stale one).
 *  - A `conflict` (stale settings_revision) refetches the revision via
 *    getSettings, requeues the failed patch UNDERNEATH newer pending edits,
 *    and retries with the refetched revision (never undefined).
 *  - Saves serialize per mode; a flush awaits an already in-flight save and
 *    then drains queued retries/edits before resolving, so callers can
 *    `await flushAllModeSettingsPatches(modeId)` before duplicating the mode
 *    or selecting a different one. A PERMANENT failure (transport throw,
 *    non-conflict failure, conflict-retry exhaustion) REJECTS the flush so
 *    the dependent action aborts instead of proceeding on stale data — AND
 *    the failed patch is restored pending (underneath newer local edits), so
 *    `hasPendingOrInFlight()` stays true, navigation keeps blocking, and the
 *    next flush retries the same edit instead of silently discarding it.
 *
 * The module is intentionally framework-free (window.electronAPI-shaped deps
 * are injected) so the contract is exercised directly by
 * electron/services/__tests__/ModeSettingsRendererRefreshContract.test.mjs.
 */

export interface ModeDynamicActionWarning {
    actionId: string;
    patternId?: string | null;
    message: string;
}

export interface ModeSettingsSaveResult {
    success: boolean;
    revision?: number;
    conflict?: boolean;
    error?: string;
    dynamicActionWarnings?: ModeDynamicActionWarning[];
}

export interface ModeSettingsLoadResult {
    success: boolean;
    settings?: unknown;
    revision?: number;
    error?: string;
}

export interface ModeSettingsPatch {
    systemPrompt?: string;
    userPrompt?: string;
    triggerConfig?: Record<string, unknown>;
    transcriptPolicy?: {
        fastGateWindowSeconds?: number;
        answerContextWindowSeconds?: number;
        retrievalQueryWindowSeconds?: number;
    };
    dynamicActions?: unknown[];
    [key: string]: unknown;
}

export interface ModeSettingsSaveQueueDeps {
    updateSettings: (modeId: string, patch: ModeSettingsPatch, expectedRevision?: number) => Promise<ModeSettingsSaveResult>;
    getSettings: (modeId: string) => Promise<ModeSettingsLoadResult>;
    /** Called after a save lands for modeId (renderer updates revision + warnings state). */
    onApplied?: (modeId: string, result: ModeSettingsSaveResult) => void;
    /** Called when a save permanently fails (renderer surfaces the error). */
    onError?: (modeId: string, error: string) => void;
    /** Debounce for coalescing edits before the first write. Default 800ms. */
    debounceMs?: number;
    /** Injectable timers keep the contract tests deterministic. */
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
}

export interface ModeSettingsSaveQueue {
    /** Sync the known revision after every load/refetch of a mode's settings. */
    setKnownRevision: (modeId: string, revision: number | undefined) => void;
    getKnownRevision: (modeId: string) => number | undefined;
    queuePatch: (modeId: string, patch: ModeSettingsPatch) => void;
    /**
     * Awaits any in-flight save for modeId, then drains queued patches/retries.
     * REJECTS when a save permanently fails (transport throw, non-conflict
     * failure result, or conflict-retry exhaustion) so dependent actions —
     * mode duplicate, mode switch — abort instead of proceeding on stale data.
     * The renderer error listener (onError) still fires first.
     */
    flushModeSettingsPatch: (modeId: string) => Promise<void>;
    /** Alias for flushModeSettingsPatch (the flush IS a full drain). */
    flushAllModeSettingsPatches: (modeId: string) => Promise<void>;
    /**
     * Serialize a mode-level mutation (reset-to-preset / template change)
     * behind every queued edit: drains pending patches — REJECTING on a
     * permanent failure exactly like flushAllModeSettingsPatches (the caller
     * must abort the mutation and surface the error) — and on success disarms
     * the pending debounce timer, so nothing queued before the mutation can
     * fire mid-mutation and land pre-mutation data on the freshly rewritten
     * settings revision. The failed-patch restore semantics above compose:
     * a rejected quiesce leaves the failed edit pending.
     */
    quiesceForModeMutation: (modeId: string) => Promise<void>;
    hasPendingOrInFlight: (modeId: string) => boolean;
    /** Drop queued-but-unsent edits for modeId (unmount/teardown only). In-flight saves settle undisturbed. */
    cancelPending: (modeId: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge patch B over patch A. transcriptPolicy/triggerConfig (plain-object
 * groups) merge field-by-field so partial window edits compose; the
 * dynamicActions array replaces wholesale when present; every other field is
 * last-write-wins so fresher user input beats stale queued writes.
 */
export function mergeModeSettingsPatch(a: ModeSettingsPatch, b: ModeSettingsPatch): ModeSettingsPatch {
    const merged: ModeSettingsPatch = { ...a };
    for (const [key, value] of Object.entries(b)) {
        if ((key === 'transcriptPolicy' || key === 'triggerConfig') && isPlainObject(value)) {
            const prior = (merged as Record<string, unknown>)[key];
            (merged as Record<string, unknown>)[key] = isPlainObject(prior) ? { ...prior, ...value } : value;
        } else {
            (merged as Record<string, unknown>)[key] = value;
        }
    }
    return merged;
}

/** Bound on conflict refetch→retry cycles inside one flush before surfacing. */
const MAX_CONFLICT_RETRIES_PER_FLUSH = 3;

export function createModeSettingsSaveQueue(deps: ModeSettingsSaveQueueDeps): ModeSettingsSaveQueue {
    const debounceMs = deps.debounceMs ?? 800;
    const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as never));

    const pendingPatches = new Map<string, ModeSettingsPatch>();
    const inFlightSaves = new Map<string, Promise<{ error?: string }>>();
    const latestRevisionByMode = new Map<string, number | undefined>();
    const debounceTimers = new Map<string, unknown>();

    const reportError = (modeId: string, error: string) => {
        try {
            deps.onError?.(modeId, error);
        } catch { /* renderer error handlers must not break the queue */ }
    };
    const reportApplied = (modeId: string, result: ModeSettingsSaveResult) => {
        try {
            deps.onApplied?.(modeId, result);
        } catch { /* renderer listeners must not break the queue */ }
    };

    async function flushModeSettingsPatch(modeId: string): Promise<void> {
        let conflictRetries = 0;
        for (;;) {
            const existingSave = inFlightSaves.get(modeId);
            if (existingSave) {
                const outcome = await existingSave;
                // A waiter on an in-flight save observes the same failure the
                // originator does — a failed save never looks like a clean flush.
                if (outcome && outcome.error) throw new Error(outcome.error);
                continue;
            }

            const patch = pendingPatches.get(modeId);
            if (!patch || Object.keys(patch).length === 0) return;
            pendingPatches.delete(modeId);

            // Restore a permanently failed patch UNDERNEATH newer local pending
            // fields — the user's later same-field edit always wins over the
            // stale failed write. The edit the user still sees on screen must
            // survive its failed flush: hasPendingOrInFlight() stays true, so
            // mode switches / duplicates keep blocking, and the next flush
            // retries this edit instead of silently discarding it.
            const requeueFailedPatch = () => {
                const newerPending = pendingPatches.get(modeId) ?? {};
                pendingPatches.set(modeId, mergeModeSettingsPatch(patch, newerPending));
            };

            // The internal save promise resolves with `{ error }` instead of
            // rejecting so concurrent flush waiters always observe a settled
            // in-flight save; the PUBLIC flush then rejects, so a caller that
            // awaits before duplicating/switching cannot proceed on stale data.
            const savePromise = (async (): Promise<{ error?: string }> => {
                const revision = latestRevisionByMode.get(modeId);
                // Defense in depth: NEVER dispatch a settings save without a
                // known revision. applyModeSettingsMutation SKIPS its conflict
                // check when expectedRevision is undefined (`params.expectedRevision
                // !== undefined && ...`), so a save from a blank/unloaded editor
                // state (e.g. after a failed settings load left controls
                // editable) would write unconditionally — permanently
                // overwriting persisted settings with no conflict detection.
                // Fail visibly instead: the patch stays pending (dependent
                // switches/duplicates keep blocking) until a successful
                // settings load re-establishes the known revision.
                if (revision === undefined) {
                    requeueFailedPatch();
                    reportError(modeId, 'settings_revision_unknown');
                    return { error: 'settings_revision_unknown' };
                }
                let result: ModeSettingsSaveResult;
                try {
                    result = await deps.updateSettings(modeId, patch, revision);
                } catch (e) {
                    const message = (e as Error)?.message ?? 'settings_save_failed';
                    requeueFailedPatch();
                    reportError(modeId, message);
                    return { error: message };
                }
                if (result.conflict) {
                    if (conflictRetries >= MAX_CONFLICT_RETRIES_PER_FLUSH) {
                        requeueFailedPatch();
                        reportError(modeId, 'settings_save_conflict');
                        return { error: 'settings_save_conflict' };
                    }
                    conflictRetries += 1;
                    try {
                        const fresh = await deps.getSettings(modeId);
                        if (fresh && fresh.revision !== undefined) {
                            latestRevisionByMode.set(modeId, fresh.revision);
                        }
                    } catch (e) {
                        const message = (e as Error)?.message ?? 'settings_load_failed';
                        requeueFailedPatch();
                        reportError(modeId, message);
                        return { error: message };
                    }
                    // Requeue the failed patch UNDERNEATH newer local pending
                    // fields so a user's later same-field edit wins over the
                    // stale failed write.
                    const newerPending = pendingPatches.get(modeId) ?? {};
                    pendingPatches.set(modeId, mergeModeSettingsPatch(patch, newerPending));
                    return {};
                }
                if (result.success) {
                    latestRevisionByMode.set(modeId, result.revision);
                    reportApplied(modeId, result);
                    return {};
                }
                const message = result.error ?? 'settings_save_failed';
                requeueFailedPatch();
                reportError(modeId, message);
                return { error: message };
            })().finally(() => {
                if (inFlightSaves.get(modeId) === savePromise) {
                    inFlightSaves.delete(modeId);
                }
            });

            inFlightSaves.set(modeId, savePromise);
            const outcome = await savePromise;
            if (outcome.error) throw new Error(outcome.error);

            if (!pendingPatches.has(modeId)) return;
        }
    }

    function clearDebounce(modeId: string): void {
        const handle = debounceTimers.get(modeId);
        if (handle !== undefined) {
            clearTimer(handle);
            debounceTimers.delete(modeId);
        }
    }

    return {
        setKnownRevision: (modeId, revision) => {
            latestRevisionByMode.set(modeId, revision);
        },
        getKnownRevision: (modeId) => latestRevisionByMode.get(modeId),
        queuePatch: (modeId, patch) => {
            const existing = pendingPatches.get(modeId) ?? {};
            pendingPatches.set(modeId, mergeModeSettingsPatch(existing, patch));
            clearDebounce(modeId);
            debounceTimers.set(modeId, setTimer(() => {
                debounceTimers.delete(modeId);
                // The flush loop owns all error surfacing via onError; the
                // rejection contract exists for explicit flush awaiters
                // (duplicate/switch), not for the debounce fire-and-forget.
                void flushModeSettingsPatch(modeId).catch(() => {});
            }, debounceMs));
        },
        flushModeSettingsPatch,
        flushAllModeSettingsPatches: flushModeSettingsPatch,
        quiesceForModeMutation: async (modeId) => {
            await flushModeSettingsPatch(modeId);
            // Flush resolved: pending is empty by the drain loop's construction.
            // Disarm the still-armed debounce timer so it cannot fire a
            // mid-mutation no-op flush (or, worse, flush an edit that landed
            // just before the mutation onto the post-mutation revision).
            clearDebounce(modeId);
        },
        hasPendingOrInFlight: (modeId) => Boolean(
            inFlightSaves.has(modeId) ||
            Object.keys(pendingPatches.get(modeId) ?? {}).length,
        ),
        cancelPending: (modeId) => {
            clearDebounce(modeId);
            pendingPatches.delete(modeId);
        },
    };
}
