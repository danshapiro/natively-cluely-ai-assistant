import type { AnswerType } from '../../llm/AnswerPlanner';
import type { ActionTrigger } from '../dynamic-actions/DynamicActionDetector';
import { DEFAULT_TRANSCRIPT_POLICY, normalizeTranscriptPolicy, type TranscriptPolicy } from './TranscriptPolicy';
import { modeKindToTemplateType, normalizeModeKind, type ModeKind } from './ModeKind';

export const MODE_SETTINGS_SCHEMA_VERSION = 2;

export interface ModeTriggerCriterion {
    id: string;
    type: 'silence' | 'punctuation' | 'interval' | 'wordCount' | 'confidence' | 'questionSignal';
    threshold: number;
    enabled: boolean;
}

export interface ModeTriggerConfig {
    enabled: boolean;
    criteria: ModeTriggerCriterion[];
    fastModelGate: {
        enabled: boolean;
        model: string;
        gatePrompt: string;
        transcriptWindow: number;
    };
    bigModel: {
        transcriptWindow: number;
        cooldown: number;
    };
    debounceMs: number;
    /**
     * Which transcript channel(s) can fire proactive suggestions. Defaults to
     * ['interviewer'] (system/other-side audio only) to preserve legacy
     * behavior. Modes like the D&D DM Helper add 'user' so the DM's own mic
     * (monologuing) can also trigger.
     */
    triggerSpeakers: Array<'interviewer' | 'user'>;
}

export interface ModeRoutingProfile {
    fallbackLiveAnswerType: AnswerType | null;
    fallbackManualAnswerType: AnswerType | null;
    requiredContextLayers?: string[];
    forbiddenContextLayers?: string[];
}

export interface ModeDynamicActionPattern {
    /** Stable row id so the renderer can attach validation warnings to the exact edited pattern row. */
    id: string;
    kind: 'phrase' | 'regex';
    value: string;
}

export interface ModeDynamicActionTrigger {
    id: string;
    enabled: boolean;
    type: string;
    label: string;
    priority: number;
    promptInstruction: string;
    patterns: ModeDynamicActionPattern[];
    answerStyle?: ActionTrigger['answerStyle'];
}

export interface ModeSummarySection {
    title: string;
    description: string;
}

export interface ModeSettings {
    schemaVersion: number;
    modeKind: ModeKind;
    templateType: string;
    systemPrompt: string;
    /** The mode's saved user prompt (the always-pinned "Real-time prompt"). */
    userPrompt: string;
    triggerConfig: ModeTriggerConfig;
    transcriptPolicy: TranscriptPolicy;
    dynamicActions: ModeDynamicActionTrigger[];
    routingProfile: ModeRoutingProfile;
    summarySections: ModeSummarySection[];
}

export interface ModePreset {
    id: string;
    version: number;
    modeKind: ModeKind;
    templateType: string;
    label: string;
    description: string;
    icon: string;
    category: string;
    settings: ModeSettings;
}

export const DEFAULT_MODE_TRIGGER_CONFIG: ModeTriggerConfig = {
    enabled: true,
    criteria: [
        { id: 'c1', type: 'punctuation', threshold: 1, enabled: true },
        { id: 'c2', type: 'silence', threshold: 5, enabled: true },
        { id: 'c3', type: 'questionSignal', threshold: 0, enabled: true },
    ],
    fastModelGate: {
        enabled: true,
        model: 'groq/llama-3.1-8b-instant',
        gatePrompt: 'You are evaluating whether the user would benefit from an AI suggestion based on the recent conversation transcript. Consider the active mode and context. Respond with ONLY a JSON object: {"shouldRespond": true/false}',
        transcriptWindow: 60,
    },
    bigModel: {
        transcriptWindow: 180,
        cooldown: 5000,
    },
    debounceMs: 500,
    triggerSpeakers: ['interviewer'],
};

const VALID_TRIGGER_SPEAKERS: Array<'interviewer' | 'user'> = ['interviewer', 'user'];

function normalizeTriggerSpeakers(input: unknown, fallback: Array<'interviewer' | 'user'>): Array<'interviewer' | 'user'> {
    if (!Array.isArray(input)) return cloneJson(fallback);
    const deduped = Array.from(new Set(input.filter((v): v is 'interviewer' | 'user' => VALID_TRIGGER_SPEAKERS.includes(v))));
    return deduped.length > 0 ? deduped : cloneJson(fallback);
}

const NEUTRAL_ROUTING_PROFILE: ModeRoutingProfile = {
    fallbackLiveAnswerType: null,
    fallbackManualAnswerType: null,
};

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

function asString(value: unknown, fallback = ''): string {
    return typeof value === 'string' ? value : fallback;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

export function normalizeTriggerConfig(input?: Partial<ModeTriggerConfig> | null): ModeTriggerConfig {
    const fallback = DEFAULT_MODE_TRIGGER_CONFIG;
    const criteria = Array.isArray(input?.criteria)
        ? input.criteria
            .filter((c: any) => c && typeof c.id === 'string' && typeof c.type === 'string')
            .slice(0, 12)
            .map((c: any) => ({
                id: c.id,
                type: c.type,
                threshold: clampNumber(c.threshold, 0, 0, 3600),
                enabled: c.enabled !== false,
            }))
        : cloneJson(fallback.criteria);

    return {
        enabled: input?.enabled !== false,
        criteria,
        fastModelGate: {
            enabled: input?.fastModelGate?.enabled !== false,
            model: asString(input?.fastModelGate?.model, fallback.fastModelGate.model),
            gatePrompt: asString(input?.fastModelGate?.gatePrompt, fallback.fastModelGate.gatePrompt).slice(0, 4000),
            transcriptWindow: clampNumber(input?.fastModelGate?.transcriptWindow, fallback.fastModelGate.transcriptWindow, 15, 900),
        },
        bigModel: {
            transcriptWindow: clampNumber(input?.bigModel?.transcriptWindow, fallback.bigModel.transcriptWindow, 30, 1800),
            cooldown: clampNumber(input?.bigModel?.cooldown, fallback.bigModel.cooldown, 0, 300000),
        },
        debounceMs: clampNumber(input?.debounceMs, fallback.debounceMs, 0, 60000),
        triggerSpeakers: normalizeTriggerSpeakers(input?.triggerSpeakers, fallback.triggerSpeakers),
    };
}

export function normalizeRoutingProfile(input?: Partial<ModeRoutingProfile> | null, _modeKind: ModeKind = 'custom'): ModeRoutingProfile {
    // Routing defaults (including the D&D DM Helper's) come from saved
    // settings / factory presets via `base` in normalizeModeSettings — there
    // is no per-kind hard override here anymore.
    return {
        ...NEUTRAL_ROUTING_PROFILE,
        ...input,
    };
}

export function normalizeDynamicActions(input: unknown): ModeDynamicActionTrigger[] {
    if (!Array.isArray(input)) return [];
    return input
        .filter((t: any) => t && typeof t.type === 'string' && typeof t.label === 'string')
        .slice(0, 20)
        .map((t: any) => {
            const triggerId = asString(t.id, t.type).slice(0, 80);
            return {
                id: triggerId,
                enabled: t.enabled !== false,
                type: t.type.slice(0, 80),
                label: t.label.slice(0, 80),
                priority: clampNumber(t.priority, 0.5, 0, 1),
                promptInstruction: asString(t.promptInstruction).slice(0, 2000),
                patterns: Array.isArray(t.patterns)
                    ? t.patterns
                        .filter((p: any) => p && (p.kind === 'phrase' || p.kind === 'regex') && typeof p.value === 'string')
                        .slice(0, 20)
                        // Preserve given pattern ids so duplicate/export/preset
                        // round-trips keep them; synthesize a stable id from the
                        // parent action id + pattern index for legacy rows.
                        .map((p: any, index: number) => ({
                            id: asString(p.id, `${triggerId}:pattern:${index}`).slice(0, 120),
                            kind: p.kind,
                            value: p.value.slice(0, 300),
                        }))
                    : [],
                answerStyle: t.answerStyle,
            };
        });
}

export function normalizeModeSettings(input: Partial<ModeSettings> | null | undefined, fallback?: Partial<ModeSettings>): ModeSettings {
    const base = fallback ?? {};
    const modeKind = normalizeModeKind(input?.modeKind ?? base.modeKind ?? input?.templateType ?? base.templateType);
    return {
        schemaVersion: MODE_SETTINGS_SCHEMA_VERSION,
        modeKind,
        templateType: asString(input?.templateType ?? base.templateType, modeKindToTemplateType(modeKind)),
        systemPrompt: asString(input?.systemPrompt ?? base.systemPrompt).slice(0, 60000),
        // Only the new userPrompt field is accepted at runtime; conversion of
        // legacy persisted prompt fields happens once in the DB migration.
        userPrompt: asString(input?.userPrompt ?? base.userPrompt).slice(0, 60000),
        triggerConfig: normalizeTriggerConfig(input?.triggerConfig ?? base.triggerConfig as any),
        transcriptPolicy: normalizeTranscriptPolicy(input?.transcriptPolicy ?? base.transcriptPolicy ?? DEFAULT_TRANSCRIPT_POLICY),
        dynamicActions: normalizeDynamicActions(input?.dynamicActions ?? base.dynamicActions),
        routingProfile: normalizeRoutingProfile(input?.routingProfile ?? base.routingProfile, modeKind),
        summarySections: Array.isArray(input?.summarySections ?? base.summarySections)
            ? (input?.summarySections ?? base.summarySections ?? [])
                .filter((s: any) => s && typeof s.title === 'string')
                .slice(0, 20)
                .map((s: any) => ({ title: s.title.slice(0, 120), description: asString(s.description).slice(0, 1000) }))
            : [],
    };
}

export function normalizeModePreset(input: ModePreset): ModePreset {
    const modeKind = normalizeModeKind(input.modeKind ?? input.id);
    return {
        id: input.id,
        version: Number.isFinite(Number(input.version)) ? Number(input.version) : 1,
        modeKind,
        templateType: input.templateType || modeKindToTemplateType(modeKind),
        label: input.label,
        description: input.description,
        icon: input.icon,
        category: input.category,
        settings: normalizeModeSettings(input.settings, { modeKind, templateType: input.templateType }),
    };
}

export function clonePresetToModeSettings(preset: ModePreset, overrides: Partial<ModeSettings> = {}): ModeSettings {
    return normalizeModeSettings({ ...cloneJson(preset.settings), ...overrides }, preset.settings);
}

export function safeParseModeSettingsJson(raw: unknown): { settings: Partial<ModeSettings> | null; warning?: string } {
    if (!raw || typeof raw !== 'string') return { settings: null };
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? { settings: parsed } : { settings: null, warning: 'settings_json_not_object' };
    } catch {
        return { settings: null, warning: 'invalid_settings_json' };
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface DynamicActionCompileWarning {
    code: string;
    /** Row-level ids so the renderer can place the warning beside the edited row. */
    actionId: string;
    patternId: string | null;
    message: string;
}

export function compileSavedDynamicActionTriggers(input: ModeDynamicActionTrigger[]): { triggers: ActionTrigger[]; warnings: DynamicActionCompileWarning[] } {
    const warnings: DynamicActionCompileWarning[] = [];
    const triggers: ActionTrigger[] = [];

    for (const trigger of normalizeDynamicActions(input)) {
        if (!trigger.enabled) continue;
        const patterns: RegExp[] = [];
        for (const pattern of trigger.patterns) {
            if (!pattern.value.trim()) continue;
            try {
                const source = pattern.kind === 'phrase' ? `\\b${escapeRegExp(pattern.value.trim())}\\b` : pattern.value;
                patterns.push(new RegExp(source, 'i'));
            } catch {
                warnings.push({
                    code: 'invalid_dynamic_action_pattern',
                    actionId: trigger.id,
                    patternId: pattern.id,
                    message: `Pattern is not valid ${pattern.kind}: it could not be compiled, so it will never fire.`,
                });
            }
        }
        if (patterns.length === 0) {
            warnings.push({
                code: 'dynamic_action_no_valid_patterns',
                actionId: trigger.id,
                patternId: null,
                message: 'Action has no usable patterns, so it will never fire.',
            });
            continue;
        }
        triggers.push({
            type: trigger.type,
            patterns,
            priority: trigger.priority,
            label: trigger.label,
            promptInstruction: trigger.promptInstruction,
            answerStyle: trigger.answerStyle,
        });
    }

    return { triggers, warnings };
}
