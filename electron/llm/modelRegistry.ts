/**
 * Single source of truth for every model ID Iago ships, shows, or defaults to.
 *
 * Pure data + pure functions. ZERO Node imports (no fs/path/electron/etc.) so
 * this module is safely importable from both the Electron main process
 * (CommonJS) and the Vite renderer (ESM) — following the rollingTranscriptState
 * shared-import precedent (electron/utils/rollingTranscriptState.ts, imported
 * from src/components/IagoInterface.tsx).
 *
 * This registry is a closed set: it answers "what do we ship / show / default
 * to?" The regex/pattern resolver in modelCapabilities.ts remains the answer
 * for the open world of arbitrary IDs (user-typed, Ollama-discovered, custom
 * cURL endpoints). Exact match here wins; the pattern resolver fills the rest.
 *
 * See docs/designs/model-registry.md for the full design rationale.
 */

// ── Identity types ──────────────────────────────────────────────────────────

export type ProviderId =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'groq'
  | 'deepseek';
  // Note: LiteLLM proxy / Ollama / custom-cURL are open-world (user-configured
  // baseURL or dynamic model lists) and are intentionally NOT enumerated here.

/** A selectable model as shown in the Settings dropdown. */
export interface ModelChoice {
  id: string;      // model selector ID. May be a '#'-composite carrying a reasoning
                   // effort (e.g. 'gpt-5.6-sol#low'); the WIRE id is the part before
                   // '#' — always route through splitEffortSelector() before any API call.
  name: string;    // human label for the UI, e.g. 'GPT 5.6 Sol (low)'
  desc?: string;   // optional short description shown alongside the name
}

/** A Codex CLI preset: a selectable model combo whose id may pin a reasoning effort. */
export interface CodexPreset extends ModelChoice {
  effort?: string; // mirrors the '#' suffix of `id` for direct access; guard-tested in sync
}

/** Sparse, optional capability overrides for exact known IDs. */
export interface CapabilityHint {
  vision?: boolean;
  reasoning?: boolean;
  // extend as needed; every field optional — hints are sparse by design
}

export interface ProviderModels {
  default: string;                        // must appear in `dropdown`
  dropdown: ModelChoice[];                // closed set shown in the UI
  fallback: string[];                     // ordered fallback IDs, non-empty, unique
  hints?: Record<string, CapabilityHint>; // keyed by exact model ID
}

// ── The registry ─────────────────────────────────────────────────────────────
// Hints are intentionally left unset for every provider. Task B1 adds a hint
// entry only if a shipped ID resolves incorrectly through the existing
// modelCapabilities.ts pattern resolver; it is fine for every provider's
// `hints` to remain empty/unset.
export const MODELS: Record<ProviderId, ProviderModels> = {
  openai: {
    default: 'gpt-5.6-sol#low',
    dropdown: [
      { id: 'gpt-5.6-sol#xhigh', name: 'GPT 5.6 Sol (xhigh)', desc: 'OpenAI' },
      { id: 'gpt-5.6-sol#low', name: 'GPT 5.6 Sol (low)', desc: 'OpenAI' },
      // xhigh, NOT max: Chat Completions 400-rejects 'max' on all 5.6 tiers
      // (spike-verified 2026-07-24). 'max' is Responses-API/Codex-CLI-only.
      { id: 'gpt-5.6-luna#xhigh', name: 'GPT 5.6 Luna (xhigh)', desc: 'OpenAI' },
    ],
    // No runtime consumer reads openai.fallback today (guard-test only) — keep it valid.
    fallback: ['gpt-5.6-sol#low', 'gpt-5.6-luna#none'],
  },
  claude: {
    default: 'claude-sonnet-4-6',
    dropdown: [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', desc: 'Anthropic' }],
    fallback: ['claude-sonnet-4-6'],
  },
  gemini: {
    default: 'gemini-3.5-flash',
    dropdown: [
      { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', desc: 'Fastest • Multimodal' },
      { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', desc: 'Reasoning • High Quality' },
    ],
    fallback: ['gemini-3.5-flash', 'gemini-3.1-flash-lite'],
  },
  groq: {
    default: 'llama-3.3-70b-versatile',
    dropdown: [{ id: 'llama-3.3-70b-versatile', name: 'Groq Llama 3.3', desc: 'Ultra Fast' }],
    fallback: ['llama-3.3-70b-versatile'],
  },
  deepseek: {
    default: 'deepseek-v4-flash',
    dropdown: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', desc: 'Fast • Text-only' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', desc: 'Reasoning • Text-only' },
    ],
    fallback: ['deepseek-v4-flash'],
  },
};

// ── Named Gemini roles (flash / flash-lite / pro) ───────────────────────────
// LLMHelper references specific Gemini tiers by role, not just the provider
// default. Centralize those role→ID bindings here.
export const GEMINI_ROLES = {
  flash: 'gemini-3.5-flash',
  flashLite: 'gemini-3.1-flash-lite',
  pro: 'gemini-3.1-pro-preview',
} as const;

// ── Groq vision model ────────────────────────────────────────────────────────
export const GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';

// ── Codex CLI presets ────────────────────────────────────────────────────────
// presets is CodexPreset[] so each combo carries its pinned reasoning effort.
// Codex CLI talks to the Responses API, where 'max' IS a valid effort
// (spike-verified 2026-07-24: codex 0.145.0 -c model=gpt-5.6-luna
// -c model_reasoning_effort=max works end-to-end).
// Requires codex CLI >=0.145.0 (validated 2026-07-24: effort 'max' needs
// >=0.144.1, correct gpt-5.6 metadata >=0.144.6; older CLIs fail with a
// visible codex error — no version probe in the app).
export const CODEX = {
  default: 'gpt-5.6-sol#low',
  fast: 'gpt-5.6-luna#max',
  // Named field (not presets[2].id) so consumers of the fastest Codex CLI
  // tier don't depend on preset array ordering staying stable. The old
  // spark tier (gpt-5.3-codex-spark) is retired; Luna@max is the fast tier.
  fastSpark: 'gpt-5.6-luna#max',
  presets: [
    { id: 'gpt-5.6-sol#xhigh', name: 'GPT 5.6 Sol (xhigh)', effort: 'xhigh' },
    { id: 'gpt-5.6-sol#low', name: 'GPT 5.6 Sol (low)', effort: 'low' },
    { id: 'gpt-5.6-luna#max', name: 'GPT 5.6 Luna (max)', effort: 'max' },
  ] as CodexPreset[],
};

// ── Embeddings ────────────────────────────────────────────────────────────────
// Values verified against electron/rag/providers/*EmbeddingProvider.ts.
export const EMBEDDINGS = {
  openai: 'text-embedding-3-small',   // 1536 dims (OpenAIEmbeddingProvider.ts)
  ollama: 'nomic-embed-text',         // 768 dims  (OllamaEmbeddingProvider.ts)
  local: 'Xenova/all-MiniLM-L6-v2',   // 384 dims  (LocalEmbeddingProvider.ts)
  gemini: 'gemini-embedding-2',       // 768 dims  (GeminiEmbeddingProvider.ts)
} as const;

// ── Lookup functions (pure) ──────────────────────────────────────────────────

/** Exact-match capability hint for a known ID, or undefined for open-world IDs. */
export function capabilityHint(modelId: string): CapabilityHint | undefined {
  for (const provider of Object.values(MODELS)) {
    const hit = provider.hints?.[modelId];
    if (hit) return hit;
  }
  return undefined;
}

/** Default model ID for a provider. */
export function defaultModel(provider: ProviderId): string {
  return MODELS[provider].default;
}

/**
 * Split a '#'-composite model selector into its wire model ID and reasoning
 * effort. Registry dropdown/preset ids may carry a reasoning effort after '#'
 * (e.g. 'gpt-5.6-sol#xhigh'); only the wire id (the part before '#') may ever
 * appear in an API request body. Ids without '#' pass through with effort
 * null. Pure function — keep this file free of Node imports (see header).
 */
export function splitEffortSelector(id: string): { wireId: string; effort: string | null } {
  const idx = (id || '').indexOf('#');
  if (idx === -1) return { wireId: id, effort: null };
  return { wireId: id.slice(0, idx), effort: id.slice(idx + 1) || null };
}
