type IpcLike = {
    handle(channel: string, listener: (...args: any[]) => any): void;
};

type ModesIpcDeps = {
    getModesManager: () => any;
    isProOrTrialActive: () => boolean;
    refreshActiveMode: (reason: string, modeId?: string | null) => void;
    sendToWindows: (channel: string, payload: any) => void;
    /**
     * Dialog + parse step for `modes:upload-document` (Task 5). The seam owns
     * no electron/fs imports, so the picker is injected; production registers
     * its handlers inline in ipcHandlers.ts with the real dialog/parser.
     */
    pickAndParseDocument?: (modeId: string) => Promise<{
        success: boolean;
        cancelled?: boolean;
        fileName?: string;
        content?: string;
        mimeType?: string;
        error?: string;
    }>;
    /**
     * Task 6: after a `modes:update-settings` write that changed the ACTIVE
     * mode's dynamicActions, the seam asks the host to re-read the active mode
     * snapshot and swap the running session's detector (production routes this
     * to IntelligenceManager.refreshDynamicActionContextForActiveMode — the
     * unrevisioned trigger:set-config → reloadTriggerConfig bypass is gone).
     */
    refreshDynamicActionContextForActiveMode?: (modeId: string) => void;
};

export function registerModePresetIpcHandlers(params: {
    ipc: IpcLike;
    appState: any;
    deps: ModesIpcDeps;
}): void {
    const { ipc, deps } = params;

    const requirePro = () => deps.isProOrTrialActive() ? null : { success: false, error: 'pro_required' };
    const notifySettings = (modeId: string, reason: string) => {
        deps.refreshActiveMode(reason, modeId);
        deps.sendToWindows('mode-settings-changed', { modeId, reason });
    };

    ipc.handle('modes:get-presets', async () => {
        try {
            return { success: true, presets: deps.getModesManager().getPresetLibrary() };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'preset_load_failed' };
        }
    });

    ipc.handle('modes:create-from-preset', async (_event: any, payload: { presetId: string; name: string }) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const mode = deps.getModesManager().createModeFromPreset(payload);
            notifySettings(mode.id, 'mode-created-from-preset');
            return { success: true, mode };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_create_failed' };
        }
    });

    ipc.handle('modes:get-settings', async (_event: any, modeId: string) => {
        try {
            return { success: true, ...deps.getModesManager().getModeSettings(modeId) };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_settings_load_failed' };
        }
    });

    ipc.handle('modes:update-settings', async (_event: any, modeId: string, settings: any, expectedRevision?: number) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const result = deps.getModesManager().updateModeSettings(modeId, settings, expectedRevision);
            if (result.success) {
                notifySettings(modeId, 'settings-updated');
                // Trigger policy and dynamic actions now flow exclusively
                // through this revision-checked path; refreshing the running
                // detector here replaces the retired trigger:set-config bypass.
                if (settings && typeof settings === 'object' && Object.prototype.hasOwnProperty.call(settings, 'dynamicActions')) {
                    try {
                        const active = deps.getModesManager().getActiveMode?.();
                        if (active && active.id === modeId) {
                            deps.refreshDynamicActionContextForActiveMode?.(modeId);
                        }
                    } catch { /* non-fatal — refresh must not break the save ack */ }
                }
            }
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_settings_update_failed' };
        }
    });

    ipc.handle('modes:reset-to-preset', async (_event: any, modeId: string, presetId?: string) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const result = deps.getModesManager().resetModeToPreset(modeId, presetId);
            if (result.success) {
                notifySettings(modeId, 'settings-reset');
                // Reset replaces the complete saved settings row (dynamicActions
                // included) — refresh the running detector when the ACTIVE mode
                // was reset, mirroring the production inline registration.
                try {
                    const active = deps.getModesManager().getActiveMode?.();
                    if (active && active.id === modeId) {
                        deps.refreshDynamicActionContextForActiveMode?.(modeId);
                    }
                } catch { /* non-fatal — refresh must not break the reset ack */ }
            }
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_reset_failed' };
        }
    });

    ipc.handle('modes:export', async (_event: any, modeId: string) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            return { success: true, export: deps.getModesManager().exportMode(modeId) };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_export_failed' };
        }
    });

    ipc.handle('modes:import', async (_event: any, payload: any) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const result = deps.getModesManager().importMode(payload);
            if (result.success && result.mode?.id) notifySettings(result.mode.id, 'mode-imported');
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_import_failed' };
        }
    });

    // Task 6: the wire accepts only neutral row fields. Prompt content is
    // owned by the revisioned `modes:update-settings` path; the legacy blob
    // field no longer exists anywhere on the public modes surface.
    ipc.handle('modes:update', async (_event: any, modeId: string, updates: { name?: string; templateType?: string }) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            // updateMode itself resolves with the structured result (revisioned
            // writer, or the legacy partial writer's visible failure when the
            // revisioned writer is absent) — no void-resolution success here.
            const manager = deps.getModesManager();
            const result = manager.applyLegacyModeUpdate
                ? manager.applyLegacyModeUpdate(modeId, updates)
                : manager.updateMode(modeId, updates);
            if (result.success) {
                notifySettings(modeId, 'legacy-mode-updated');
                // A templateType change replaces the preset-derived settings
                // wholesale; refresh the running detector when the ACTIVE mode
                // changed template (production parity).
                if (updates.templateType !== undefined) {
                    try {
                        const active = deps.getModesManager().getActiveMode?.();
                        if (active && active.id === modeId) {
                            deps.refreshDynamicActionContextForActiveMode?.(modeId);
                        }
                    } catch { /* non-fatal — refresh must not break the update ack */ }
                }
            }
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_update_failed' };
        }
    });

    // ── Task 5: mode documents + duplication ─────────────────────────────
    // Mirror of the production inline registrations in ipcHandlers.ts. The
    // fire-and-forget indexing kick for unpinned documents broadcasts the
    // `mode-document-index-status` event once indexing settles.

    const currentIndexStatus = (manager: any, modeId: string, modeDocumentId: string) => {
        const statuses = manager.getDocumentIndexStatuses(modeId) ?? [];
        return statuses.find((s: any) => s.modeDocumentId === modeDocumentId) ?? null;
    };
    const kickDocumentIndexing = (manager: any, modeId: string, document: any) => {
        if (!document || document.pinned) return; // pinned documents are prompt blocks, never retrieval sources
        void (async () => {
            try {
                await manager.indexModeDocument(document);
            } catch { /* indexing failure keeps lexical fallback; status stays non-ready */ }
            const status = currentIndexStatus(manager, modeId, document.id)?.status ?? 'pending';
            deps.sendToWindows('mode-document-index-status', {
                modeId,
                modeDocumentId: document.id,
                documentId: document.documentId,
                status,
            });
        })();
    };

    ipc.handle('modes:get-documents', async (_event: any, modeId: string) => {
        try {
            return deps.getModesManager().getDocuments(modeId);
        } catch (e: any) {
            return [];
        }
    });

    ipc.handle('modes:upload-document', async (_event: any, modeId: string) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const picked = deps.pickAndParseDocument
                ? await deps.pickAndParseDocument(modeId)
                : { success: false, error: 'document_picker_unavailable' };
            if (!picked?.success) return picked;
            const manager = deps.getModesManager();
            const document = manager.addDocument({
                modeId,
                displayName: picked.fileName,
                content: picked.content,
                pinned: false,
                originalName: picked.fileName,
                mimeType: picked.mimeType,
            });
            const indexStatus = currentIndexStatus(manager, modeId, document.id);
            kickDocumentIndexing(manager, modeId, document);
            return { success: true, document, indexStatus };
        } catch (e: any) {
            return { success: false, error: e?.code ?? e?.message ?? 'document_upload_failed' };
        }
    });

    ipc.handle('modes:add-text-document', async (_event: any, params: { modeId: string; displayName: string; content: string; pinned?: boolean }) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const manager = deps.getModesManager();
            const document = manager.addTextDocument(params);
            const indexStatus = currentIndexStatus(manager, params.modeId, document.id);
            kickDocumentIndexing(manager, params.modeId, document);
            return { success: true, document, indexStatus };
        } catch (e: any) {
            // Mirrors the production catch in ipcHandlers.ts (FIX-009 posture):
            // never echo raw error.message to the renderer (uncoded sqlite
            // errors embed SQL text and absolute paths); only whitelisted
            // pinned_document* structured codes pass through.
            const code = typeof e?.code === 'string' ? String(e.code) : null;
            if (code && code.startsWith('pinned_document')) {
                return { success: false, error: code };
            }
            return { success: false, error: 'document_add_failed' };
        }
    });

    ipc.handle('modes:get-document-index-status', async (_event: any, modeId: string) => {
        try {
            return { success: true, statuses: deps.getModesManager().getDocumentIndexStatuses(modeId) };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'document_index_status_failed' };
        }
    });

    ipc.handle('modes:set-document-pinned', async (_event: any, modeDocumentId: string, pinned: boolean) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            return deps.getModesManager().setDocumentPinned(modeDocumentId, pinned);
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'document_pin_failed' };
        }
    });

    ipc.handle('modes:delete-document', async (_event: any, modeDocumentId: string) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            // The manager propagates store-level failures (structured, never
            // thrown by the store) so the renderer sees success:false and keeps
            // the row.
            return deps.getModesManager().deleteDocument(modeDocumentId);
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'document_delete_failed' };
        }
    });

    ipc.handle('modes:duplicate', async (_event: any, modeId: string, name?: string) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const mode = deps.getModesManager().duplicateMode(modeId, { name });
            notifySettings(mode.id, 'mode-duplicated');
            return { success: true, mode };
        } catch (e: any) {
            // Mirrors the production catch in ipcHandlers.ts (FIX-009 posture):
            // never echo raw error.message to the renderer (uncoded sqlite
            // errors embed SQL text and absolute paths); only whitelisted
            // pinned_document* structured codes pass through.
            const code = typeof e?.code === 'string' ? String(e.code) : null;
            if (code && code.startsWith('pinned_document')) {
                return { success: false, error: code };
            }
            return { success: false, error: 'mode_duplicate_failed' };
        }
    });
}
