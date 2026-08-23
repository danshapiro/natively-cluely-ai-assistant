// Stale-load guard for the Modes settings panel.
//
// Problem: switching the selected mode A→B previously kicked off unguarded
// promises (documents / note sections / settings). A slower A response could
// resolve after B's load started and overwrite B's editor state, and A's
// document controls stayed live while B was selected.
//
// This module sequences loads: every `load(modeId)` increments a token, and
// a response is only delivered to the sink while its token is still the
// latest. A late A response is discarded; `onSwitch` fires synchronously per
// load so the panel can clear mode-A-async state before B's data arrives.

export interface ModeStateLoaderApi {
    modesGetDocuments?: (modeId: string) => Promise<unknown>;
    modesGetNoteSections?: (modeId: string) => Promise<unknown>;
    modesGetSettings?: (modeId: string) => Promise<any>;
}

export interface ModeStateLoaderSink {
    /** Called synchronously each time a load starts (clear stale A state here). */
    onSwitch(modeId: string): void;
    onDocuments(modeId: string, files: unknown[]): void;
    onNoteSections(modeId: string, sections: unknown[]): void;
    onSettings(modeId: string, result: any): void;
    /**
     * Called when the settings load fails while still current — a structured
     * {success:false,error} resolution OR a transport throw. A swallowed
     * failure leaves the panel in a blank, revision-less state where a
     * keystroke dispatches a save with expectedRevision === undefined (the DB
     * conflict check is skipped for undefined revisions), permanently
     * overwriting persisted settings. The panel renders this on its inline
     * error banner and keeps the settings controls inert until a successful
     * load.
     */
    onSettingsError?(modeId: string, error: string): void;
}

export interface ModeStateLoader {
    /** Begin loading mode-specific state. Discards any still-in-flight older load's results. */
    load(modeId: string): void;
}

export function createModeStateLoader(api: ModeStateLoaderApi, sink: ModeStateLoaderSink): ModeStateLoader {
    let loadToken = 0;
    return {
        load(modeId: string): void {
            const token = ++loadToken;
            sink.onSwitch(modeId);
            const isCurrent = () => token === loadToken;

            void Promise.resolve()
                .then(() => api.modesGetDocuments?.(modeId))
                .then(files => { if (isCurrent()) sink.onDocuments(modeId, (files as unknown[] | null | undefined) ?? []); })
                .catch(() => {});

            void Promise.resolve()
                .then(() => api.modesGetNoteSections?.(modeId))
                .then(sections => { if (isCurrent()) sink.onNoteSections(modeId, (sections as unknown[] | null | undefined) ?? []); })
                .catch(() => {});

            void Promise.resolve()
                .then(() => api.modesGetSettings?.(modeId))
                .then(result => {
                    if (!isCurrent()) return;
                    if (result?.success && result.settings) {
                        sink.onSettings(modeId, result);
                        return;
                    }
                    // A structured {success:false,error} (or a settings-less
                    // success) must surface exactly like a transport throw.
                    const message = typeof result?.error === 'string' && result.error
                        ? result.error
                        : 'settings_load_failed';
                    sink.onSettingsError?.(modeId, message);
                })
                .catch(e => {
                    if (isCurrent()) sink.onSettingsError?.(modeId, (e as Error)?.message ?? 'settings_load_failed');
                });
        },
    };
}

/** Minimal structural mode-row shape needed to re-drive the editor state load. */
export interface ModeRowLike {
    id: string;
}

export interface ReloadSelectedModeAfterMutationOpts<T extends ModeRowLike> {
    /** Refreshes the mode list and resolves with the fresh rows (undefined on failure). */
    refreshModes: () => Promise<T[] | undefined | null>;
    /** The exact same full editor-state load a mode selection change drives. */
    loadModeState: (mode: T) => void;
}

/**
 * After a wholesale settings mutation of the CURRENTLY selected mode (template
 * change or preset reset), the selection effect never re-fires — selectedModeId
 * is unchanged — so without this the editor keeps showing the PREVIOUS template's
 * saved prompts / trigger config / transcript policy / dynamic actions /
 * validation warnings / note sections, and later edits can write those stale
 * values back over the new preset rows. This re-runs exactly the state-loading
 * path a mode switch uses, fed with the fresh post-mutation mode row. Returns
 * false when the mode vanished (e.g. deleted concurrently) — no load driven.
 */
export async function reloadSelectedModeAfterMutation<T extends ModeRowLike>(
    modeId: string,
    opts: ReloadSelectedModeAfterMutationOpts<T>,
): Promise<boolean> {
    const modes = await opts.refreshModes();
    const fresh = (modes ?? []).find(m => m.id === modeId);
    if (!fresh) return false;
    opts.loadModeState(fresh);
    return true;
}
