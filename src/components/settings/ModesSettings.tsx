import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
    X, Plus, Trash2, Upload, FileText, Check, Settings2,
    LayoutGrid, Briefcase, ShoppingCart, Users, Presentation,
    GraduationCap, Code2, Sparkles, ChevronRight, Loader2, FileUp,
    Zap, Clock, Type, Activity, HelpCircle, Cpu, ToggleLeft, ToggleRight,
    Castle, RotateCcw, Download, Copy, Pin, PinOff
} from 'lucide-react';
import { useResolvedTheme } from '../../hooks/useResolvedTheme';
import {
    createModeSettingsSaveQueue,
    type ModeDynamicActionWarning,
    type ModeSettingsPatch,
    type ModeSettingsSaveQueue,
} from './modeSettingsSaveQueue';
import { createModeStateLoader, reloadSelectedModeAfterMutation, type ModeStateLoader } from './modeStateLoader';

const API = () => window.electronAPI;

interface Mode {
    id: string;
    name: string;
    templateType: string;
    userPrompt: string;
    isActive: boolean;
    createdAt: string;
    documentCount: number;
    modeKind?: string;
    description?: string;
    icon?: string;
    settingsRevision?: number;
}

interface ModePreset {
    id: string;
    label: string;
    description: string;
    icon?: string;
    category?: string;
    settings?: any;
}

interface ModeDocument {
    /** Row id in mode_documents (used for delete/pin). */
    id: string;
    /** Shared documents table id. */
    documentId: string;
    modeId: string;
    displayName: string;
    content: string;
    byteSize: number;
    pinned: boolean;
    sortOrder: number;
    createdAt: string;
}

/** Saved jump-in trigger pattern row (mirrors ModeDynamicActionPattern in electron/services/modes/ModeSettings.ts). */
interface DynamicActionPattern {
    id: string;
    kind: 'phrase' | 'regex';
    value: string;
}

/** Saved jump-in trigger row (mirrors ModeDynamicActionTrigger in electron/services/modes/ModeSettings.ts). */
interface DynamicActionTrigger {
    id: string;
    enabled: boolean;
    type: string;
    label: string;
    priority: number;
    promptInstruction: string;
    patterns: DynamicActionPattern[];
    answerStyle?: string;
}

interface TranscriptPolicyState {
    fastGateWindowSeconds: number;
    answerContextWindowSeconds: number;
    retrievalQueryWindowSeconds: number;
}

const DEFAULT_TRANSCRIPT_POLICY: TranscriptPolicyState = {
    fastGateWindowSeconds: 120,
    answerContextWindowSeconds: 300,
    retrievalQueryWindowSeconds: 600,
};

interface NoteSection {
    id: string;
    modeId: string;
    title: string;
    description: string;
    sortOrder: number;
}

const TEMPLATE_ICONS: Record<string, React.FC<any>> = {
    general: Sparkles,
    'looking-for-work': Briefcase,
    sales: ShoppingCart,
    recruiting: Users,
    'team-meet': Presentation,
    lecture: GraduationCap,
    'technical-interview': Code2,
    'dnd-dm-helper': Castle,
};

const TEMPLATE_LABELS: Record<string, string> = {
    general: 'General',
    'looking-for-work': 'Looking for Work',
    sales: 'Sales',
    recruiting: 'Recruiting',
    'team-meet': 'Team Meeting',
    lecture: 'Lecture',
    'technical-interview': 'Technical Interview',
    'dnd-dm-helper': 'D&D DM Helper',
};

const TEMPLATE_DESCRIPTIONS: Record<string, string> = {
    general: 'Adaptive copilot for any conversation',
    'looking-for-work': 'Job interview assistant',
    sales: 'Sales conversation copilot',
    recruiting: 'Interview evaluation assistant',
    'team-meet': 'Meeting notes and action items',
    lecture: 'Learning and study assistant',
    'technical-interview': 'Coding interview copilot',
    'dnd-dm-helper': 'DM-facing advice grounded in campaign docs and table transcript',
};

interface TriggerCriterion {
    id: string;
    type: 'silence' | 'punctuation' | 'interval' | 'wordCount' | 'confidence' | 'questionSignal';
    threshold: number;
    enabled: boolean;
}

interface TriggerConfig {
    enabled: boolean;
    criteria: TriggerCriterion[];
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
    triggerSpeakers: Array<'interviewer' | 'user'>;
}

const CRITERION_LABELS: Record<string, string> = {
    silence: 'Silence (after N seconds)',
    punctuation: 'Punctuation (sentence end)',
    interval: 'Interval (every N seconds)',
    wordCount: 'Word count (min words)',
    confidence: 'Confidence (min STT confidence)',
    questionSignal: 'Question signal (what/how/why/...)',
};

interface ModesSettingsProps {
    onClose: () => void;
    isPremium?: boolean;
    isLoaded?: boolean;
    isTrialActive?: boolean;
    onOpenIagoAPI?: () => void;
}

export const ModesSettings: React.FC<ModesSettingsProps> = ({ onClose }) => {
    const resolvedTheme = useResolvedTheme();
    const [modes, setModes] = useState<Mode[]>([]);
    const [modePresets, setModePresets] = useState<ModePreset[]>([]);
    const [selectedModeId, setSelectedModeId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [editName, setEditName] = useState('');
    const [editTemplate, setEditTemplate] = useState('general');
    const [editUserPrompt, setEditUserPrompt] = useState('');
    const [editSystemPrompt, setEditSystemPrompt] = useState('');
    const [settingsRevision, setSettingsRevision] = useState<number | undefined>(undefined);
    // Loads gate the revision-checked editing controls: until a mode's settings
    // load SUCCEEDS the prompts/sliders/triggers are inert — a keystroke in a
    // blank post-failure editor would save with expectedRevision === undefined
    // (the DB conflict check is skipped for undefined revisions → permanent
    // overwrite). 'failed' additionally offers a retry affordance.
    const [settingsLoadState, setSettingsLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
    const [savingSystemPrompt, setSavingSystemPrompt] = useState(false);
    const [savingUserPrompt, setSavingUserPrompt] = useState(false);
    const [documents, setDocuments] = useState<ModeDocument[]>([]);
    const [noteSections, setNoteSections] = useState<NoteSection[]>([]);
    const [uploadingFile, setUploadingFile] = useState(false);
    const [duplicateBusy, setDuplicateBusy] = useState(false);
    const [newSectionTitle, setNewSectionTitle] = useState('');
    const [newSectionDesc, setNewSectionDesc] = useState('');
    const [showCreateForm, setShowCreateForm] = useState(false);
    const [newModeName, setNewModeName] = useState('');
    const [newModeTemplate, setNewModeTemplate] = useState('general');
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Per-document-row failures (pin budget, delete) — shown NEXT TO the affected row.
    const [documentErrors, setDocumentErrors] = useState<Record<string, string>>({});
    // Per-trigger-row priority parse rejections — same next-to-the-row surface.
    const [priorityErrors, setPriorityErrors] = useState<Record<string, string>>({});
    const [triggerConfig, setTriggerConfig] = useState<TriggerConfig | null>(null);
    const [transcriptPolicy, setTranscriptPolicy] = useState<TranscriptPolicyState>(DEFAULT_TRANSCRIPT_POLICY);
    const [dynamicActions, setDynamicActions] = useState<DynamicActionTrigger[]>([]);
    const [dynamicActionWarnings, setDynamicActionWarnings] = useState<ModeDynamicActionWarning[]>([]);
    const [docIndexStatus, setDocIndexStatus] = useState<Record<string, string>>({});
    const selectedModeRef = useRef<Mode | null>(null);
    const selectOptionClass = resolvedTheme === 'light' ? 'bg-white text-slate-950' : 'bg-[#1a1a1a] text-white';

    // The single merged, revision-checked settings-save path for every
    // settings field (User Prompt, system prompt, transcript windows, trigger
    // policy, jump-in actions). No unrevisioned writer remains.
    const saveQueue: ModeSettingsSaveQueue = useMemo(() => createModeSettingsSaveQueue({
        updateSettings: (modeId, patch: ModeSettingsPatch, expectedRevision?: number) =>
            API().modesUpdateSettings(modeId, patch, expectedRevision),
        getSettings: (modeId) => API().modesGetSettings(modeId),
        onApplied: (modeId, result) => {
            if (selectedModeRef.current?.id === modeId) {
                if (result.revision !== undefined) setSettingsRevision(result.revision);
                setDynamicActionWarnings(result.dynamicActionWarnings ?? []);
            }
        },
        onError: (modeId, message) => {
            if (selectedModeRef.current?.id === modeId) setError(message);
        },
    }), []);

    const templateOptions = modePresets.length > 0
        ? modePresets.map(preset => ({
            value: preset.id,
            label: preset.label,
            description: preset.description,
            Icon: TEMPLATE_ICONS[preset.id] || Sparkles,
        }))
        : Object.entries(TEMPLATE_LABELS).map(([value, label]) => ({
            value,
            label,
            description: TEMPLATE_DESCRIPTIONS[value],
            Icon: TEMPLATE_ICONS[value] || Sparkles,
        }));

    const templateMeta = (template: string) => {
        return templateOptions.find(option => option.value === template) ?? {
            value: template,
            label: TEMPLATE_LABELS[template] ?? template,
            description: TEMPLATE_DESCRIPTIONS[template] ?? '',
            Icon: TEMPLATE_ICONS[template] || Sparkles,
        };
    };

    const fetchModes = useCallback(async (): Promise<Mode[] | undefined> => {
        try {
            const result = await API()?.modesGetAll?.();
            const presetsResult = await API()?.modesGetPresets?.().catch(() => null);
            if (presetsResult?.success && presetsResult.presets) {
                setModePresets(presetsResult.presets as ModePreset[]);
            }
            if (result) {
                setModes(result as Mode[]);
                if (!selectedModeId && result.length > 0) {
                    setSelectedModeId(result[0].id);
                }
            }
            return result as Mode[] | undefined;
        } catch (e) {
            console.error('Failed to fetch modes:', e);
            return undefined;
        } finally {
            setLoading(false);
        }
    }, [selectedModeId]);

    useEffect(() => {
        fetchModes();
    }, [fetchModes]);

    useEffect(() => {
        const unsubscribe = API()?.onModeChanged?.(() => {
            fetchModes();
        });
        return unsubscribe;
    }, [fetchModes]);

    useEffect(() => {
        const unsubscribe = API()?.onModeDocumentIndexStatus?.((data) => {
            if (data?.modeId && data?.modeId === selectedModeRef.current?.id && (data.modeDocumentId || data.documentId)) {
                const key = data.modeDocumentId ?? data.documentId ?? '';
                setDocIndexStatus(prev => ({ ...prev, [key]: data.status ?? prev[key] }));
            }
        });
        return unsubscribe;
    }, []);

    useEffect(() => {
        const unsubscribe = API()?.onModeSettingsChanged?.((event) => {
            if (!event?.modeId || event.modeId === selectedModeId) {
                fetchModes();
            }
        });
        return unsubscribe;
    }, [fetchModes, selectedModeId]);

    const selectedMode = modes.find(m => m.id === selectedModeId) ?? null;
    selectedModeRef.current = selectedMode;

    // Stale-load guard: switching modes A→B discards any still-in-flight mode-A
    // load responses (a slower A response can never overwrite B's editor state),
    // and onSwitch clears mode-A-async state so stale document controls (delete/
    // pin) and stale settings editors are not interactive while B is selected.
    const modeStateLoader: ModeStateLoader = useMemo(() => createModeStateLoader({
        modesGetDocuments: (modeId) => API()?.modesGetDocuments?.(modeId),
        modesGetNoteSections: (modeId) => API()?.modesGetNoteSections?.(modeId),
        modesGetSettings: (modeId) => API()?.modesGetSettings?.(modeId),
    }, {
        onSwitch: () => {
            setDocuments([]);
            setDocumentErrors({});
            setNoteSections([]);
            setEditSystemPrompt('');
            setSettingsRevision(undefined);
            setTriggerConfig(null);
            setTranscriptPolicy({ ...DEFAULT_TRANSCRIPT_POLICY });
            setDynamicActions([]);
            setDynamicActionWarnings([]);
            setPriorityErrors({});
            setSettingsLoadState('loading');
            setSavingSystemPrompt(false);
            setSavingUserPrompt(false);
        },
        onDocuments: (_modeId, files) => setDocuments(files as ModeDocument[]),
        onNoteSections: (_modeId, sections) => setNoteSections(sections as NoteSection[]),
        onSettings: (modeId, result) => {
            const s = result.settings as any;
            setEditSystemPrompt(String(s.systemPrompt ?? ''));
            setSettingsRevision(result.revision);
            saveQueue.setKnownRevision(modeId, result.revision);
            setTriggerConfig((s.triggerConfig ?? null) as TriggerConfig | null);
            setTranscriptPolicy({ ...DEFAULT_TRANSCRIPT_POLICY, ...(s.transcriptPolicy ?? {}) });
            setDynamicActions(Array.isArray(s.dynamicActions) ? s.dynamicActions : []);
            // Dynamic-action validation warnings are recomputed by the service
            // on EVERY settings read (same logic as update time) — consume
            // them instead of clearing, so an on-disk invalid regex keeps its
            // row warning across mode switches / preset reloads / restarts.
            setDynamicActionWarnings(Array.isArray(result.dynamicActionWarnings) ? result.dynamicActionWarnings : []);
            setSettingsLoadState('ready');
            if (typeof s.userPrompt === 'string') {
                setEditUserPrompt(s.userPrompt);
            }
        },
        onSettingsError: (modeId, message) => {
            // A failed settings load MUST surface on the inline error banner
            // and keep the revision-checked controls inert (settingsLoadState
            // stays non-'ready'): editing blank/default state would save with
            // no known revision and permanently overwrite persisted settings.
            if (selectedModeRef.current?.id === modeId) {
                setSettingsLoadState('failed');
                setError(message || 'settings_load_failed');
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }), [saveQueue]);

    const queueSettingsPatch = useCallback((modeId: string, patch: ModeSettingsPatch) => {
        saveQueue.queuePatch(modeId, patch);
    }, [saveQueue]);

    const loadModeState = useCallback((mode: Mode) => {
        setEditName(mode.name);
        setEditTemplate(mode.templateType);
        setEditUserPrompt(String(mode.userPrompt ?? ''));
        setError(null);

        modeStateLoader.load(mode.id);
    }, [modeStateLoader]);

    useEffect(() => {
        if (!selectedMode) return;
        loadModeState(selectedMode);
    }, [selectedModeId]);

    const updateTriggerConfig = (updates: Partial<TriggerConfig>) => {
        if (!triggerConfig || !selectedMode) return;
        const newConfig = { ...triggerConfig, ...updates };
        setTriggerConfig(newConfig);
        // Trigger policy persists through the same revision-checked settings
        // queue as every other settings field (no trigger:get/set-config).
        queueSettingsPatch(selectedMode.id, { triggerConfig: newConfig as unknown as Record<string, unknown> });
    };

    const updateCriterion = (id: string, updates: Partial<TriggerCriterion>) => {
        if (!triggerConfig) return;
        updateTriggerConfig({
            criteria: triggerConfig.criteria.map(c => c.id === id ? { ...c, ...updates } : c),
        });
    };

    const addCriterion = () => {
        if (!triggerConfig) return;
        const newCrit: TriggerCriterion = {
            id: `c${Date.now()}`,
            type: 'silence',
            threshold: 5,
            enabled: true,
        };
        updateTriggerConfig({ criteria: [...triggerConfig.criteria, newCrit] });
    };

    const removeCriterion = (id: string) => {
        if (!triggerConfig) return;
        updateTriggerConfig({ criteria: triggerConfig.criteria.filter(c => c.id !== id) });
    };

    const handleCreateMode = async () => {
        if (!newModeName.trim()) return;
        setCreating(true);
        setError(null);
        try {
            const savedPresetResult = window.electronAPI?.modesCreateFromPreset
                ? await window.electronAPI.modesCreateFromPreset({ presetId: newModeTemplate, name: newModeName.trim() })
                : await window.electronAPI?.modesCreate?.({
                    name: newModeName.trim(),
                    templateType: newModeTemplate,
                });
            if (savedPresetResult?.success && savedPresetResult.mode) {
                await fetchModes();
                setSelectedModeId(savedPresetResult.mode.id);
                setShowCreateForm(false);
                setNewModeName('');
            } else if (savedPresetResult?.error) {
                setError(savedPresetResult.error);
            }
        } catch (e) {
            setError('Failed to create mode');
        } finally {
            setCreating(false);
        }
    };

    const handleSystemPromptChange = (value: string) => {
        if (!selectedModeRef.current) return;
        setEditSystemPrompt(value);
        setSavingSystemPrompt(true);
        const modeId = selectedModeRef.current.id;
        queueSettingsPatch(modeId, { systemPrompt: value });
        // The debounced queue settles shortly after; clear the indicator on it.
        void saveQueue.flushModeSettingsPatch(modeId).then(
            () => { if (selectedModeRef.current?.id === modeId) setSavingSystemPrompt(false); },
            () => { if (selectedModeRef.current?.id === modeId) setSavingSystemPrompt(false); }, // failure already surfaced via onError
        );
    };

    const handleResetMode = async () => {
        if (!selectedMode) return;
        const modeId = selectedMode.id;
        // Flush + quiesce pending settings patches BEFORE the full-settings
        // mutation: reset rewrites every saved settings field and bumps the
        // revision, so a debounced edit that landed afterward would silently
        // restore pre-reset values on the fresh revision. A failed flush
        // aborts the reset (banner), leaving the unsaved edit outstanding.
        try {
            await saveQueue.quiesceForModeMutation(modeId);
        } catch (flushErr) {
            setError(flushErr instanceof Error ? flushErr.message : 'settings_save_failed');
            return;
        }
        try {
            const result = await API()?.modesResetToPreset?.(modeId, selectedMode.modeKind || selectedMode.templateType);
            if (!result?.success) {
                // Routine failures (e.g. pro_required) RESOLVE
                // {success:false,error} instead of rejecting — the catch below
                // never runs for them, so the result must be inspected and the
                // failure surfaced on the inline error banner.
                setError(result?.error ?? 'mode_reset_failed');
                return;
            }
            // Reset rewrites the mode's complete saved settings AND its
            // note-section rows; the selection effect keys on selectedModeId
            // (unchanged) so it never re-fires. Re-drive the exact same
            // full editor-state load a mode switch uses (prompts, trigger
            // config, transcript policy, dynamic actions, validation
            // warnings, note sections, documents) — fed with the fresh
            // post-reset row — instead of the old partial inline reload
            // (which never refreshed trigger config, warnings, or note
            // sections, leaving stale state under the new preset).
            // isStillSelected: if the user switched modes mid-mutation, the
            // reload no-ops instead of populating the editor with this mode's
            // state under the new selection.
            await reloadSelectedModeAfterMutation(modeId, { refreshModes: fetchModes, loadModeState, isStillSelected: () => selectedModeRef.current?.id === modeId });
        } catch (e) {
            console.error('Failed to reset mode:', e);
            setError(e instanceof Error ? e.message : 'mode_reset_failed');
        }
    };

    const handleExportMode = async () => {
        if (!selectedMode) return;
        try {
            const result = await window.electronAPI?.modesExport?.(selectedMode.id);
            if (result?.success) {
                console.log('[ModesSettings] mode export', result.export);
            }
        } catch (e) {
            console.error('Failed to export mode:', e);
        }
    };

    const handleSetActive = async (id: string | null) => {
        try {
            const result = await window.electronAPI?.modesSetActive?.(id);
            if (!result?.success) {
                // Activation failures resolve {success:false,error} (e.g.
                // pro_required) rather than rejecting; surface them on the
                // inline error banner instead of silently refetching.
                setError(result?.error ?? 'mode_activation_failed');
                return;
            }
            await fetchModes();
        } catch (e) {
            console.error('Failed to set active mode:', e);
            setError(e instanceof Error ? e.message : 'mode_activation_failed');
        }
    };

    const handleDeleteMode = async (id: string) => {
        try {
            const result = await window.electronAPI?.modesDelete?.(id);
            if (!result?.success) {
                // Delete failures resolve {success:false,error} (e.g.
                // pro_required) rather than rejecting. A failed deletion must
                // NOT deselect the still-existing mode — surface the failure.
                setError(result?.error ?? 'mode_delete_failed');
                return;
            }
            await fetchModes();
            if (selectedModeId === id) {
                setSelectedModeId(null);
            }
        } catch (e) {
            console.error('Failed to delete mode:', e);
            setError(e instanceof Error ? e.message : 'mode_delete_failed');
        }
    };

    const handleSaveName = async () => {
        if (!selectedMode || !editName.trim()) return;
        try {
            const result = await window.electronAPI?.modesUpdate?.(selectedMode.id, { name: editName.trim() });
            if (!result?.success) {
                // Rename failures resolve {success:false,error} rather than
                // rejecting; surface them. The typed name stays in place so
                // the user can retry after fixing the cause.
                setError(result?.error ?? 'mode_rename_failed');
                return;
            }
            await fetchModes();
        } catch (e) {
            console.error('Failed to update mode name:', e);
            setError(e instanceof Error ? e.message : 'mode_rename_failed');
        }
    };

    const handleSaveTemplate = async (template: string) => {
        if (!selectedMode) return;
        const modeId = selectedMode.id;
        // Same flush-first discipline as reset: a template change replaces the
        // mode's saved settings wholesale (the row-neutral modes:update is the
        // right channel for the mutation itself per Task 6 — only the flush
        // discipline was missing). A failed flush aborts the change (banner).
        try {
            await saveQueue.quiesceForModeMutation(modeId);
        } catch (flushErr) {
            setError(flushErr instanceof Error ? flushErr.message : 'settings_save_failed');
            return;
        }
        // No optimistic selector move: editTemplate only changes after the
        // mutation succeeds. The reload below feeds the fresh post-mutation
        // row into loadModeState, which sets editTemplate from the persisted
        // templateType — on failure the selector stays on the current template.
        try {
            const result = await window.electronAPI?.modesUpdate?.(modeId, { templateType: template });
            if (!result?.success) {
                // Template-update failures resolve {success:false,error}
                // (e.g. pro_required) rather than rejecting; surface them on
                // the inline error banner.
                setError(result?.error ?? 'mode_template_update_failed');
                return;
            }
            // A template change replaces the mode's saved settings and
            // note-section rows wholesale; the selection effect never re-fires
            // for the same selectedModeId, so without this the editor keeps
            // showing the PREVIOUS template's prompts/triggers/policy/actions/
            // warnings/sections (and later edits could write them back).
            // Re-drive the same full editor-state load a mode switch uses —
            // gated on this mode still being the live selection (a mid-flight
            // switch already drove the new selection's own load).
            await reloadSelectedModeAfterMutation(modeId, { refreshModes: fetchModes, loadModeState, isStillSelected: () => selectedModeRef.current?.id === modeId });
        } catch (e) {
            console.error('Failed to update template:', e);
            setError(e instanceof Error ? e.message : 'mode_template_update_failed');
        }
    };

    const handleUserPromptChange = (value: string) => {
        if (!selectedModeRef.current) return;
        setEditUserPrompt(value);
        setSavingUserPrompt(true);
        const modeId = selectedModeRef.current.id;
        queueSettingsPatch(modeId, { userPrompt: value });
        void saveQueue.flushModeSettingsPatch(modeId).then(
            () => { if (selectedModeRef.current?.id === modeId) setSavingUserPrompt(false); },
            () => { if (selectedModeRef.current?.id === modeId) setSavingUserPrompt(false); }, // failure already surfaced via onError
        );
    };

    /** Flush the pending queue for the previous mode BEFORE switching, so a queued patch for mode A can never land on mode B. */
    const handleSelectMode = (nextModeId: string | null) => {
        const previousId = selectedModeRef.current?.id;
        if (previousId && nextModeId && previousId !== nextModeId) {
            // Await/serialize the pending flush before reselecting: selection
            // only changes after mode A's queued patches have been written, so
            // a later keystroke on mode B can never interleave with mode A's
            // in-flight flush. A permanently failed flush BLOCKS the switch —
            // proceeding would navigate away from unsaved edits that never
            // landed.
            void (async () => {
                try {
                    await saveQueue.flushAllModeSettingsPatches(previousId);
                } catch (e) {
                    setError(e instanceof Error ? e.message : 'settings_save_failed');
                    return;
                }
                setSelectedModeId(nextModeId);
            })();
            return;
        }
        setSelectedModeId(nextModeId);
    };

    const handleDuplicateMode = async () => {
        if (!selectedMode || duplicateBusy) return;
        setDuplicateBusy(true);
        setError(null);
        try {
            const sourceId = selectedMode.id;
            // Flush pending edits and refetch so the duplicate copies the LATEST saved state.
            // A permanently failed flush must abort the duplication — otherwise
            // the copy silently picks up stale settings and the original's edits
            // are nowhere.
            try {
                await saveQueue.flushAllModeSettingsPatches(sourceId);
            } catch (flushErr) {
                setError(flushErr instanceof Error ? flushErr.message : 'settings_save_failed');
                return;
            }
            await API()?.modesGetSettings?.(sourceId).then(result => {
                if (result?.success && result.revision !== undefined) {
                    saveQueue.setKnownRevision(sourceId, result.revision);
                }
            }).catch(() => {});
            await API()?.modesGetDocuments?.(sourceId).catch(() => {});
            const result = await API()?.modesDuplicate?.(sourceId, `${selectedMode.name} Copy`);
            if (result?.success && result.mode) {
                await fetchModes();
                setSelectedModeId(result.mode.id);
            } else if (result?.error) {
                setError(result.error);
            }
        } catch (e) {
            setError('Failed to duplicate mode');
        } finally {
            setDuplicateBusy(false);
        }
    };

    const handleUploadFile = async () => {
        if (!selectedMode) return;
        const modeId = selectedMode.id;
        setUploadingFile(true);
        try {
            const result = await API()?.modesUploadDocument?.(modeId);
            if (result?.success) {
                // Selection-consistency gate (the selectedModeRef discipline
                // the settings loads already use): if the user switched modes
                // while the upload/refetch was in flight, this mode's rows
                // must not land under the newly selected mode's editor.
                if (selectedModeRef.current?.id !== modeId) return;
                const indexStatus = result.indexStatus;
                if (indexStatus?.modeDocumentId && indexStatus.status) {
                    setDocIndexStatus(prev => ({ ...prev, [indexStatus.modeDocumentId]: indexStatus.status }));
                }
                const files = await API()?.modesGetDocuments?.(modeId);
                if (selectedModeRef.current?.id !== modeId) return;
                setDocuments((files || []) as ModeDocument[]);
            } else if (result?.error) {
                setError(result.error);
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Failed to upload document');
        } finally {
            setUploadingFile(false);
        }
    };

    const handleDeleteDocument = async (modeDocumentId: string) => {
        // Capture the selection at click time: the post-delete refetch must
        // only be applied while that same mode is STILL selected.
        const modeId = selectedModeRef.current?.id;
        try {
            const result = await API()?.modesDeleteDocument?.(modeDocumentId);
            if (result && result.success === false) {
                setDocumentErrors(prev => ({ ...prev, [modeDocumentId]: result.error ?? 'document_delete_failed' }));
                return;
            }
            setDocumentErrors(prev => { const next = { ...prev }; delete next[modeDocumentId]; return next; });
            if (modeId) {
                const files = await API()?.modesGetDocuments?.(modeId);
                if (selectedModeRef.current?.id === modeId) setDocuments((files || []) as ModeDocument[]);
            }
        } catch (e) {
            setDocumentErrors(prev => ({ ...prev, [modeDocumentId]: e instanceof Error ? e.message : 'document_delete_failed' }));
        }
    };

    const handleToggleDocumentPinned = async (doc: ModeDocument) => {
        const modeId = selectedModeRef.current?.id;
        try {
            const result = await API()?.modesSetDocumentPinned?.(doc.id, !doc.pinned);
            if (result?.success && modeId) {
                setDocumentErrors(prev => { const next = { ...prev }; delete next[doc.id]; return next; });
                const files = await API()?.modesGetDocuments?.(modeId);
                // Apply only if this mode remains the live selection — a
                // mid-flight switch must not receive the old mode's rows.
                if (selectedModeRef.current?.id === modeId) setDocuments((files || []) as ModeDocument[]);
            } else if (result?.error) {
                // Pin failures (e.g. pinned document over budget) render NEXT TO
                // the affected document row — not in a global/distant location.
                setDocumentErrors(prev => ({ ...prev, [doc.id]: result.error ?? 'document_pin_failed' }));
            }
        } catch (e) {
            setDocumentErrors(prev => ({ ...prev, [doc.id]: e instanceof Error ? e.message : 'document_pin_failed' }));
        }
    };

    const updateTranscriptPolicy = (updates: Partial<TranscriptPolicyState>) => {
        if (!selectedMode) return;
        const next = { ...transcriptPolicy, ...updates };
        setTranscriptPolicy(next);
        queueSettingsPatch(selectedMode.id, { transcriptPolicy: next });
    };

    const updateDynamicActions = (next: DynamicActionTrigger[]) => {
        if (!selectedMode) return;
        setDynamicActions(next);
        queueSettingsPatch(selectedMode.id, { dynamicActions: next as unknown as unknown[] });
    };

    const updateDynamicAction = (actionId: string, updates: Partial<DynamicActionTrigger>) => {
        updateDynamicActions(dynamicActions.map(a => a.id === actionId ? { ...a, ...updates } : a));
    };

    // Priority contract: a plain fractional 0..1 decimal — the persisted model
    // (electron normalize clamps into 0..1 with fallback 0.5; the shipped D&D
    // triggers carry 0.9 / 0.86) — NOT a percentage. Empty/non-numeric text
    // and out-of-range numbers (e.g. percentage-style "80") are REJECTED with
    // a per-row inline error and never reach the save queue; accepted values
    // keep two-decimal precision and clamp into [0, 1] as the final guard.
    const PRIORITY_ERROR_MESSAGE = 'Priority must be a number between 0 and 1 (e.g. 0.9).';
    // Strict full-string numeric gate (plain decimals only): parseFloat silently
    // accepts a numeric prefix ("0.8oops" → 0.8), which would clear the visible
    // error and queue a save for invalid text — every character must be part of
    // the number before it is parsed and rounded.
    const PRIORITY_NUMERIC_RE = /^\d+\.?\d*$|^\.\d+$/;
    const handleDynamicActionPriorityChange = (actionId: string, raw: string) => {
        const trimmed = raw.trim();
        const parsed = PRIORITY_NUMERIC_RE.test(trimmed) ? Number(trimmed) : NaN;
        const rounded = Math.round(parsed * 100) / 100;
        if (!trimmed || !Number.isFinite(parsed) || rounded < 0 || rounded > 1) {
            setPriorityErrors(prev => ({ ...prev, [actionId]: PRIORITY_ERROR_MESSAGE }));
            return;
        }
        setPriorityErrors(prev => {
            if (!(actionId in prev)) return prev;
            const next = { ...prev };
            delete next[actionId];
            return next;
        });
        updateDynamicAction(actionId, { priority: Math.min(1, Math.max(0, rounded)) });
    };

    const updateDynamicActionPattern = (actionId: string, patternId: string, updates: Partial<DynamicActionPattern>) => {
        const action = dynamicActions.find(a => a.id === actionId);
        if (!action) return;
        updateDynamicAction(actionId, {
            patterns: action.patterns.map(p => p.id === patternId ? { ...p, ...updates } : p),
        });
    };

    const addDynamicAction = () => {
        const now = Date.now();
        updateDynamicActions([...dynamicActions, {
            id: `da_${now}`,
            enabled: true,
            type: 'phrase',
            label: 'New jump-in trigger',
            priority: 0,
            promptInstruction: '',
            patterns: [{ id: `dap_${now}`, kind: 'phrase', value: '' }],
        }]);
    };

    const addDynamicActionPattern = (actionId: string) => {
        const action = dynamicActions.find(a => a.id === actionId);
        if (!action) return;
        updateDynamicAction(actionId, {
            patterns: [...action.patterns, { id: `dap_${Date.now()}`, kind: 'phrase', value: '' }],
        });
    };

    const removeDynamicActionPattern = (actionId: string, patternId: string) => {
        const action = dynamicActions.find(a => a.id === actionId);
        if (!action) return;
        updateDynamicAction(actionId, { patterns: action.patterns.filter(p => p.id !== patternId) });
    };

    const removeDynamicAction = (actionId: string) => {
        setPriorityErrors(prev => {
            if (!(actionId in prev)) return prev;
            const next = { ...prev };
            delete next[actionId];
            return next;
        });
        updateDynamicActions(dynamicActions.filter(a => a.id !== actionId));
    };

    const handleAddSection = async () => {
        if (!selectedMode || !newSectionTitle.trim()) return;
        const modeId = selectedMode.id;
        try {
            const result = await window.electronAPI?.modesAddNoteSection?.(modeId, newSectionTitle.trim(), newSectionDesc.trim());
            if (!result?.success) {
                // Section-add failures resolve {success:false,error} rather
                // than rejecting; surface them and keep the draft inputs.
                setError(result?.error ?? 'note_section_add_failed');
                return;
            }
            const sections = await window.electronAPI?.modesGetNoteSections?.(modeId);
            // Apply only while this mode is still the live selection (a
            // mid-flight switch must not receive the old mode's rows).
            if (selectedModeRef.current?.id === modeId) {
                setNoteSections((sections || []) as NoteSection[]);
                setNewSectionTitle('');
                setNewSectionDesc('');
            }
        } catch (e) {
            console.error('Failed to add note section:', e);
            setError(e instanceof Error ? e.message : 'note_section_add_failed');
        }
    };

    const handleDeleteSection = async (sectionId: string) => {
        // Same selection-consistency discipline as the document handlers.
        const modeId = selectedModeRef.current?.id;
        try {
            const result = await window.electronAPI?.modesDeleteNoteSection?.(sectionId);
            if (!result?.success) {
                setError(result?.error ?? 'note_section_delete_failed');
                return;
            }
            if (modeId) {
                const sections = await window.electronAPI?.modesGetNoteSections?.(modeId);
                if (selectedModeRef.current?.id === modeId) {
                    setNoteSections((sections || []) as NoteSection[]);
                }
            }
        } catch (e) {
            console.error('Failed to delete note section:', e);
            setError(e instanceof Error ? e.message : 'note_section_delete_failed');
        }
    };

    if (loading) {
        return (
            <div className="w-full h-full flex items-center justify-center bg-bg-main">
                <Loader2 className="animate-spin text-text-tertiary" size={24} />
            </div>
        );
    }

    return (
        <div className="w-full h-full flex bg-bg-main text-text-primary relative" data-theme={resolvedTheme}>
            {/* Close button */}
            <button
                onClick={onClose}
                className="absolute top-4 right-4 z-20 p-1.5 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-item-surface transition-colors"
            >
                <X size={18} />
            </button>

            {/* Left sidebar — Mode list */}
            <div className="w-[260px] h-full border-r border-border-subtle bg-bg-sidebar flex flex-col">
                <div className="px-5 pt-5 pb-3">
                    <h2 className="text-[15px] font-semibold text-text-primary flex items-center gap-2">
                        <LayoutGrid size={16} className="text-text-tertiary" />
                        Modes
                    </h2>
                    <p className="text-[11px] text-text-secondary mt-0.5">AI personas for your sessions</p>
                </div>

                <div className="flex-1 overflow-y-auto px-2 pb-2 custom-scrollbar">
                    {modes.map(mode => {
                        const meta = templateMeta(mode.modeKind || mode.templateType);
                        const Icon = meta.Icon;
                        return (
                            <button
                                key={mode.id}
                                onClick={() => handleSelectMode(mode.id)}
                                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left transition-colors group ${
                                    selectedModeId === mode.id
                                        ? 'bg-bg-item-active text-text-primary'
                                        : 'text-text-secondary hover:bg-bg-item-surface hover:text-text-primary'
                                }`}
                            >
                                <Icon size={15} className="shrink-0 opacity-70" />
                                <span className="flex-1 text-[13px] font-medium truncate">{mode.name}</span>
                                {mode.isActive && (
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
                                )}
                            </button>
                        );
                    })}
                </div>

                {/* Create mode */}
                <div className="p-3 border-t border-border-subtle">
                    {showCreateForm ? (
                        <div className="space-y-2 p-2 rounded-lg bg-bg-card border border-border-subtle">
                            <input
                                type="text"
                                value={newModeName}
                                onChange={e => setNewModeName(e.target.value)}
                                placeholder="Mode name…"
                                autoFocus
                                onKeyDown={e => { if (e.key === 'Enter') handleCreateMode(); if (e.key === 'Escape') setShowCreateForm(false); }}
                                className="w-full bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary"
                            />
                            <select
                                value={newModeTemplate}
                                onChange={e => setNewModeTemplate(e.target.value)}
                                className="w-full bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[12px] text-text-primary focus:outline-none focus:border-accent-primary"
                            >
                                {templateOptions.map(({ value, label }) => (
                                    <option key={value} value={value} className={selectOptionClass}>{label}</option>
                                ))}
                            </select>
                            {error && <p className="text-[11px] text-red-400">{error}</p>}
                            <div className="flex gap-1.5">
                                <button
                                    onClick={handleCreateMode}
                                    disabled={!newModeName.trim() || creating}
                                    className="flex-1 bg-bg-item-active hover:bg-bg-item-surface disabled:opacity-40 rounded-md px-2 py-1.5 text-[11px] font-medium transition-colors flex items-center justify-center gap-1 text-text-primary"
                                >
                                    {creating ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
                                    Create
                                </button>
                                <button
                                    onClick={() => { setShowCreateForm(false); setNewModeName(''); setError(null); }}
                                    className="px-2 py-1.5 text-[11px] text-text-secondary hover:text-text-primary rounded-md transition-colors"
                                >
                                    Cancel
                                </button>
                            </div>
                        </div>
                    ) : (
                        <button
                            onClick={() => setShowCreateForm(true)}
                            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-item-surface transition-colors text-[12px] font-medium"
                        >
                            <Plus size={14} />
                            New Mode
                        </button>
                    )}
                </div>
            </div>

            {/* Right panel — Mode editor */}
            {selectedMode ? (
                <div className="flex-1 overflow-y-auto custom-scrollbar">
                    <div className="p-6 space-y-6">
                        {/* Shared failure surface: save/upload/duplicate errors render
                            here too — never only inside the (usually closed) create form. */}
                        {error && (
                            <p className="text-[11px] text-red-400 bg-red-500/10 border border-red-500/20 rounded-md px-3 py-2">{error}</p>
                        )}
                        {/* A failed settings load keeps the revision-checked
                            controls inert below and offers a retry here. */}
                        {settingsLoadState === 'failed' && (
                            <div className="flex items-center gap-3 rounded-md bg-bg-card border border-border-subtle px-3 py-2">
                                <p className="flex-1 text-[11px] text-text-secondary">Settings unavailable for this mode — editing is disabled until they load.</p>
                                <button
                                    onClick={() => { if (selectedMode) loadModeState(selectedMode); }}
                                    className="text-[11px] font-medium text-text-secondary hover:text-text-primary px-2.5 py-1 rounded-md hover:bg-bg-item-surface transition-colors"
                                >
                                    Retry
                                </button>
                            </div>
                        )}
                        {/* Header */}
                        <div className="flex items-start justify-between">
                            <div className="flex-1">
                                <div className="flex items-center gap-2 mb-1">
                                    {selectedMode.isActive && (
                                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full">
                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                                            Active
                                        </span>
                                    )}
                                </div>
                                <input
                                    type="text"
                                    aria-label="Mode name"
                                    value={editName}
                                    onChange={e => setEditName(e.target.value)}
                                    onBlur={handleSaveName}
                                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                    className="text-xl font-semibold bg-transparent border-none focus:outline-none focus:bg-bg-input rounded-md px-1 -mx-1 text-text-primary"
                                />
                            </div>
                            <div className="flex gap-2">
                                <button
                                    onClick={handleDuplicateMode}
                                    disabled={duplicateBusy}
                                    title="Duplicate mode"
                                    className="p-1.5 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-item-surface transition-colors disabled:opacity-40"
                                >
                                    {duplicateBusy ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />}
                                </button>
                                {selectedMode.isActive ? (
                                    <button
                                        onClick={() => handleSetActive(null)}
                                        className="text-[11px] font-medium text-text-secondary hover:text-text-primary px-3 py-1.5 rounded-lg hover:bg-bg-item-surface transition-colors"
                                    >
                                        Deactivate
                                    </button>
                                ) : (
                                    <button
                                        onClick={() => handleSetActive(selectedMode.id)}
                                        className="text-[11px] font-medium text-emerald-400 hover:text-emerald-300 px-3 py-1.5 rounded-lg hover:bg-emerald-500/10 transition-colors"
                                    >
                                        Set Active
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* Template selector */}
                        <div>
                            <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide mb-2 block">Template</label>
                            <div className="grid grid-cols-2 gap-1.5">
                                {templateOptions.map(({ value, label, Icon }) => {
                                    const isActive = editTemplate === value;
                                    return (
                                        <button
                                            key={value}
                                            onClick={() => handleSaveTemplate(value)}
                                            className={`flex items-center gap-2 px-3 py-2 rounded-lg text-left transition-colors border ${
                                                isActive
                                                    ? 'bg-bg-item-active border-border-muted text-text-primary'
                                                    : 'bg-bg-card border-border-subtle text-text-secondary hover:bg-bg-item-surface hover:text-text-primary'
                                            }`}
                                        >
                                            <Icon size={14} className="shrink-0 opacity-60" />
                                            <span className="text-[12px] font-medium truncate">{label}</span>
                                        </button>
                                    );
                                })}
                            </div>
                            <p className="text-[11px] text-text-tertiary mt-1.5">{templateMeta(editTemplate).description}</p>
                        </div>

                        {/* Revision-checked settings editors: INERT until the
                            mode's settings load succeeds (failed load => blank
                            state + no known revision => any save would be an
                            unprotected overwrite). */}
                        <fieldset disabled={settingsLoadState !== 'ready'} className="space-y-6 min-w-0">
                        {/* System Prompt */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide">System Prompt</label>
                                <div className="flex items-center gap-1.5">
                                    {savingSystemPrompt && (
                                        <span className="text-[10px] text-text-tertiary flex items-center gap-1">
                                            <Loader2 size={10} className="animate-spin" /> saving…
                                        </span>
                                    )}
                                    <button onClick={handleResetMode} className="p-1 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-item-surface" title="Reset to recommended">
                                        <RotateCcw size={13} />
                                    </button>
                                    <button onClick={handleExportMode} className="p-1 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-item-surface" title="Export mode settings">
                                        <Download size={13} />
                                    </button>
                                </div>
                            </div>
                            <textarea
                                value={editSystemPrompt}
                                onChange={e => handleSystemPromptChange(e.target.value)}
                                placeholder="Mode behavior and answer style..."
                                rows={6}
                                maxLength={60000}
                                className="w-full bg-bg-input border border-border-muted rounded-lg px-3 py-2.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary focus:ring-1 focus:ring-accent-primary resize-y leading-relaxed"
                            />
                        </div>

                        {/* User Prompt */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide">User Prompt</label>
                                {savingUserPrompt && (
                                    <span className="text-[10px] text-text-tertiary flex items-center gap-1">
                                        <Loader2 size={10} className="animate-spin" /> saving…
                                    </span>
                                )}
                            </div>
                            <textarea
                                value={editUserPrompt}
                                onChange={e => handleUserPromptChange(e.target.value)}
                                placeholder="Instructions pinned into every AI response. e.g. 'You are a Dungeon Master assistant. Suggest vivid descriptions, plot twists, and NPC dialogue based on the campaign setting.'"
                                rows={4}
                                maxLength={60000}
                                className="w-full bg-bg-input border border-border-muted rounded-lg px-3 py-2.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary focus:ring-1 focus:ring-accent-primary resize-none leading-relaxed"
                            />
                            <p className="text-[10px] text-text-tertiary mt-1">{editUserPrompt.length}/60000 chars · Auto-saved</p>
                        </div>
                        </fieldset>

                        {/* Documents */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide">Documents</label>
                                <button
                                    onClick={handleUploadFile}
                                    disabled={uploadingFile}
                                    className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary px-2.5 py-1 rounded-md hover:bg-bg-item-surface transition-colors disabled:opacity-40"
                                >
                                    {uploadingFile ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                                    Upload
                                </button>
                            </div>
                            {documents.length === 0 ? (
                                <p className="text-[12px] text-text-tertiary px-3 py-4 bg-bg-card rounded-lg border border-dashed border-border-subtle text-center">
                                    No documents yet. PDF, DOCX, TXT, MD supported. Pinned documents load in full; unpinned are retrieved as needed.
                                </p>
                            ) : (
                                <div className="space-y-1">
                                    {documents.map(doc => {
                                        const status = docIndexStatus[doc.id];
                                        return (
                                            <div key={doc.id} className="rounded-lg bg-bg-card border border-border-subtle group">
                                                <div className="flex items-center gap-2 px-3 py-2">
                                                <FileText size={14} className="text-text-tertiary shrink-0" />
                                                <span className="flex-1 text-[12px] text-text-secondary truncate">{doc.displayName}</span>
                                                {status && status !== 'ready' && (
                                                    <span className="text-[10px] text-text-tertiary shrink-0">{status}</span>
                                                )}
                                                <button
                                                    onClick={() => handleToggleDocumentPinned(doc)}
                                                    title={doc.pinned ? 'Unpin document' : 'Pin document'}
                                                    className={`transition-all ${doc.pinned ? 'text-accent-primary' : 'opacity-0 group-hover:opacity-100 text-text-tertiary hover:text-text-primary'}`}
                                                >
                                                    {doc.pinned ? <Pin size={13} /> : <PinOff size={13} />}
                                                </button>
                                                <button
                                                    onClick={() => handleDeleteDocument(doc.id)}
                                                    className="opacity-0 group-hover:opacity-100 text-text-tertiary hover:text-red-400 transition-all"
                                                >
                                                    <Trash2 size={13} />
                                                </button>
                                                </div>
                                                {documentErrors[doc.id] && (
                                                    <p className="px-3 pb-2 -mt-1 text-[10px] text-red-400">{documentErrors[doc.id]}</p>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>

                        {/* Transcript settings + jump-in triggers: the other
                            revision-checked settings editors — same gate. */}
                        <fieldset disabled={settingsLoadState !== 'ready'} className="space-y-6 min-w-0">
                        {/* Transcript settings */}
                        <div>
                            <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide mb-2 block">Transcript Settings</label>
                            <div className="space-y-3 p-3 rounded-lg bg-bg-card border border-border-subtle">
                                <div>
                                    <div className="flex items-center justify-between mb-1">
                                        <span className="text-[11px] font-medium text-text-secondary">Recent transcript</span>
                                        <span className="text-[10px] text-text-tertiary">{transcriptPolicy.answerContextWindowSeconds}s</span>
                                    </div>
                                    <input
                                        type="range"
                                        min={30}
                                        max={600}
                                        value={transcriptPolicy.answerContextWindowSeconds}
                                        onChange={e => updateTranscriptPolicy({ answerContextWindowSeconds: parseInt(e.target.value) })}
                                        className="w-full"
                                    />
                                    <p className="text-[10px] text-text-tertiary mt-0.5">How far back answers consider the conversation.</p>
                                </div>
                                <div>
                                    <div className="flex items-center justify-between mb-1">
                                        <span className="text-[11px] font-medium text-text-secondary">Quick check window</span>
                                        <span className="text-[10px] text-text-tertiary">{transcriptPolicy.fastGateWindowSeconds}s</span>
                                    </div>
                                    <input
                                        type="range"
                                        min={10}
                                        max={300}
                                        value={transcriptPolicy.fastGateWindowSeconds}
                                        onChange={e => updateTranscriptPolicy({ fastGateWindowSeconds: parseInt(e.target.value) })}
                                        className="w-full"
                                    />
                                    <p className="text-[10px] text-text-tertiary mt-0.5">Window used by the fast gate before answering.</p>
                                </div>
                                <div>
                                    <div className="flex items-center justify-between mb-1">
                                        <span className="text-[11px] font-medium text-text-secondary">Retrieval query window</span>
                                        <span className="text-[10px] text-text-tertiary">{transcriptPolicy.retrievalQueryWindowSeconds}s</span>
                                    </div>
                                    <input
                                        type="range"
                                        min={60}
                                        max={900}
                                        value={transcriptPolicy.retrievalQueryWindowSeconds}
                                        onChange={e => updateTranscriptPolicy({ retrievalQueryWindowSeconds: parseInt(e.target.value) })}
                                        className="w-full"
                                    />
                                    <p className="text-[10px] text-text-tertiary mt-0.5">How far back document retrieval looks for context.</p>
                                </div>
                            </div>
                        </div>

                        {/* Jump-in triggers */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-1.5">
                                    <Zap size={12} /> Jump-in triggers
                                </label>
                                <button
                                    onClick={addDynamicAction}
                                    className="flex items-center gap-1 text-[11px] text-text-secondary hover:text-text-primary transition-colors"
                                >
                                    <Plus size={11} /> Add trigger
                                </button>
                            </div>
                            {dynamicActions.length === 0 ? (
                                <p className="text-[12px] text-text-tertiary px-3 py-4 bg-bg-card rounded-lg border border-dashed border-border-subtle text-center">
                                    No jump-in triggers. Add one to make the assistant chime in when a phrase or regex matches the transcript.
                                </p>
                            ) : (
                                <div className="space-y-2">
                                    {dynamicActions.map(action => {
                                        const warnings = dynamicActionWarnings.filter(w => w.actionId === action.id);
                                        return (
                                            <div key={action.id} className="p-2.5 rounded-lg bg-bg-card border border-border-subtle space-y-2">
                                                <div className="flex items-center gap-2">
                                                    <button
                                                        onClick={() => updateDynamicAction(action.id, { enabled: !action.enabled })}
                                                        className="shrink-0"
                                                        title={action.enabled ? 'Disable trigger' : 'Enable trigger'}
                                                    >
                                                        {action.enabled ? (
                                                            <ToggleRight size={18} className="text-emerald-400" />
                                                        ) : (
                                                            <ToggleLeft size={18} className="text-text-tertiary" />
                                                        )}
                                                    </button>
                                                    <input
                                                        type="text"
                                                        value={action.label}
                                                        onChange={e => updateDynamicAction(action.id, { label: e.target.value })}
                                                        placeholder="Trigger label…"
                                                        className="flex-1 bg-bg-input border border-border-muted rounded-md px-2 py-1 text-[12px] text-text-primary focus:outline-none focus:border-accent-primary"
                                                    />
                                                    <input
                                                        type="text"
                                                        inputMode="decimal"
                                                        value={action.priority}
                                                        onChange={e => handleDynamicActionPriorityChange(action.id, e.target.value)}
                                                        title="Priority"
                                                        className={`w-14 bg-bg-input border rounded-md px-1.5 py-1 text-[11px] text-text-secondary text-right focus:outline-none focus:border-accent-primary ${priorityErrors[action.id] ? 'border-red-400' : 'border-border-muted'}`}
                                                    />
                                                    <button
                                                        onClick={() => removeDynamicAction(action.id)}
                                                        className="text-text-tertiary hover:text-red-400 transition-all"
                                                    >
                                                        <Trash2 size={12} />
                                                    </button>
                                                </div>
                                                {priorityErrors[action.id] && (
                                                    <p className="text-[10px] text-red-400">{priorityErrors[action.id]}</p>
                                                )}
                                                <textarea
                                                    value={action.promptInstruction}
                                                    onChange={e => updateDynamicAction(action.id, { promptInstruction: e.target.value })}
                                                    placeholder="What the assistant should do when this trigger fires…"
                                                    rows={2}
                                                    className="w-full bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[11px] text-text-secondary placeholder-text-tertiary focus:outline-none focus:border-accent-primary resize-none leading-relaxed"
                                                />
                                                <div className="space-y-1">
                                                    {action.patterns.map(pattern => {
                                                        const patternWarnings = warnings.filter(w => !w.patternId || w.patternId === pattern.id);
                                                        return (
                                                            <div key={pattern.id}>
                                                                <div className="flex items-center gap-1.5">
                                                                    <div className="flex rounded-md overflow-hidden border border-border-muted shrink-0">
                                                                        <button
                                                                            onClick={() => updateDynamicActionPattern(action.id, pattern.id, { kind: 'phrase' })}
                                                                            className={`px-2 py-0.5 text-[10px] ${pattern.kind === 'phrase' ? 'bg-bg-item-active text-text-primary' : 'text-text-tertiary'}`}
                                                                        >
                                                                            Phrase
                                                                        </button>
                                                                        <button
                                                                            onClick={() => updateDynamicActionPattern(action.id, pattern.id, { kind: 'regex' })}
                                                                            className={`px-2 py-0.5 text-[10px] ${pattern.kind === 'regex' ? 'bg-bg-item-active text-text-primary' : 'text-text-tertiary'}`}
                                                                        >
                                                                            Regex
                                                                        </button>
                                                                    </div>
                                                                    <input
                                                                        type="text"
                                                                        value={pattern.value}
                                                                        onChange={e => updateDynamicActionPattern(action.id, pattern.id, { value: e.target.value })}
                                                                        placeholder={pattern.kind === 'regex' ? 'regular expression…' : 'exact phrase…'}
                                                                        className="flex-1 bg-bg-input border border-border-muted rounded-md px-2 py-1 text-[11px] text-text-secondary placeholder-text-tertiary focus:outline-none focus:border-accent-primary"
                                                                    />
                                                                    <button
                                                                        onClick={() => removeDynamicActionPattern(action.id, pattern.id)}
                                                                        className="text-text-tertiary hover:text-red-400 transition-all"
                                                                    >
                                                                        <Trash2 size={11} />
                                                                    </button>
                                                                </div>
                                                                {patternWarnings.map((w, i) => (
                                                                    <p key={i} className="text-[10px] text-amber-400 mt-0.5">{w.message}</p>
                                                                ))}
                                                            </div>
                                                        );
                                                    })}
                                                    <button
                                                        onClick={() => addDynamicActionPattern(action.id)}
                                                        className="flex items-center gap-1 text-[10px] text-text-tertiary hover:text-text-primary transition-all"
                                                    >
                                                        <Plus size={10} /> Add pattern
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                        </fieldset>

                        {/* Note Sections */}
                        <div>
                            <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide mb-2 block">Note Sections</label>
                            {noteSections.length > 0 && (
                                <div className="space-y-1 mb-2">
                                    {noteSections.map(section => (
                                        <div key={section.id} className="flex items-start gap-2 px-3 py-2 rounded-lg bg-bg-card border border-border-subtle group">
                                            <div className="flex-1">
                                                <p className="text-[12px] font-medium text-text-primary">{section.title}</p>
                                                {section.description && (
                                                    <p className="text-[11px] text-text-secondary mt-0.5">{section.description}</p>
                                                )}
                                            </div>
                                            <button
                                                onClick={() => handleDeleteSection(section.id)}
                                                className="opacity-0 group-hover:opacity-100 text-text-tertiary hover:text-red-400 transition-all mt-0.5"
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                            <div className="flex flex-col gap-1.5 p-2.5 rounded-lg bg-bg-card border border-dashed border-border-subtle">
                                <input
                                    type="text"
                                    value={newSectionTitle}
                                    onChange={e => setNewSectionTitle(e.target.value)}
                                    placeholder="Section title…"
                                    onKeyDown={e => { if (e.key === 'Enter') handleAddSection(); }}
                                    className="bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary"
                                />
                                <input
                                    type="text"
                                    value={newSectionDesc}
                                    onChange={e => setNewSectionDesc(e.target.value)}
                                    placeholder="Description (optional)…"
                                    onKeyDown={e => { if (e.key === 'Enter') handleAddSection(); }}
                                    className="bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary"
                                />
                                <button
                                    onClick={handleAddSection}
                                    disabled={!newSectionTitle.trim()}
                                    className="flex items-center justify-center gap-1 text-[11px] font-medium text-text-secondary hover:text-text-primary disabled:opacity-30 py-1 transition-colors"
                                >
                                    <Plus size={12} /> Add Section
                                </button>
                            </div>
                        </div>

                        {/* Trigger Configuration */}
                        {triggerConfig && (
                            <div className="pt-4 border-t border-border-subtle">
                                <div className="flex items-center justify-between mb-3">
                                    <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-1.5">
                                        <Zap size={12} /> Auto-Suggestions
                                    </label>
                                    <button
                                        onClick={() => updateTriggerConfig({ enabled: !triggerConfig.enabled })}
                                        className="flex items-center gap-1.5 text-[11px] font-medium"
                                    >
                                        {triggerConfig.enabled ? (
                                            <ToggleRight size={20} className="text-emerald-400" />
                                        ) : (
                                            <ToggleLeft size={20} className="text-text-tertiary" />
                                        )}
                                    </button>
                                </div>

                                {triggerConfig.enabled && (
                                    <div className="space-y-4">
                                        {/* Criteria */}
                                        <div>
                                            <p className="text-[10px] text-text-tertiary mb-1.5">Triggers when ANY criterion matches:</p>
                                            <div className="space-y-1">
                                                {triggerConfig.criteria.map(criterion => (
                                                    <div key={criterion.id} className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-bg-card border border-border-subtle group">
                                                        <button
                                                            onClick={() => updateCriterion(criterion.id, { enabled: !criterion.enabled })}
                                                            className={`w-3.5 h-3.5 rounded ${criterion.enabled ? 'bg-emerald-500' : 'bg-bg-item-surface'} flex items-center justify-center shrink-0`}
                                                        >
                                                            {criterion.enabled && <Check size={9} className="text-white" />}
                                                        </button>
                                                        <select
                                                            value={criterion.type}
                                                            onChange={e => updateCriterion(criterion.id, { type: e.target.value as any })}
                                                            className="flex-1 bg-transparent text-[12px] text-text-secondary focus:outline-none"
                                                        >
                                                            {Object.entries(CRITERION_LABELS).map(([value, label]) => (
                                                                <option key={value} value={value} className={selectOptionClass}>{label}</option>
                                                            ))}
                                                        </select>
                                                        {(criterion.type === 'silence' || criterion.type === 'interval' || criterion.type === 'wordCount' || criterion.type === 'confidence') && (
                                                            <input
                                                                type="number"
                                                                value={criterion.threshold}
                                                                onChange={e => updateCriterion(criterion.id, { threshold: parseFloat(e.target.value) || 0 })}
                                                                step={criterion.type === 'confidence' ? 0.05 : 1}
                                                                min={0}
                                                                className="w-14 bg-bg-input border border-border-muted rounded px-1.5 py-0.5 text-[11px] text-text-secondary text-right focus:outline-none focus:border-accent-primary"
                                                            />
                                                        )}
                                                        <button
                                                            onClick={() => removeCriterion(criterion.id)}
                                                            className="opacity-0 group-hover:opacity-100 text-text-tertiary hover:text-red-400 transition-all"
                                                        >
                                                            <Trash2 size={12} />
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                            <button
                                                onClick={addCriterion}
                                                className="flex items-center gap-1 text-[11px] text-text-secondary hover:text-text-primary mt-1.5"
                                            >
                                                <Plus size={11} /> Add criterion
                                            </button>
                                        </div>

                                        {/* React to my voice */}
                                        <div className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-bg-card border border-border-subtle">
                                            <div>
                                                <p className="text-[11px] font-medium text-text-secondary">React to my voice</p>
                                                <p className="text-[10px] text-text-tertiary">Let your own microphone speech trigger proactive suggestions (not just the other side's audio).</p>
                                            </div>
                                            <button
                                                onClick={() => updateTriggerConfig({
                                                    triggerSpeakers: triggerConfig.triggerSpeakers?.includes('user')
                                                        ? ['interviewer']
                                                        : ['interviewer', 'user'],
                                                })}
                                                className="shrink-0"
                                            >
                                                {triggerConfig.triggerSpeakers?.includes('user') ? (
                                                    <ToggleRight size={20} className="text-emerald-400" />
                                                ) : (
                                                    <ToggleLeft size={20} className="text-text-tertiary" />
                                                )}
                                            </button>
                                        </div>

                                        {/* Fast-model gate */}
                                        <div className="p-2.5 rounded-lg bg-bg-card border border-border-subtle">
                                            <div className="flex items-center justify-between mb-2">
                                                <span className="text-[11px] font-medium text-text-secondary flex items-center gap-1.5">
                                                    <Cpu size={12} /> Fast-model gate
                                                </span>
                                                <button onClick={() => updateTriggerConfig({ fastModelGate: { ...triggerConfig.fastModelGate, enabled: !triggerConfig.fastModelGate.enabled } })}>
                                                    {triggerConfig.fastModelGate.enabled ? (
                                                        <ToggleRight size={18} className="text-emerald-400" />
                                                    ) : (
                                                        <ToggleLeft size={18} className="text-text-tertiary" />
                                                    )}
                                                </button>
                                            </div>
                                            {triggerConfig.fastModelGate.enabled && (
                                                <div className="space-y-2">
                                                    <input
                                                        type="text"
                                                        value={triggerConfig.fastModelGate.model}
                                                        onChange={e => updateTriggerConfig({ fastModelGate: { ...triggerConfig.fastModelGate, model: e.target.value } })}
                                                        placeholder="provider/model (e.g. groq/llama-3.1-8b-instant)"
                                                        className="w-full bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[11px] text-text-secondary placeholder-text-tertiary focus:outline-none focus:border-accent-primary"
                                                    />
                                                    <textarea
                                                        value={triggerConfig.fastModelGate.gatePrompt}
                                                        onChange={e => updateTriggerConfig({ fastModelGate: { ...triggerConfig.fastModelGate, gatePrompt: e.target.value } })}
                                                        rows={2}
                                                        className="w-full bg-bg-input border border-border-muted rounded-md px-2.5 py-1.5 text-[11px] text-text-secondary placeholder-text-tertiary focus:outline-none focus:border-accent-primary resize-none leading-relaxed"
                                                    />
                                                    <div className="flex items-center gap-2">
                                                        <label className="text-[10px] text-text-tertiary">Transcript window:</label>
                                                        <input
                                                            type="range"
                                                            min={10}
                                                            max={300}
                                                            value={triggerConfig.fastModelGate.transcriptWindow}
                                                            onChange={e => updateTriggerConfig({ fastModelGate: { ...triggerConfig.fastModelGate, transcriptWindow: parseInt(e.target.value) } })}
                                                            className="flex-1"
                                                        />
                                                        <span className="text-[10px] text-text-secondary w-16 text-right">{triggerConfig.fastModelGate.transcriptWindow}s</span>
                                                    </div>
                                                </div>
                                            )}
                                        </div>

                                        {/* Big model settings */}
                                        <div className="flex items-center gap-4">
                                            <div className="flex items-center gap-2 flex-1">
                                                <label className="text-[10px] text-text-tertiary">Transcript:</label>
                                                <input
                                                    type="range"
                                                    min={30}
                                                    max={600}
                                                    value={triggerConfig.bigModel.transcriptWindow}
                                                    onChange={e => updateTriggerConfig({ bigModel: { ...triggerConfig.bigModel, transcriptWindow: parseInt(e.target.value) } })}
                                                    className="flex-1"
                                                />
                                                <span className="text-[10px] text-text-secondary w-16 text-right">{triggerConfig.bigModel.transcriptWindow}s</span>
                                            </div>
                                            <div className="flex items-center gap-2 flex-1">
                                                <label className="text-[10px] text-text-tertiary">Cooldown:</label>
                                                <input
                                                    type="range"
                                                    min={1000}
                                                    max={30000}
                                                    step={500}
                                                    value={triggerConfig.bigModel.cooldown}
                                                    onChange={e => updateTriggerConfig({ bigModel: { ...triggerConfig.bigModel, cooldown: parseInt(e.target.value) } })}
                                                    className="flex-1"
                                                />
                                                <span className="text-[10px] text-text-secondary w-16 text-right">{(triggerConfig.bigModel.cooldown / 1000).toFixed(1)}s</span>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Danger zone */}
                        {selectedMode.templateType !== 'general' || selectedMode.name !== 'General' ? (
                            <div className="pt-4 border-t border-border-subtle">
                                <button
                                    onClick={() => handleDeleteMode(selectedMode.id)}
                                    className="flex items-center gap-2 text-[12px] font-medium text-red-400/60 hover:text-red-400 transition-colors"
                                >
                                    <Trash2 size={13} />
                                    Delete this mode
                                </button>
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-center">
                        <LayoutGrid size={32} className="text-text-tertiary mx-auto mb-3 opacity-40" />
                        <p className="text-text-tertiary text-sm">Select a mode or create a new one</p>
                    </div>
                </div>
            )}
        </div>
    );
};

export default ModesSettings;
