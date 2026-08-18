export type ModeKind =
    | 'general'
    | 'looking-for-work'
    | 'sales'
    | 'recruiting'
    | 'team-meet'
    | 'lecture'
    | 'technical-interview'
    | 'dnd-dm-helper'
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

/**
 * The current factory preset ids. Builtin ownership of a legacy row may only
 * be claimed through one of THESE presets — a `mode_builtin_*` id pattern or
 * a retired preset id is not proof of builtin ownership after the
 * mode-contract cutover. Must exactly match the preset ids declared in
 * factoryModePresets.ts (kept inline here to avoid an import cycle:
 * factoryModePresets → ModeSettings → ModeKind).
 */
const FACTORY_BUILTIN_PRESET_IDS = new Set<string>([
    'general',
    'looking-for-work',
    'sales',
    'recruiting',
    'team-meet',
    'lecture',
    'technical-interview',
    'dnd-dm-helper',
]);

const COMPATIBILITY_TEMPLATE_TYPES = new Set<string>([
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
};

export function normalizeModeKind(value: unknown): ModeKind {
    if (typeof value !== 'string') return 'custom';
    const key = value.trim().toLowerCase();
    return ALIASES[key] ?? 'custom';
}

export function modeKindToTemplateType(kind: ModeKind): CompatibilityTemplateType {
    if (!COMPATIBILITY_TEMPLATE_TYPES.has(kind)) return 'general';
    return kind as CompatibilityTemplateType;
}

/**
 * Migration helper: normalize a legacy persisted template_type against the
 * remaining factory catalog. Unknown/retired values map onto the normalized
 * kind's template so legacy rows never carry dead type strings forward.
 */
export function normalizeTemplateTypeCompat(value: unknown, modeKind?: ModeKind): CompatibilityTemplateType {
    if (typeof value === 'string' && COMPATIBILITY_TEMPLATE_TYPES.has(value.trim().toLowerCase())) {
        return value.trim().toLowerCase() as CompatibilityTemplateType;
    }
    return modeKindToTemplateType(normalizeModeKind(modeKind ?? value));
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
    const presetId = typeof row.preset_id === 'string' ? row.preset_id : '';
    // Builtin ownership requires BOTH a current factory preset id AND current
    // builtin metadata. Retired/unknown preset ids (and bare `mode_builtin_*`
    // ids with no valid preset pointer) classify as user-owned so decommissioned
    // rows stay editable instead of pinned to a builtin the app no longer ships.
    const stableBuiltinId = id === 'mode_general_default';
    const hasStablePresetMetadata = Boolean(
        presetId &&
        row.is_builtin &&
        FACTORY_BUILTIN_PRESET_IDS.has(presetId) &&
        BUILTIN_KINDS.has(modeKind),
    );

    if (stableBuiltinId || hasStablePresetMetadata) {
        return { ownership: 'builtin', modeKind, reason: stableBuiltinId ? 'stable_builtin_id' : 'stable_preset_metadata' };
    }

    return { ownership: 'user', modeKind, reason: 'legacy_identity_is_mutable' };
}

export function isFactoryBuiltInKind(kind: ModeKind): boolean {
    return BUILTIN_KINDS.has(kind);
}
