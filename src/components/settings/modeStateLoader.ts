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
                .then(result => { if (isCurrent() && result?.success && result.settings) sink.onSettings(modeId, result); })
                .catch(() => {});
        },
    };
}
