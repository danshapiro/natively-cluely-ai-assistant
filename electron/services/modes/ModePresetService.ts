import * as crypto from 'crypto';
import { DatabaseManager } from '../../db/DatabaseManager';
import { FACTORY_MODE_PRESETS, getFactoryPreset, getFactoryPresetLibrary } from './factoryModePresets';
import { buildModeRuntimeSnapshot, type ModeRuntimeSnapshot } from './ModeRuntimeAdapter';
import { classifyLegacyModeRow, modeKindToTemplateType, normalizeModeKind } from './ModeKind';
import {
    clonePresetToModeSettings,
    compileSavedDynamicActionTriggers,
    normalizeModePreset,
    normalizeModeSettings,
    safeParseModeSettingsJson,
    type ModeTriggerConfig,
    type ModePreset,
    type ModeSettings,
} from './ModeSettings';
import type { TranscriptPolicy } from './TranscriptPolicy';

export interface ModeExportPayload {
    format: 'iago.mode.v2';
    exportedAt: string;
    mode: {
        name: string;
        modeKind: string;
        templateType: string;
        description: string;
        icon: string;
        settings: ModeSettings;
    };
    /**
     * Neutral document metadata: describes the mode's linked documents
     * WITHOUT embedding their bytes. Import recreates the mode's settings and
     * note sections only; documents never travel with the payload.
     */
    documents: {
        documentContentsIncluded: false;
        files: Array<{
            modeDocumentId: string;
            documentId: string;
            displayName: string;
            byteSize: number;
            pinned: boolean;
            createdAt?: string;
        }>;
    };
}

export class ModePresetService {
    constructor(
        private readonly db: DatabaseManager = DatabaseManager.getInstance(),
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
            const fallback = this.findPresetForRow(row);
            const effectiveTriggerConfig = (hasSavedTriggerConfig
                ? (parsed.settings as any).triggerConfig
                : undefined) as ModeTriggerConfig | undefined;
            const transcriptPolicy = effectiveTriggerConfig
                ? this.mergeTranscriptPolicyFromTriggerConfig((parsed.settings ?? fallback.settings).transcriptPolicy, effectiveTriggerConfig)
                : undefined;
            const currentPolicy = (parsed.settings ?? fallback.settings).transcriptPolicy;
            const shouldSyncTranscriptPolicy = Boolean(transcriptPolicy && (
                currentPolicy.fastGateWindowSeconds !== transcriptPolicy.fastGateWindowSeconds ||
                currentPolicy.answerContextWindowSeconds !== transcriptPolicy.answerContextWindowSeconds
            ));
            // Migration-backfill discriminator: only a genuinely ABSENT
            // dynamicActions key (a blob saved before the field existed) counts
            // as missing migration data. An explicitly saved array — including
            // `[]`, which is what the settings UI persists when the user deletes
            // every jump-in trigger from a built-in mode — is authoritative user
            // data and must survive restart seeding untouched.
            const dynamicActionsAbsent = Boolean(
                parsed.settings &&
                !Array.isArray((parsed.settings as any).dynamicActions)
            );
            const shouldBackfillDynamicActions = Boolean(
                classification.ownership === 'builtin' &&
                dynamicActionsAbsent &&
                fallback.settings.dynamicActions.length > 0
            );
            if (!parsed.settings || shouldSyncTranscriptPolicy || shouldBackfillDynamicActions) {
                const settings = normalizeModeSettings({
                    ...(parsed.settings ?? fallback.settings),
                    userPrompt: row.user_prompt ?? fallback.settings.userPrompt,
                    ...(shouldSyncTranscriptPolicy && transcriptPolicy ? { transcriptPolicy } : {}),
                    ...(shouldBackfillDynamicActions ? { dynamicActions: fallback.settings.dynamicActions } : {}),
                }, fallback.settings);
                this.db.applyModeSettingsMutation({
                    modeId: row.id,
                    settingsJson: JSON.stringify(settings),
                    userPrompt: settings.userPrompt,
                    templateType: row.template_type ?? fallback.templateType,
                    modeKind: settings.modeKind,
                    presetId: classification.ownership === 'builtin' ? fallback.id : null,
                    presetVersion: classification.ownership === 'builtin' ? fallback.version : 0,
                });
            }
        }

        // Startup factory-mode creation rides the SAME write boundary as
        // create/import (createModeSeeded): against the real db the mode row
        // and its note sections land in ONE transaction
        // (createModeWithNoteSections), so a mid-seed failure leaves NOTHING
        // behind — a half-seeded built-in can never wedge past the next
        // startup, which simply retries the still-missing built-in. A failed
        // seed is VISIBLE but never thrown (startup must still boot): the run
        // reports complete:false with a mode_seed_failed warning instead of
        // the historical silent complete:true. Section ids stay stable
        // (ns_<stableId>_<i>) so re-seeding is identity-stable, as before.
        let complete = true;
        for (const preset of FACTORY_MODE_PRESETS) {
            const stableId = `mode_builtin_${preset.id.replace(/[^a-z0-9]+/g, '_')}`;
            if (existingBuiltinKinds.has(preset.modeKind) || existingStableIds.has(stableId)) continue;
            const seedFailed = this.createModeSeeded({
                id: stableId,
                name: preset.label,
                templateType: preset.templateType,
                userPrompt: preset.settings.userPrompt,
                settingsJson: JSON.stringify(preset.settings),
                presetId: preset.id,
                presetVersion: preset.version,
                isBuiltin: true,
                modeKind: preset.modeKind,
                description: preset.description,
                icon: preset.icon,
            }, preset.settings.summarySections.map((section, i) => ({
                id: `ns_${stableId}_${i}`,
                title: section.title,
                description: section.description,
                sortOrder: i,
            })));
            if (seedFailed) {
                complete = false;
                warnings.push({ severity: 'warning', code: 'mode_seed_failed', modeId: stableId });
            }
        }

        return { complete, warnings };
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

    public createFromPreset(params: { presetId: string; name: string }): { success: true; mode: any; error?: undefined } | { success: false; mode?: undefined; error: string } {
        const preset = this.getPresetLibrary().find(p => p.id === params.presetId) ?? getFactoryPreset(params.presetId);
        const settings = clonePresetToModeSettings(preset);
        const id = `mode_${crypto.randomUUID()}`;
        const name = params.name.trim() || preset.label;
        const modeRow = {
            id,
            name,
            templateType: modeKindToTemplateType(settings.modeKind),
            userPrompt: settings.userPrompt,
            settingsJson: JSON.stringify(settings),
            presetId: preset.id,
            presetVersion: preset.version,
            isBuiltin: false,
            modeKind: settings.modeKind,
            description: preset.description,
            icon: preset.icon,
        };
        const noteSections = settings.summarySections.map((section, i) => ({
            id: `ns_${crypto.randomUUID()}`,
            title: section.title,
            description: section.description,
            sortOrder: i,
        }));
        const seedFailed = this.createModeSeeded(modeRow, noteSections);
        if (seedFailed) return { success: false, error: seedFailed };
        return { success: true, mode: { id, name, templateType: modeKindToTemplateType(settings.modeKind), userPrompt: settings.userPrompt, isActive: false, createdAt: new Date().toISOString() } };
    }

    public getRuntimeSnapshot(modeId: string): ModeRuntimeSnapshot | null {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return null;
        const preset = this.findPresetForRow(row);
        return buildModeRuntimeSnapshot({
            modeRow: row,
            noteSections: this.db.getNoteSections(modeId),
            presetFallback: preset,
        });
    }

    public getActiveRuntimeSnapshot(): ModeRuntimeSnapshot | null {
        const row = this.db.getActiveMode();
        return row ? this.getRuntimeSnapshot(row.id) : null;
    }

    public updateSettings(modeId: string, updates: Partial<ModeSettings>, expectedRevision?: number): { success: boolean; revision?: number; conflict?: boolean; error?: string; dynamicActionWarnings?: Array<{ actionId: string; patternId: string | null; message: string }> } {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return { success: false, error: 'mode_not_found' };
        const fallback = this.findPresetForRow(row);
        const parsed = safeParseModeSettingsJson(row.settings_json);
        const current = parsed.settings ?? fallback.settings;
        // Partial policy patches compose with the CURRENT windows — a single
        // slider edit (the renderer sends one key at a time) must not reset
        // untouched windows to defaults.
        const transcriptPolicy = updates.transcriptPolicy
            ? { ...(current as any).transcriptPolicy, ...updates.transcriptPolicy }
            : (updates.triggerConfig
                ? {
                    ...(current as any).transcriptPolicy,
                    fastGateWindowSeconds: updates.triggerConfig.fastModelGate?.transcriptWindow,
                    answerContextWindowSeconds: updates.triggerConfig.bigModel?.transcriptWindow,
                }
                : undefined);
        const settings = normalizeModeSettings({ ...current, ...updates, ...(transcriptPolicy ? { transcriptPolicy } : {}) }, fallback.settings);
        const result = this.db.applyModeSettingsMutation({
            modeId,
            settingsJson: JSON.stringify(settings),
            userPrompt: settings.userPrompt,
            templateType: modeKindToTemplateType(settings.modeKind),
            modeKind: settings.modeKind,
            expectedRevision,
        });
        if (result.success) {
            // Row-level validation for the persisted action set: invalid regex
            // rows stay saved but disabled (they never compile into the detector),
            // and the warning tells the renderer which action/pattern row is broken.
            return { ...result, dynamicActionWarnings: compileSavedDynamicActionTriggers(settings.dynamicActions).warnings };
        }
        return result;
    }

    /**
     * True when the backing database exposes the revisioned settings writer
     * (applyModeSettingsMutation). The live-verification read port does not;
     * mode-row writes must then route through the legacy partial writer
     * instead of a revisioned mutation.
     */
    public supportsRevisionedUpdates(): boolean {
        return typeof (this.db as { applyModeSettingsMutation?: unknown } | null)?.applyModeSettingsMutation === 'function';
    }

    public applyLegacyModeUpdate(id: string, updates: { name?: string; templateType?: string; userPrompt?: string }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const row = this.db.getModes().find((m: any) => m.id === id);
        if (!row) return { success: false, error: 'mode_not_found' };
        const fallback = this.findPresetForRow(row);
        const parsed = safeParseModeSettingsJson(row.settings_json);
        const nextKind = normalizeModeKind(updates.templateType ?? row.mode_kind ?? row.template_type);
        const templateChanged = updates.templateType !== undefined && nextKind !== normalizeModeKind(row.mode_kind ?? row.template_type);
        const nextPreset = templateChanged ? this.getPresetForKind(nextKind) : fallback;
        const settings = templateChanged
            ? clonePresetToModeSettings(nextPreset, updates.userPrompt !== undefined ? { userPrompt: updates.userPrompt } : {})
            : normalizeModeSettings({
                ...(parsed.settings ?? fallback.settings),
                modeKind: nextKind,
                templateType: modeKindToTemplateType(nextKind),
                userPrompt: updates.userPrompt ?? row.user_prompt ?? '',
            }, fallback.settings);
        const mutation = {
            modeId: id,
            settingsJson: JSON.stringify(settings),
            userPrompt: settings.userPrompt,
            templateType: settings.templateType,
            modeKind: settings.modeKind,
            name: updates.name,
            description: templateChanged ? nextPreset.description : undefined,
            icon: templateChanged ? nextPreset.icon : undefined,
            presetId: templateChanged ? nextPreset.id : undefined,
            presetVersion: templateChanged ? nextPreset.version : undefined,
        };
        // A template change replaces the persisted note-section rows with the
        // new preset's summary sections — and it must do so ATOMICALLY with
        // the mode-row mutation: the composite write boundary lands both in
        // one transaction or not at all, so a failed rewrite can neither
        // leave the row mutated with stale sections nor wedge a retry into
        // "success without repair" (nothing landed, so templateChanged stays
        // true and the retry redoes the whole change).
        if (templateChanged) {
            return this.applyModeMutationWithNoteSections(mutation, settings.summarySections);
        }
        return this.db.applyModeSettingsMutation(mutation);
    }

    public resetToPreset(modeId: string, presetId?: string): { success: boolean; revision?: number; error?: string } {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) return { success: false, error: 'mode_not_found' };
        const preset = presetId ? getFactoryPreset(presetId) : this.findPresetForRow(row);
        const settings = clonePresetToModeSettings(preset);
        // Same atomicity discipline as the template-change path: the runtime
        // adapter prefers nonempty persisted note-section rows over
        // settings.summarySections, so the section rewrite rides in the SAME
        // transaction as the mode-row mutation — a failed rewrite rolls the
        // whole reset back instead of leaving a half-applied reset behind.
        return this.applyModeMutationWithNoteSections({
            modeId,
            settingsJson: JSON.stringify(settings),
            userPrompt: settings.userPrompt,
            templateType: modeKindToTemplateType(settings.modeKind),
            modeKind: settings.modeKind,
            presetId: preset.id,
            presetVersion: preset.version,
        }, settings.summarySections);
    }

    public exportMode(modeId: string): ModeExportPayload {
        const row = this.db.getModes().find((m: any) => m.id === modeId);
        if (!row) throw new Error('mode_not_found');
        const snapshot = this.getRuntimeSnapshot(modeId);
        if (!snapshot) throw new Error('mode_not_found');
        const documents = (this.db as any).getModeDocumentStore?.()?.getModeDocuments(modeId) ?? [];
        const files = documents.map((doc: any) => ({
            modeDocumentId: doc.id,
            documentId: doc.documentId,
            displayName: doc.displayName,
            byteSize: doc.byteSize,
            pinned: doc.pinned,
            createdAt: doc.createdAt,
        }));
        return {
            format: 'iago.mode.v2',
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
                    userPrompt: snapshot.prompt.userPrompt,
                    triggerConfig: snapshot.triggerConfig,
                    transcriptPolicy: snapshot.transcriptPolicy,
                    dynamicActions: snapshot.dynamicActions,
                    routingProfile: snapshot.routingProfile,
                    summarySections: snapshot.summarySections,
                }),
            },
            documents: {
                documentContentsIncluded: false,
                files,
            },
        };
    }

    public importMode(payload: any): { success: boolean; mode?: any; documentContentsIncluded?: false; error?: string } {
        // The profile-era export format carried a `referenceFiles` block. It is
        // rejected outright rather than silently accepted under the new surface.
        if (payload && (payload.format === 'iago.mode.v1' || payload.referenceFiles !== undefined)) {
            return { success: false, documentContentsIncluded: false, error: 'legacy_reference_files_export_unsupported' };
        }
        if (!payload || payload.format !== 'iago.mode.v2' || !payload.mode?.settings) {
            return { success: false, documentContentsIncluded: false, error: 'invalid_mode_export' };
        }
        const settings = normalizeModeSettings(payload.mode.settings);
        const id = `mode_${crypto.randomUUID()}`;
        const name = String(payload.mode.name || 'Imported mode').trim() || 'Imported mode';
        const seedFailed = this.createModeSeeded({
            id,
            name,
            templateType: modeKindToTemplateType(settings.modeKind),
            userPrompt: settings.userPrompt,
            settingsJson: JSON.stringify(settings),
            presetId: null,
            presetVersion: 0,
            isBuiltin: false,
            modeKind: settings.modeKind,
            description: String(payload.mode.description ?? ''),
            icon: String(payload.mode.icon ?? ''),
        }, settings.summarySections.map((section, i) => ({
            id: `ns_${crypto.randomUUID()}`,
            title: section.title,
            description: section.description,
            sortOrder: i,
        })));
        // Creation/import failures propagate as structured failure — never
        // announce an imported mode whose row never landed or is half-seeded.
        if (seedFailed) return { success: false, documentContentsIncluded: false, error: seedFailed };
        const mode = { id, name, templateType: modeKindToTemplateType(settings.modeKind), userPrompt: settings.userPrompt, isActive: false, createdAt: new Date().toISOString() };
        return { success: true, mode, documentContentsIncluded: false };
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

    /**
     * The mode-creation write boundary. Prefers the db's transactional
     * create+seed (mode row + note sections land in ONE transaction or not at
     * all — deleteMode's atomic discipline, so the UI can never announce a
     * half-seeded mode). Older injected/test doubles that lack the
     * transactional writer fall back to the legacy createMode + addNoteSection
     * calls with the same structured-failure discipline: creation gates
     * seeding, and every failure propagates instead of synthesizing a
     * successful mode payload. Void-returning legacy doubles keep their
     * previous treated-as-success contract (mirrors replaceNoteSections).
     * Returns the failure error string, or null on success.
     */
    private createModeSeeded(modeRow: Parameters<DatabaseManager['createMode']>[0], noteSections: Array<{ id: string; title: string; description: string; sortOrder: number }>): string | null {
        const transactional = (this.db as { createModeWithNoteSections?: unknown } | null)?.createModeWithNoteSections;
        if (typeof transactional === 'function') {
            const created = (this.db as any).createModeWithNoteSections({ mode: modeRow, noteSections });
            if (created && created.success === false) return created.error ?? 'mode_create_failed';
            return null;
        }
        const created = this.db.createMode(modeRow);
        if (created && created.success === false) return created.error ?? 'mode_create_failed';
        // Seeding is gated on creation success: a mode row that never landed
        // must not acquire note sections, and a seed failure must propagate
        // instead of reporting success on a silently half-seeded mode.
        for (const section of noteSections) {
            const added = this.db.addNoteSection({ ...section, modeId: modeRow.id });
            if (added && added.success === false) return added.error ?? 'note_section_add_failed';
        }
        return null;
    }

    /**
     * The template-change / preset-reset write boundary. Prefers the db's
     * transactional composite (applyModeSettingsMutationWithNoteSections: the
     * mode-row mutation + section replace land in ONE transaction or not at
     * all — deleteMode's round-14 atomic discipline, createModeWithNoteSections'
     * round-15 composite shape). Older injected/test doubles that lack the
     * composite fall back to the legacy mutation-then-replace sequencing with
     * the same structured-failure discipline: a failed section rewrite
     * surfaces as {success:false} instead of reporting success on a
     * half-applied change. Section ids are minted here at the service edge
     * (identical to createModeSeeded), never inside the db.
     */
    private applyModeMutationWithNoteSections(mutation: Parameters<DatabaseManager['applyModeSettingsMutation']>[0], sections: ModeSettings['summarySections']): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const composite = (this.db as { applyModeSettingsMutationWithNoteSections?: unknown } | null)?.applyModeSettingsMutationWithNoteSections;
        if (typeof composite === 'function') {
            const noteSections = sections.map((section, i) => ({
                id: `ns_${crypto.randomUUID()}`,
                title: section.title,
                description: section.description,
                sortOrder: i,
            }));
            return (this.db as any).applyModeSettingsMutationWithNoteSections({ ...mutation, noteSections });
        }
        const result = this.db.applyModeSettingsMutation(mutation);
        if (!result.success) return result;
        const sectionsReplaced = this.replaceNoteSections(mutation.modeId, sections);
        if (!sectionsReplaced.success) {
            return { success: false, revision: result.revision, error: sectionsReplaced.error ?? 'note_sections_replace_failed' };
        }
        return result;
    }

    /**
     * The template-change / reset note-section rewrite, as a structured result.
     * The db helpers now return {success, error?} instead of swallowing their
     * errors; older injected/test doubles may still return void, which is
     * treated as success (their previous contract). Only reachable through the
     * legacy fallback arm of applyModeMutationWithNoteSections — the real db
     * routes the whole change through the transactional composite.
     */
    private replaceNoteSections(modeId: string, sections: ModeSettings['summarySections']): { success: boolean; error?: string } {
        const deleted = this.db.deleteAllNoteSections(modeId);
        if (deleted && deleted.success === false) return { success: false, error: deleted.error ?? 'note_sections_delete_failed' };
        for (let i = 0; i < sections.length; i++) {
            const section = sections[i];
            const added = this.db.addNoteSection({
                id: `ns_${crypto.randomUUID()}`,
                modeId,
                title: section.title,
                description: section.description,
                sortOrder: i,
            });
            if (added && added.success === false) return { success: false, error: added.error ?? 'note_section_add_failed' };
        }
        return { success: true };
    }
}
