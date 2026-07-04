export type ModeKind =
    | 'general'
    | 'looking-for-work'
    | 'sales'
    | 'recruiting'
    | 'team-meet'
    | 'lecture'
    | 'technical-interview'
    | 'dnd-dm-helper'
    | 'negotiation'
    | 'custom';

export type CompatibilityTemplateType =
    | 'general'
    | 'looking-for-work'
    | 'sales'
    | 'recruiting'
    | 'team-meet'
    | 'lecture'
    | 'technical-interview'
    | 'dnd-dm-helper';

const BUILTIN_KINDS = new Set<ModeKind>([
    'general',
    'looking-for-work',
    'sales',
    'recruiting',
    'team-meet',
    'lecture',
    'technical-interview',
    'dnd-dm-helper',
]);

const ALIASES: Record<string, ModeKind> = {
    general: 'general',
    sales: 'sales',
    recruiting: 'recruiting',
    recruit: 'recruiting',
    lecture: 'lecture',
    'team-meet': 'team-meet',
    team_meet: 'team-meet',
    team_meeting: 'team-meet',
    'team-meeting': 'team-meet',
    'looking-for-work': 'looking-for-work',
    looking_for_work: 'looking-for-work',
    interview: 'looking-for-work',
    'technical-interview': 'technical-interview',
    technical_interview: 'technical-interview',
    technical: 'technical-interview',
    'dnd-dm-helper': 'dnd-dm-helper',
    dnd_dm_helper: 'dnd-dm-helper',
    'dm-helper': 'dnd-dm-helper',
    dm_helper: 'dnd-dm-helper',
    dnd: 'dnd-dm-helper',
    'd&d': 'dnd-dm-helper',
    negotiation: 'negotiation',
};

export function normalizeModeKind(value: unknown): ModeKind {
    if (typeof value !== 'string') return 'custom';
    const key = value.trim().toLowerCase();
    return ALIASES[key] ?? 'custom';
}

export function modeKindToTemplateType(kind: ModeKind): CompatibilityTemplateType {
    if (kind === 'custom' || kind === 'negotiation') return 'general';
    return kind;
}

export function templateTypeToModeKind(templateType: unknown): ModeKind {
    return normalizeModeKind(templateType);
}

export interface LegacyModeClassification {
    ownership: 'builtin' | 'user';
    modeKind: ModeKind;
    reason: string;
}

export function classifyLegacyModeRow(row: {
    id?: string | null;
    name?: string | null;
    template_type?: string | null;
    mode_kind?: string | null;
    preset_id?: string | null;
    is_builtin?: number | boolean | null;
}): LegacyModeClassification {
    const modeKind = normalizeModeKind(row.mode_kind ?? row.template_type);
    const id = String(row.id ?? '');
    const stableBuiltinId = id === 'mode_general_default' || id.startsWith('mode_builtin_');
    const hasStablePresetMetadata = Boolean(row.preset_id && row.is_builtin && BUILTIN_KINDS.has(modeKind));

    if (stableBuiltinId || hasStablePresetMetadata) {
        return { ownership: 'builtin', modeKind, reason: stableBuiltinId ? 'stable_builtin_id' : 'stable_preset_metadata' };
    }

    return { ownership: 'user', modeKind, reason: 'legacy_identity_is_mutable' };
}

export function isFactoryBuiltInKind(kind: ModeKind): boolean {
    return BUILTIN_KINDS.has(kind);
}
