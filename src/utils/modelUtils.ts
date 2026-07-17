import { MODELS, CODEX, type ProviderId } from '../../electron/llm/modelRegistry';

// Renderer-only: how to detect whether creds carry a key for each provider.
const KEY_CHECK: Record<ProviderId, (creds: any) => boolean> = {
    gemini: (creds) => !!creds?.hasGeminiKey,
    openai: (creds) => !!creds?.hasOpenaiKey,
    claude: (creds) => !!creds?.hasClaudeKey,
    groq: (creds) => !!creds?.hasGroqKey,
    deepseek: (creds) => !!creds?.hasDeepseekKey,
};

// Renderer-only: which settings key stores the preferred model for each provider.
const PM_KEY: Record<ProviderId, 'geminiPreferredModel' | 'openaiPreferredModel' | 'claudePreferredModel' | 'groqPreferredModel' | 'deepseekPreferredModel'> = {
    gemini: 'geminiPreferredModel',
    openai: 'openaiPreferredModel',
    claude: 'claudePreferredModel',
    groq: 'groqPreferredModel',
    deepseek: 'deepseekPreferredModel',
};

export const STANDARD_CLOUD_MODELS: Record<string, {
    hasKeyCheck: (creds: any) => boolean;
    ids: string[];
    names: string[];
    descs: string[];
    pmKey: 'geminiPreferredModel' | 'openaiPreferredModel' | 'claudePreferredModel' | 'groqPreferredModel' | 'deepseekPreferredModel';
}> = Object.fromEntries(
    Object.keys(MODELS).map((p) => {
        const provider = p as ProviderId;
        const dd = MODELS[provider].dropdown;
        return [
            provider,
            {
                hasKeyCheck: KEY_CHECK[provider],
                ids: dd.map((m) => m.id),
                names: dd.map((m) => m.name),
                descs: dd.map((m) => m.desc ?? ''),
                pmKey: PM_KEY[provider],
            },
        ];
    })
);

export const CODEX_CLI_MODEL = {
    id: 'codex-cli',
    name: 'Codex CLI',
    desc: 'Local CLI transport',
};

export const CODEX_CLI_MODEL_PRESETS = CODEX.presets.map((m) => ({ id: m.id, name: m.name }));

export const codexCliSelectorId = (modelId: string): string => `codex-cli:${modelId}`;

export const getCodexCliModelDisplayName = (id: string): string | null => {
    if (id === CODEX_CLI_MODEL.id) return CODEX_CLI_MODEL.name;
    if (!id.startsWith('codex-cli:')) return null;

    const modelId = id.slice('codex-cli:'.length);
    const preset = CODEX_CLI_MODEL_PRESETS.find(model => model.id === modelId);
    return preset?.name || prettifyModelId(modelId);
};

export const prettifyModelId = (id: string): string => {
    if (!id) return '';
    return id.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
};

// Looks up a standard cloud model's display name by wire ID across every
// provider's dropdown (derived from MODELS[provider].dropdown above).
// Returns null for IDs outside the closed set (codex CLI, ollama, custom, etc.)
// so callers can fall back to their own naming (e.g. prettifyModelId).
export const getStandardCloudModelDisplayName = (id: string): string | null => {
    for (const entry of Object.values(STANDARD_CLOUD_MODELS)) {
        const idx = entry.ids.indexOf(id);
        if (idx !== -1) return entry.names[idx];
    }
    return null;
};
