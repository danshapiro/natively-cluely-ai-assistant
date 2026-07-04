import { normalizeModeKind, modeKindToTemplateType, type ModeKind } from './ModeKind';
import { normalizeModeSettings, safeParseModeSettingsJson, type ModePreset, type ModeSettings, type ModeSummarySection } from './ModeSettings';
import { normalizeTranscriptPolicy } from './TranscriptPolicy';

export interface ModeRuntimeWarning {
    severity: 'warning';
    code: string;
    modeId: string;
}

export interface ModeRuntimeSnapshot {
    modeId: string;
    name: string;
    modeKind: ModeKind;
    templateType: string;
    prompt: {
        systemPrompt: string;
        customContext: string;
    };
    triggerConfig: ModeSettings['triggerConfig'];
    transcriptPolicy: ModeSettings['transcriptPolicy'];
    dynamicActions: ModeSettings['dynamicActions'];
    routingProfile: ModeSettings['routingProfile'];
    summarySections: ModeSummarySection[];
    warnings: ModeRuntimeWarning[];
}

export function buildModeRuntimeSnapshot(params: {
    modeRow: any;
    savedSettings?: Partial<ModeSettings> | null;
    noteSections?: any[];
    presetFallback?: ModePreset;
    legacyTriggerConfig?: Partial<ModeSettings['triggerConfig']> | null;
}): ModeRuntimeSnapshot {
    const row = params.modeRow ?? {};
    const modeId = String(row.id ?? '');
    const warnings: ModeRuntimeWarning[] = [];
    const parsed = params.savedSettings ? { settings: params.savedSettings } : safeParseModeSettingsJson(row.settings_json);
    if (parsed.warning) warnings.push({ severity: 'warning', code: parsed.warning, modeId });

    const fallbackSettings = params.presetFallback?.settings;
    const normalized = normalizeModeSettings(parsed.settings, {
        ...fallbackSettings,
        modeKind: normalizeModeKind(row.mode_kind ?? row.template_type ?? fallbackSettings?.modeKind),
        templateType: row.template_type ?? fallbackSettings?.templateType,
        customContext: row.custom_context ?? fallbackSettings?.customContext ?? '',
        triggerConfig: (params.legacyTriggerConfig ?? fallbackSettings?.triggerConfig) as any,
    });

    const modeKind = normalizeModeKind(row.mode_kind ?? normalized.modeKind ?? row.template_type);
    const noteSections = Array.isArray(params.noteSections) && params.noteSections.length > 0
        ? params.noteSections.map((s: any) => ({ title: String(s.title ?? ''), description: String(s.description ?? '') })).filter(s => s.title.trim())
        : normalized.summarySections;

    return {
        modeId,
        name: String(row.name ?? params.presetFallback?.label ?? modeKind),
        modeKind,
        templateType: row.template_type ?? normalized.templateType ?? modeKindToTemplateType(modeKind),
        prompt: {
            systemPrompt: normalized.systemPrompt,
            customContext: normalized.customContext || String(row.custom_context ?? ''),
        },
        triggerConfig: {
            ...normalized.triggerConfig,
            fastModelGate: {
                ...normalized.triggerConfig.fastModelGate,
                transcriptWindow: normalized.transcriptPolicy.fastGateWindowSeconds,
            },
            bigModel: {
                ...normalized.triggerConfig.bigModel,
                transcriptWindow: normalized.transcriptPolicy.answerContextWindowSeconds,
            },
        },
        transcriptPolicy: normalizeTranscriptPolicy(normalized.transcriptPolicy),
        dynamicActions: normalized.dynamicActions,
        routingProfile: normalized.routingProfile,
        summarySections: noteSections,
        warnings,
    };
}
