type IpcLike = {
    handle(channel: string, listener: (...args: any[]) => any): void;
};

type ModesIpcDeps = {
    getModesManager: () => any;
    isProOrTrialActive: () => boolean;
    refreshActiveMode: (reason: string, modeId?: string | null) => void;
    sendToWindows: (channel: string, payload: any) => void;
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
            if (result.success) notifySettings(modeId, 'settings-updated');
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
            if (result.success) notifySettings(modeId, 'settings-reset');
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

    ipc.handle('modes:update', async (_event: any, modeId: string, updates: any) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const result = deps.getModesManager().applyLegacyModeUpdate
                ? deps.getModesManager().applyLegacyModeUpdate(modeId, updates)
                : (deps.getModesManager().updateMode(modeId, updates), { success: true });
            if (result.success) notifySettings(modeId, 'legacy-mode-updated');
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'mode_update_failed' };
        }
    });

    ipc.handle('trigger:get-config', async (_event: any, modeId?: string) => {
        try {
            return { success: true, config: deps.getModesManager().getTriggerConfig(modeId) };
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'trigger_config_load_failed' };
        }
    });

    ipc.handle('trigger:set-config', async (_event: any, modeId: string, config: any) => {
        const blocked = requirePro();
        if (blocked) return blocked;
        try {
            const result = deps.getModesManager().setTriggerConfig(modeId, config);
            if (result.success) notifySettings(modeId, 'trigger-config-updated');
            return result;
        } catch (e: any) {
            return { success: false, error: e?.message ?? 'trigger_config_update_failed' };
        }
    });
}
