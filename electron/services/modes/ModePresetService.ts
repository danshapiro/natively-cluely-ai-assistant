import * as crypto from 'crypto';
import { DatabaseManager } from '../../db/DatabaseManager';
import { FACTORY_MODE_PRESETS, getFactoryPreset, getFactoryPresetLibrary } from './factoryModePresets';
import { buildModeRuntimeSnapshot, type ModeRuntimeSnapshot } from './ModeRuntimeAdapter';
import { classifyLegacyModeRow, modeKindToTemplateType, normalizeModeKind } from './ModeKind';
import {
    clonePresetToModeSettings,
    normalizeModePreset,
    normalizeModeSettings,
    safeParseModeSettingsJson,
    type ModeTriggerConfig,
    type ModePreset,
    type ModeSettings,
} from './ModeSettings';
import type { TranscriptPolicy } from './TranscriptPolicy';

export interface ModeExportPayload {
    format: 'natively.mode.v1';
    exportedAt: string;
    mode: {
        name: string;
        modeKind: string;
        templateType: string;
        description: string;
        icon: string;
        settings: ModeSettings;
    };
    referenceFiles: {
        referenceFilesIncluded: false;
        files: Array<{ id: string; fileName: string; byteSize: number; createdAt?: string }>;
    };
}

export class ModePresetService {
    constructor(
        private readonly db: DatabaseManager = DatabaseManager.getInstance(),
        private readonly legacyTriggerConfigsProvider: () => Record<string, unknown> | undefined = () => undefined,
    ) {}

    public ensureSeeded(): { complete: boolean; warnings: Array<{ severity: 'warning'; code: string; modeId?: string }> } {
        const warnings: Array<{ severity: 'warning'; code: string; modeId?: string }> = [];

        for (const preset of getFactoryPresetLibrary()) {
            this.db.upsertModePreset({
                id: preset.id,
                version: preset.version,
                modeKind: preset.modeKind,
                label: preset.label,
                description: preset.description,
                icon: preset.icon,
                category: preset.category,
                settingsJson: JSON.stringify(preset.settings),
                isFactory: true,
            });
        }

        const modes = this.db.getModes();
        const existingStableIds = new Set(modes.map((m: any) => m.id));
        const existingBuiltinKinds = new Set<string>();

        for (const row of modes) {
            const classification = classifyLegacyModeRow(row);
            if (classification.ownership === 'builtin') existingBuiltinKinds.add(classification.modeKind);
            const parsed = safeParseModeSettingsJson(row.settings_json);
            if (parsed.warning) warnings.push({ severity: 'warning', code: parsed.warning, modeId: row.id });
            const hasSavedTriggerConfig = Boolean(parsed.settings && typeof (parsed.settings as any).triggerConfig === 'object' && (parsed.settings as any).triggerConfig);
            const legacyTriggerConfig = this.getLegacyTriggerConfigForRow(row);
            const fallback = this.findPresetForRow(row);
            const effectiveTriggerConfig = (hasSavedTriggerConfig
                ? (parsed.settings as any).triggerConfig
                : legacyTriggerConfig) as ModeTriggerConfig | undefined;
            const transcriptPolicy = effectiveTriggerConfig
                ? this.mergeTranscriptPolicyFromTriggerConfig((parsed.settings ?? fallback.settings).transcriptPolicy, effectiveTriggerConfig)
                : undefined;
            const currentPolicy = (parsed.settings ?? fallback.settings).transcriptPolicy;
            const shouldSyncTranscriptPolicy = Boolean(transcriptPolicy && (
                currentPolicy.fastGateWindowSeconds !== transcriptPolicy.fastGateWindowSeconds ||
                currentPolicy.answerContextWindowSeconds !== transcriptPolicy.answerContextWindowSeconds
            ));
            const hasEmptySavedDynamicActions = Boolean(
                parsed.settings &&
                Array.isArray((parsed.settings as any).dynamicActions) &&
                (parsed.settings as any).dynamicActions.length === 0
            );
            const shouldBackfillDynamicActions = Boolean(
                classification.ownership === 'builtin' &&
                hasEmptySavedDynamicActions &&
                fallback.settings.dynamicActions.length > 0
            );
            if (!parsed.settings || (!hasSavedTriggerConfig && legacyTriggerConfig) || shouldSyncTranscriptPolicy || shouldBackfillDynamicActions) {
                const settings = normalizeModeSettings({
                    ...(parsed.settings ?? fallback.settings),
                    customContext: row.custom_context ?? fallback.settings.customContext,
                    ...(!hasSavedTriggerConfig && legacyTriggerConfig ? { triggerConfig: legacyTriggerConfig as ModeTriggerConfig } : {}),
                    ...(shouldSyncTranscriptPolicy && transcriptPolicy ? { transcriptPolicy } : {}),
                    ...(shouldBackfillDynamicActions ? { dynamicActions: fallback.settings.dynamicActions } : {}),
                }, fallback.settings);
                this.db.applyModeSettingsMutation({
                    modeId: row.id,
                    settingsJson: JSON.stringify(settings),
                    customContext: settings.customContext,
                    templateType: row.template_type ?? fallback.templateType,
                    modeKind: settings.modeKind,
                    presetId: classification.ownership === 'builtin' ? fallback.id : null,
                    presetVersion: classification.ownership === 'builtin' ? fallback.version : 0,
                });
            }
        }

        for (const preset of FACTORY_MODE_PRESETS) {
            const stableId = `mode_builtin_${preset.id.replace(/[^a-z0-9]+/g, '_')}`;
            if (existingBuiltinKinds.has(preset.modeKind) || existingStableIds.has(stableId)) continue;
            this.db.createMode({
                id: stableId,
                name: preset.label,
                templateType: preset.templateType,
                customContext: preset.settings.customContext,
                settingsJson: JSON.stringify(preset.settings),
                presetId: preset.id,
                presetVersion: preset.version,
                isBuiltin: true,
                modeKind: preset.modeKind,
                description: preset.description,
                icon: preset.icon,
            });
            preset.settings.summarySections.forEach((section, i) => {
                this.db.addNoteSection({
                    id: `ns_${stableId}_${i}`,
                    modeId: stableId,
                    title: section.title,
                    description: section.description,
                    sortOrder: i,
                });
            });
        }

        return { complete: true, warnings };
    }

    public getPresetLibrary(): ModePreset[] {
        const rows = this.db.getModePresets();
        if (!rows.length) return getFactoryPresetLibrary();
        return rows.map((row: any) => normalizeModePreset({
            id: row.id,
            version: row.version,
            modeKind: row.mode_kind,
            templateType: row.mode_kind,
            label: row.label,
            description: row.description,
            icon: row.icon,
            category: row.category,
            settings: JSON.parse(row.settings_json),
        }));
    }

    public createFromPreset(params: { presetId: string; name: string }): any {
        const preset = this.getPresetLibrary().find(p => p.id === params.presetId) ?? getFactoryPreset(params.presetId);
        const settings = clonePresetToModeSettings(preset);
        const id = `mode_${crypto.randomUUID()}`;
        this.db.createMode({
            id,
            name: params.name.trim() || preset.label,
            templateType: modeKindToTemplateType(settings.modeKind),
            customContext: settings.customContext,
            settingsJson: JSON.stringify(settings),
            presetId: preset.id,
            presetVersion: preset.version,
            isBuiltin: false,
            modeKind: settings.modeKind,
            description: preset.description,
            icon: preset.icon,
        });
        settings.summarySections.forEach((section, i) => {
            this.db.addNoteSection({
                id: `ns_${crypto.randomUUID()}`,
                modeId: id,
                title: section.title,
                description: section.description,
                sortOrder: i,
            });
        });
        return { id, name: params.name.trim() || preset.label, templateType: modeKindToTemplateType(settings.modeKind), customContext: settings.customContext, isActive: false, createdAt: new Date().toISOString() };
    }

    public getRuntimeSnapshot(modeId: string): ModeRuntimeSnapshot | null {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return null;
        const preset = this.findPresetForRow(row);
        return buildModeRuntimeSnapshot({
            modeRow: row,
            noteSections: this.db.getNoteSections(modeId),
            presetFallback: preset,
            legacyTriggerConfig: this.getLegacyTriggerConfigForRow(row),
        });
    }

    public getActiveRuntimeSnapshot(): ModeRuntimeSnapshot | null {
        const row = this.db.getActiveMode();
        return row ? this.getRuntimeSnapshot(row.id) : null;
    }

    public updateSettings(modeId: string, updates: Partial<ModeSettings>, expectedRevision?: number): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return { success: false, error: 'mode_not_found' };
        const fallback = this.findPresetForRow(row);
        const parsed = safeParseModeSettingsJson(row.settings_json);
        const current = parsed.settings ?? fallback.settings;
        const transcriptPolicy = updates.transcriptPolicy ?? (updates.triggerConfig
            ? {
                ...(current as any).transcriptPolicy,
                fastGateWindowSeconds: updates.triggerConfig.fastModelGate?.transcriptWindow,
                answerContextWindowSeconds: updates.triggerConfig.bigModel?.transcriptWindow,
            }
            : undefined);
        const settings = normalizeModeSettings({ ...current, ...updates, ...(transcriptPolicy ? { transcriptPolicy } : {}) }, fallback.settings);
        return this.db.applyModeSettingsMutation({
            modeId,
            settingsJson: JSON.stringify(settings),
            customContext: settings.customContext,
            templateType: modeKindToTemplateType(settings.modeKind),
            modeKind: settings.modeKind,
            expectedRevision,
        });
    }

    public applyLegacyModeUpdate(id: string, updates: { name?: string; templateType?: string; customContext?: string }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const row = this.db.getModes().find((m: any) => m.id === id);
        if (!row) return { success: false, error: 'mode_not_found' };
        const fallback = this.findPresetForRow(row);
        const parsed = safeParseModeSettingsJson(row.settings_json);
        const nextKind = normalizeModeKind(updates.templateType ?? row.mode_kind ?? row.template_type);
        const templateChanged = updates.templateType !== undefined && nextKind !== normalizeModeKind(row.mode_kind ?? row.template_type);
        const nextPreset = templateChanged ? this.getPresetForKind(nextKind) : fallback;
        const settings = templateChanged
            ? clonePresetToModeSettings(nextPreset, updates.customContext !== undefined ? { customContext: updates.customContext } : {})
            : normalizeModeSettings({
                ...(parsed.settings ?? fallback.settings),
                modeKind: nextKind,
                templateType: modeKindToTemplateType(nextKind),
                customContext: updates.customContext ?? row.custom_context ?? '',
            }, fallback.settings);
        const result = this.db.applyModeSettingsMutation({
            modeId: id,
            settingsJson: JSON.stringify(settings),
            customContext: settings.customContext,
            templateType: settings.templateType,
            modeKind: settings.modeKind,
            name: updates.name,
            description: templateChanged ? nextPreset.description : undefined,
            icon: templateChanged ? nextPreset.icon : undefined,
            presetId: templateChanged ? nextPreset.id : undefined,
            presetVersion: templateChanged ? nextPreset.version : undefined,
        });
        if (result.success && templateChanged) {
            this.replaceNoteSections(id, settings.summarySections);
        }
        return result;
    }

    public resetToPreset(modeId: string, presetId?: string): { success: boolean; revision?: number; error?: string } {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return { success: false, error: 'mode_not_found' };
        const preset = presetId ? getFactoryPreset(presetId) : this.findPresetForRow(row);
        const settings = clonePresetToModeSettings(preset);
        return this.db.applyModeSettingsMutation({
            modeId,
            settingsJson: JSON.stringify(settings),
            customContext: settings.customContext,
            templateType: modeKindToTemplateType(settings.modeKind),
            modeKind: settings.modeKind,
            presetId: preset.id,
            presetVersion: preset.version,
        });
    }

    public exportMode(modeId: string): ModeExportPayload {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) throw new Error('mode_not_found');
        const snapshot = this.getRuntimeSnapshot(modeId);
        if (!snapshot) throw new Error('mode_not_found');
        const files = this.db.getReferenceFiles(modeId).map((file: any) => ({
            id: file.id,
            fileName: file.file_name,
            byteSize: Buffer.byteLength(file.content ?? '', 'utf8'),
            createdAt: file.created_at,
        }));
        return {
            format: 'natively.mode.v1',
            exportedAt: new Date().toISOString(),
            mode: {
                name: row.name,
                modeKind: snapshot.modeKind,
                templateType: snapshot.templateType,
                description: row.description ?? '',
                icon: row.icon ?? '',
                settings: normalizeModeSettings({
                    modeKind: snapshot.modeKind,
                    templateType: snapshot.templateType,
                    systemPrompt: snapshot.prompt.systemPrompt,
                    customContext: snapshot.prompt.customContext,
                    triggerConfig: snapshot.triggerConfig,
                    transcriptPolicy: snapshot.transcriptPolicy,
                    dynamicActions: snapshot.dynamicActions,
                    routingProfile: snapshot.routingProfile,
                    summarySections: snapshot.summarySections,
                }),
            },
            referenceFiles: {
                referenceFilesIncluded: false,
                files,
            },
        };
    }

    public importMode(payload: any): { success: boolean; mode?: any; referenceFilesIncluded: false; error?: string } {
        if (!payload || payload.format !== 'natively.mode.v1' || !payload.mode?.settings) {
            return { success: false, referenceFilesIncluded: false, error: 'invalid_mode_export' };
        }
        const settings = normalizeModeSettings(payload.mode.settings);
        const id = `mode_${crypto.randomUUID()}`;
        const name = String(payload.mode.name || 'Imported mode').trim() || 'Imported mode';
        this.db.createMode({
            id,
            name,
            templateType: modeKindToTemplateType(settings.modeKind),
            customContext: settings.customContext,
            settingsJson: JSON.stringify(settings),
            presetId: null,
            presetVersion: 0,
            isBuiltin: false,
            modeKind: settings.modeKind,
            description: String(payload.mode.description ?? ''),
            icon: String(payload.mode.icon ?? ''),
        });
        settings.summarySections.forEach((section, i) => {
            this.db.addNoteSection({
                id: `ns_${crypto.randomUUID()}`,
                modeId: id,
                title: section.title,
                description: section.description,
                sortOrder: i,
            });
        });
        const mode = { id, name, templateType: modeKindToTemplateType(settings.modeKind), customContext: settings.customContext, isActive: false, createdAt: new Date().toISOString() };
        return { success: true, mode, referenceFilesIncluded: false };
    }

    private findPresetForRow(row: any): ModePreset {
        const kind = normalizeModeKind(row.mode_kind ?? row.template_type);
        return getFactoryPresetLibrary().find(p => p.id === kind || p.modeKind === kind) ?? getFactoryPreset('general');
    }

    private getPresetForKind(modeKind: string): ModePreset {
        const kind = normalizeModeKind(modeKind);
        return getFactoryPresetLibrary().find(p => p.id === kind || p.modeKind === kind) ?? getFactoryPreset('general');
    }

    private mergeTranscriptPolicyFromTriggerConfig(policy: TranscriptPolicy, triggerConfig: ModeTriggerConfig): TranscriptPolicy {
        return {
            ...policy,
            fastGateWindowSeconds: triggerConfig.fastModelGate?.transcriptWindow ?? policy.fastGateWindowSeconds,
            answerContextWindowSeconds: triggerConfig.bigModel?.transcriptWindow ?? policy.answerContextWindowSeconds,
        };
    }

    private replaceNoteSections(modeId: string, sections: ModeSettings['summarySections']): void {
        this.db.deleteAllNoteSections(modeId);
        sections.forEach((section, i) => {
            this.db.addNoteSection({
                id: `ns_${crypto.randomUUID()}`,
                modeId,
                title: section.title,
                description: section.description,
                sortOrder: i,
            });
        });
    }

    private getLegacyTriggerConfigForRow(row: any): Partial<ModeTriggerConfig> | null {
        let configs: Record<string, unknown> | undefined;
        try {
            configs = this.legacyTriggerConfigsProvider();
        } catch {
            return null;
        }
        if (!configs || typeof configs !== 'object') return null;

        const normalizedKind = normalizeModeKind(row.mode_kind ?? row.template_type ?? row.id);
        const candidateKeys = [
            row.id,
            row.mode_kind,
            row.template_type,
            normalizedKind,
            modeKindToTemplateType(normalizedKind),
        ]
            .filter((key): key is string => typeof key === 'string' && key.length > 0)
            .filter((key, index, keys) => keys.indexOf(key) === index);

        for (const key of candidateKeys) {
            const config = configs[key];
            if (config && typeof config === 'object') return config as Partial<ModeTriggerConfig>;
        }
        return null;
    }
}
