import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
    X, Plus, Trash2, Upload, FileText, Check, Settings2,
    LayoutGrid, Briefcase, ShoppingCart, Users, Presentation,
    GraduationCap, Code2, Sparkles, ChevronRight, Loader2, FileUp,
    Zap, Clock, Type, Activity, HelpCircle, Cpu, ToggleLeft, ToggleRight,
    Castle, RotateCcw, Download
} from 'lucide-react';
import { useResolvedTheme } from '../../hooks/useResolvedTheme';

interface Mode {
    id: string;
    name: string;
    templateType: string;
    customContext: string;
    isActive: boolean;
    createdAt: string;
    referenceFileCount: number;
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

interface ReferenceFile {
    id: string;
    modeId: string;
    fileName: string;
    content: string;
    createdAt: string;
}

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
    const [editCustomContext, setEditCustomContext] = useState('');
    const [editSystemPrompt, setEditSystemPrompt] = useState('');
    const [settingsRevision, setSettingsRevision] = useState<number | undefined>(undefined);
    const [savingSystemPrompt, setSavingSystemPrompt] = useState(false);
    const [savingContext, setSavingContext] = useState(false);
    const [referenceFiles, setReferenceFiles] = useState<ReferenceFile[]>([]);
    const [noteSections, setNoteSections] = useState<NoteSection[]>([]);
    const [uploadingFile, setUploadingFile] = useState(false);
    const [newSectionTitle, setNewSectionTitle] = useState('');
    const [newSectionDesc, setNewSectionDesc] = useState('');
    const [showCreateForm, setShowCreateForm] = useState(false);
    const [newModeName, setNewModeName] = useState('');
    const [newModeTemplate, setNewModeTemplate] = useState('general');
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [triggerConfig, setTriggerConfig] = useState<TriggerConfig | null>(null);
    const triggerSaveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const selectOptionClass = resolvedTheme === 'light' ? 'bg-white text-slate-950' : 'bg-[#1a1a1a] text-white';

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

    const fetchModes = useCallback(async () => {
        try {
            const result = await window.electronAPI?.modesGetAll?.();
            const presetsResult = await window.electronAPI?.modesGetPresets?.().catch(() => null);
            if (presetsResult?.success && presetsResult.presets) {
                setModePresets(presetsResult.presets as ModePreset[]);
            }
            if (result) {
                setModes(result as Mode[]);
                if (!selectedModeId && result.length > 0) {
                    setSelectedModeId(result[0].id);
                }
            }
        } catch (e) {
            console.error('Failed to fetch modes:', e);
        } finally {
            setLoading(false);
        }
    }, [selectedModeId]);

    useEffect(() => {
        fetchModes();
    }, [fetchModes]);

    useEffect(() => {
        const unsubscribe = window.electronAPI?.onModeChanged?.(() => {
            fetchModes();
        });
        return unsubscribe;
    }, [fetchModes]);

    useEffect(() => {
        const unsubscribe = window.electronAPI?.onModeSettingsChanged?.((event) => {
            if (!event?.modeId || event.modeId === selectedModeId) {
                fetchModes();
            }
        });
        return unsubscribe;
    }, [fetchModes, selectedModeId]);

    const selectedMode = modes.find(m => m.id === selectedModeId);

    useEffect(() => {
        if (!selectedMode) return;
        setEditName(selectedMode.name);
        setEditTemplate(selectedMode.templateType);
        setEditCustomContext(selectedMode.customContext || '');
        setError(null);
        setTriggerConfig(null);

        window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id).then(files => {
            setReferenceFiles((files || []) as ReferenceFile[]);
        }).catch(() => {});

        window.electronAPI?.modesGetNoteSections?.(selectedMode.id).then(sections => {
            setNoteSections((sections || []) as NoteSection[]);
        }).catch(() => {});

        window.electronAPI?.triggerGetConfig?.(selectedMode.id).then(result => {
            if (result?.success && result.config) {
                setTriggerConfig(result.config as TriggerConfig);
            }
        }).catch(() => {});

        window.electronAPI?.modesGetSettings?.(selectedMode.id).then(result => {
            if (result?.success && result.settings) {
                setEditSystemPrompt(String(result.settings.systemPrompt ?? ''));
                setSettingsRevision(result.revision);
                if (typeof result.settings.customContext === 'string') {
                    setEditCustomContext(result.settings.customContext);
                }
            }
        }).catch(() => {});
    }, [selectedModeId, selectedMode]);

    const updateTriggerConfig = (updates: Partial<TriggerConfig>) => {
        if (!triggerConfig || !selectedMode) return;
        const newConfig = { ...triggerConfig, ...updates };
        setTriggerConfig(newConfig);
        if (triggerSaveRef.current) clearTimeout(triggerSaveRef.current);
        triggerSaveRef.current = setTimeout(() => {
            window.electronAPI?.triggerSetConfig?.(selectedMode.id, newConfig).catch(() => {});
        }, 600);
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

    const debouncedSaveSystemPrompt = useRef<ReturnType<typeof setTimeout> | null>(null);
    const handleSystemPromptChange = (value: string) => {
        setEditSystemPrompt(value);
        if (debouncedSaveSystemPrompt.current) clearTimeout(debouncedSaveSystemPrompt.current);
        setSavingSystemPrompt(true);
        debouncedSaveSystemPrompt.current = setTimeout(async () => {
            if (!selectedMode) return;
            try {
                const result = await window.electronAPI?.modesUpdateSettings?.(
                    selectedMode.id,
                    { systemPrompt: value, customContext: editCustomContext },
                    settingsRevision,
                );
                if (result?.success) setSettingsRevision(result.revision);
            } catch (e) {
                console.error('Failed to save system prompt:', e);
            } finally {
                setSavingSystemPrompt(false);
            }
        }, 800);
    };

    const handleResetMode = async () => {
        if (!selectedMode) return;
        try {
            const result = await window.electronAPI?.modesResetToPreset?.(selectedMode.id, selectedMode.modeKind || selectedMode.templateType);
            if (result?.success) {
                const settings = await window.electronAPI?.modesGetSettings?.(selectedMode.id);
                if (settings?.success && settings.settings) {
                    setEditSystemPrompt(String(settings.settings.systemPrompt ?? ''));
                    setEditCustomContext(String(settings.settings.customContext ?? ''));
                    setSettingsRevision(settings.revision);
                }
                await fetchModes();
            }
        } catch (e) {
            console.error('Failed to reset mode:', e);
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
            await window.electronAPI?.modesSetActive?.(id);
            await fetchModes();
        } catch (e) {
            console.error('Failed to set active mode:', e);
        }
    };

    const handleDeleteMode = async (id: string) => {
        try {
            await window.electronAPI?.modesDelete?.(id);
            await fetchModes();
            if (selectedModeId === id) {
                setSelectedModeId(null);
            }
        } catch (e) {
            console.error('Failed to delete mode:', e);
        }
    };

    const handleSaveName = async () => {
        if (!selectedMode || !editName.trim()) return;
        try {
            await window.electronAPI?.modesUpdate?.(selectedMode.id, { name: editName.trim() });
            await fetchModes();
        } catch (e) {
            console.error('Failed to update mode name:', e);
        }
    };

    const handleSaveTemplate = async (template: string) => {
        if (!selectedMode) return;
        setEditTemplate(template);
        try {
            await window.electronAPI?.modesUpdate?.(selectedMode.id, { templateType: template });
            await fetchModes();
        } catch (e) {
            console.error('Failed to update template:', e);
        }
    };

    const debouncedSaveContext = useRef<ReturnType<typeof setTimeout> | null>(null);
    const handleCustomContextChange = (value: string) => {
        setEditCustomContext(value);
        if (debouncedSaveContext.current) clearTimeout(debouncedSaveContext.current);
        setSavingContext(true);
        debouncedSaveContext.current = setTimeout(async () => {
            if (!selectedMode) return;
            try {
                await window.electronAPI?.modesUpdate?.(selectedMode.id, { customContext: value });
            } catch (e) {
                console.error('Failed to save custom context:', e);
            } finally {
                setSavingContext(false);
            }
        }, 800);
    };

    const handleUploadFile = async () => {
        if (!selectedMode) return;
        setUploadingFile(true);
        try {
            const result = await window.electronAPI?.modesUploadReferenceFile?.(selectedMode.id);
            if (result?.success) {
                const files = await window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id);
                setReferenceFiles((files || []) as ReferenceFile[]);
            }
        } catch (e) {
            console.error('Failed to upload file:', e);
        } finally {
            setUploadingFile(false);
        }
    };

    const handleDeleteFile = async (fileId: string) => {
        try {
            await window.electronAPI?.modesDeleteReferenceFile?.(fileId);
            if (selectedMode) {
                const files = await window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id);
                setReferenceFiles((files || []) as ReferenceFile[]);
            }
        } catch (e) {
            console.error('Failed to delete file:', e);
        }
    };

    const handleAddSection = async () => {
        if (!selectedMode || !newSectionTitle.trim()) return;
        try {
            await window.electronAPI?.modesAddNoteSection?.(selectedMode.id, newSectionTitle.trim(), newSectionDesc.trim());
            const sections = await window.electronAPI?.modesGetNoteSections?.(selectedMode.id);
            setNoteSections((sections || []) as NoteSection[]);
            setNewSectionTitle('');
            setNewSectionDesc('');
        } catch (e) {
            console.error('Failed to add note section:', e);
        }
    };

    const handleDeleteSection = async (sectionId: string) => {
        try {
            await window.electronAPI?.modesDeleteNoteSection?.(sectionId);
            if (selectedMode) {
                const sections = await window.electronAPI?.modesGetNoteSections?.(selectedMode.id);
                setNoteSections((sections || []) as NoteSection[]);
            }
        } catch (e) {
            console.error('Failed to delete note section:', e);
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
                                onClick={() => setSelectedModeId(mode.id)}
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
                                    value={editName}
                                    onChange={e => setEditName(e.target.value)}
                                    onBlur={handleSaveName}
                                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                    className="text-xl font-semibold bg-transparent border-none focus:outline-none focus:bg-bg-input rounded-md px-1 -mx-1 text-text-primary"
                                />
                            </div>
                            <div className="flex gap-2">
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
                                className="w-full bg-bg-input border border-border-muted rounded-lg px-3 py-2.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary focus:ring-1 focus:ring-accent-secondary resize-y leading-relaxed"
                            />
                        </div>

                        {/* Custom Context */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide">Real-time Prompt</label>
                                {savingContext && (
                                    <span className="text-[10px] text-text-tertiary flex items-center gap-1">
                                        <Loader2 size={10} className="animate-spin" /> saving…
                                    </span>
                                )}
                            </div>
                            <textarea
                                value={editCustomContext}
                                onChange={e => handleCustomContextChange(e.target.value)}
                                placeholder="Instructions pinned into every AI response. e.g. 'You are a Dungeon Master assistant. Suggest vivid descriptions, plot twists, and NPC dialogue based on the campaign setting.'"
                                rows={4}
                                maxLength={1200}
                                className="w-full bg-bg-input border border-border-muted rounded-lg px-3 py-2.5 text-[12px] text-text-primary placeholder-text-tertiary focus:outline-none focus:border-accent-primary focus:ring-1 focus:ring-accent-secondary resize-none leading-relaxed"
                            />
                            <p className="text-[10px] text-text-tertiary mt-1">{editCustomContext.length}/1200 chars · Auto-saved</p>
                        </div>

                        {/* Reference Files */}
                        <div>
                            <div className="flex items-center justify-between mb-2">
                                <label className="text-[11px] font-semibold text-text-secondary uppercase tracking-wide">Reference Documents</label>
                                <button
                                    onClick={handleUploadFile}
                                    disabled={uploadingFile}
                                    className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary px-2.5 py-1 rounded-md hover:bg-bg-item-surface transition-colors disabled:opacity-40"
                                >
                                    {uploadingFile ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                                    Upload
                                </button>
                            </div>
                            {referenceFiles.length === 0 ? (
                                <p className="text-[12px] text-text-tertiary px-3 py-4 bg-bg-card rounded-lg border border-dashed border-border-subtle text-center">
                                    No documents uploaded. PDF, DOCX, TXT, MD supported.
                                </p>
                            ) : (
                                <div className="space-y-1">
                                    {referenceFiles.map(file => (
                                        <div key={file.id} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-bg-card border border-border-subtle group">
                                            <FileText size={14} className="text-text-tertiary shrink-0" />
                                            <span className="flex-1 text-[12px] text-text-secondary truncate">{file.fileName}</span>
                                            <button
                                                onClick={() => handleDeleteFile(file.id)}
                                                className="opacity-0 group-hover:opacity-100 text-text-tertiary hover:text-red-400 transition-all"
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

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
