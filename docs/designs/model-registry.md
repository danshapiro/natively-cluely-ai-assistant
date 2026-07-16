# In-House Model Registry Design

## Goal

Centralize AI model configuration in Iago into a single source of truth so that adding, updating, or switching a model is a one-line edit in one file — not a hunt-and-sync chore across a dozen locations. The registry is pure in-house data; no third-party provider-abstraction library is introduced.

## Background

Iago's model IDs are currently scattered across ~12 non-test files. Changing a default model, adding a dropdown option, or bumping a fallback requires editing several files that must be kept in sync manually. Two mechanisms compound the sprawl:

- **`ModelVersionManager.ts` (~1,209 lines)** auto-discovers newer models on a ~14-day cadence and promotes them through capability tiers with rollback and persisted state. This machinery exists precisely *because* updating models used to be a multi-file chore — but it can silently change which model is running, which is the opposite of the deliberate "switch models" behavior we want.
- **`ProviderRouter.ts`** carries a routing-decision half (`selectProvider`, `getDefaultModel`, and four provider-list constants) that is dead — only referenced from tests. Per the dead-code-is-context-poison principle, it should be removed.

The `src/config/stt.constants.ts` module is the exemplar we are following: STT configuration is already centralized there. This design brings LLM/embedding model configuration up to the same standard.

A key enabling fact verified in the tree: the renderer already imports pure modules from `electron/` (e.g. `src/components/IagoInterface.tsx:25` imports `electron/utils/rollingTranscriptState`). A pure-data registry under `electron/llm/` can therefore be shared by both the Electron main process and the Vite renderer with **zero** vite/tsconfig/build changes.

## Rejected Alternative: Third-Party Provider Library

Adopting an in-process provider-abstraction library (Vercel AI SDK, multi-llm-ts, or similar) was explicitly evaluated and rejected. Summary of the rationale:

- **The offload targets the stable 20%, not the costly 80%.** A library would delete ~1,000–1,300 commodity lines (client setup, message shaping, stream-chunk parsing) — boilerplate that rarely breaks. The ~4,300 lines that actually carry maintenance cost — hedged TTFT stream racing, error classification, cache placement, thinking budgets, data-scope policy, Codex CLI subprocess, cURL provider — stay 100% ours under every option.
- **It leaks exactly where Iago is differentiated.** Anthropic `cache_control` placement, Gemini explicit caches, reasoning params, and thinking budgets all route through per-provider `providerOptions` passthroughs — provider-specific code we'd still write and maintain, now nested inside someone else's types that change at each major.
- **Churn inverts the argument.** Native provider SDKs version conservatively and are bumped one at a time. The AI SDK went through majors 3→4→5→7 in ~2 years, each rewriting message/stream shapes across the whole provider layer at once. LiteLLM has no JS/TS library edition (Python-only; the only Node path is its proxy server — wrong shape for a desktop app). TokenJS is dead; multi-llm-ts is effectively one maintainer.
- **STT is uncovered.** Iago's transcription is almost entirely streaming WebSocket, which the AI SDK does not model. All nine STT providers stay hand-maintained regardless.

The decision is to **centralize in-house**, not to adopt an external abstraction.

## Approach

Introduce one new pure-data module, `electron/llm/modelRegistry.ts`, as the single source of truth for every model ID Iago *ships, shows, or defaults to* (a closed set). Keep `modelCapabilities.ts`'s regex/pattern resolver for the open world of arbitrary IDs (user-typed, Ollama-discovered, custom). Repoint every consumer at the registry in one commit. Delete `ModelVersionManager` and the dead `ProviderRouter` routing half. Convert literal-ID test assertions to registry imports.

The registry (closed set) and the pattern resolver (open set) **coexist rather than merge**:

- The registry answers *"what do we ship / show / default to?"*
- The regex capabilities answer *"what can this arbitrary ID do?"*
- Exact match wins; the pattern resolver fills the rest.

This is a **one-shot change**, not a phased rollout. Build validation on Windows is expensive, so the work is done once and validated once at the end (see Verification Plan). WSL typechecking is used continuously during implementation to keep the final Windows pass clean.

## Architecture

### New module: `electron/llm/modelRegistry.ts`

Pure data plus pure lookup functions. **Zero Node imports** (no `fs`, `path`, `electron`, etc.) so it is safely importable from both the Electron main process and the Vite renderer.

```typescript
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
  id: string;      // wire model ID, e.g. 'gpt-5.4'
  name: string;    // human label for the UI, e.g. 'GPT-5.4'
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

// ── The registry ────────────────────────────────────────────────────────────
export const MODELS: Record<ProviderId, ProviderModels> = {
  openai: {
    default: 'gpt-5.4',
    dropdown: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
    fallback: ['gpt-5.4'],
  },
  claude: {
    default: 'claude-sonnet-4-6',
    dropdown: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    fallback: ['claude-sonnet-4-6'],
  },
  gemini: {
    default: 'gemini-3.5-flash',
    dropdown: [
      { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
      { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro (Preview)' },
    ],
    fallback: ['gemini-3.5-flash', 'gemini-3.1-flash-lite'],
  },
  groq: {
    default: 'llama-3.3-70b-versatile',
    dropdown: [{ id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B Versatile' }],
    fallback: ['llama-3.3-70b-versatile'],
  },
  deepseek: {
    default: 'deepseek-v4-flash',
    dropdown: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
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

// ── Groq vision model ───────────────────────────────────────────────────────
export const GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';

// ── Codex CLI presets ───────────────────────────────────────────────────────
export const CODEX = {
  default: 'gpt-5.4',
  fast: 'gpt-5.3-codex',
  presets: [
    'gpt-5.5',
    'gpt-5.3-codex',
    'gpt-5.3-codex-spark',
    'gpt-5.4',
  ],
} as const;

// ── Embeddings ──────────────────────────────────────────────────────────────
// Values verified against electron/rag/providers/*EmbeddingProvider.ts.
export const EMBEDDINGS = {
  openai: 'text-embedding-3-small',   // 1536 dims (OpenAIEmbeddingProvider.ts:10)
  ollama: 'nomic-embed-text',         // 768 dims  (OllamaEmbeddingProvider.ts:12)
  local: 'Xenova/all-MiniLM-L6-v2',   // 384 dims  (LocalEmbeddingProvider.ts:10)
  gemini: 'gemini-embedding-2',       // 768 dims  (GeminiEmbeddingProvider.ts:13)
} as const;

// ── Lookup functions (pure) ─────────────────────────────────────────────────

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
```

> Note: the values above reflect current defaults at design time. The dropdown/hint sets shown are the minimum needed to preserve existing behavior; implementation should populate them from the actual literals discovered at each repoint site so no UI option or hint is lost. Exact final shape (e.g. whether `hints` is needed at all) is settled during implementation against the real capability logic in `modelCapabilities.ts`.

### Modified module: `electron/llm/modelCapabilities.ts`

Keeps all existing regex/pattern logic for open-world model IDs. Gains an exact-match short-circuit that consults the registry **before** running patterns:

```
resolveCapabilities(modelId):
  1. hint = capabilityHint(modelId)     // registry exact match, sparse
  2. if hint fully answers the question → return it
  3. else → fall through to existing regex/pattern resolution
```

Registry hints are sparse and optional: they exist only to pin exact known IDs where the pattern heuristics would be wrong or ambiguous. The open-world path (user-typed IDs, dynamic Ollama models, custom endpoints) is unchanged.

## Components

### Consumer repointing

Every literal-ID consumer is repointed at the registry in the same commit. `src/utils/modelUtils.ts` becomes a thin renderer-side adapter: it keeps renderer-only concerns (API-key presence checks, provider-key mapping) but sources model IDs and display names from the registry, so adding a model entry makes it appear in the Settings dropdown automatically.

| Consumer (file:line) | Today | After |
|---|---|---|
| `electron/LLMHelper.ts:100-112` | Hardcoded per-provider default constants | Read `MODELS[provider].default`, `GEMINI_ROLES`, `GROQ_VISION_MODEL` |
| `electron/services/CodexCliService.ts:41-42` | Hardcoded `gpt-5.4` / `gpt-5.3-codex` | Read `CODEX.default` / `CODEX.fast` / `CODEX.presets` |
| `electron/utils/modelFetcher.ts:133-136` | Hardcoded model literals | Read from registry |
| `electron/services/screen/VisionProviderRegistry.ts:142` | Hardcoded vision model | Read `GROQ_VISION_MODEL` (and registry defaults) |
| `electron/rag/providers/OpenAIEmbeddingProvider.ts` | Default arg `text-embedding-3-small` | Read `EMBEDDINGS.openai` |
| `electron/rag/providers/OllamaEmbeddingProvider.ts` | Default arg `nomic-embed-text` | Read `EMBEDDINGS.ollama` |
| `electron/rag/providers/LocalEmbeddingProvider.ts` | Hardcoded `Xenova/all-MiniLM-L6-v2` | Read `EMBEDDINGS.local` |
| `electron/rag/providers/GeminiEmbeddingProvider.ts` | `DEFAULT_MODEL = 'gemini-embedding-2'` | Read `EMBEDDINGS.gemini` |
| `src/utils/modelUtils.ts:8-43` | Hardcoded id/name lists | Thin adapter: ids/names from registry, keeps key-check/pmKey renderer logic |

> The embedding providers each also encode a `dimensions` value tightly coupled to the model (e.g. 384 for all-MiniLM, 768 for nomic/gemini, 1536 for text-embedding-3-small). Only the **model ID** moves to the registry; dimension coupling stays with each provider unless a later pass proves it belongs in the registry too. This keeps the change scoped to ID centralization.

### Deletion inventory

| Target | Location | Lines | Why | Verification |
|---|---|---|---|---|
| `ModelVersionManager` (entire file) | `electron/services/ModelVersionManager.ts` | ~1,209 | Auto-discovery / tier-promotion is obsolete once updates are one-line registry edits; it can silently change the running model, contradicting deliberate switching | Enumerate ALL runtime consumers via LSP `findReferences` before deleting (exploration found only the vision/text fallback chains) |
| MVM tests | MVM test files | — | Test the deleted machinery | Deleted with the module |
| `ProviderRouter.selectProvider` + routing helpers | `electron/llm/ProviderRouter.ts:303-417` area (`selectProvider`, `filterHealthyProviders`, `selectFromCapabilities`, `getModeProvider`, `getDefaultModel`) | — | Dead — referenced only from tests | `findReferences` on each symbol; confirm test-only before deleting |
| Provider-list consts | `ProviderRouter.ts:215-221` (`VISION_PROVIDERS`, `LOW_LATENCY_PROVIDERS`, `QUALITY_PROVIDERS`, `LOCAL_PROVIDERS`) | — | Used only by the dead routing half | `findReferences`; delete types used only by these |
| ProviderRouter tests (routing half) | ProviderRouter test file | — | Cover deleted routing surface | Trim to the live surface only |

**Explicitly KEPT in `ProviderRouter.ts` (all live):** `CircuitBreaker` class, `routeLLMProviders`, `routeWithScopeFallback`, `assertProviderDataScopes`, `ProviderDataScope`.

MVM's persisted state files become orphaned after deletion. This is harmless (they simply stop being read). On-disk cleanup is optional and out of scope for this change.

MVM's runtime consumers (the vision/text fallback chains) switch to reading the registry directly for their fallback lists (`MODELS[provider].fallback`).

## Data Flow

```
Add / update / switch a model
        │
        ▼
Edit ONE entry in electron/llm/modelRegistry.ts
        │
        ├──► LLMHelper reads MODELS[provider].default / GEMINI_ROLES / GROQ_VISION_MODEL
        ├──► CodexCliService reads CODEX.*
        ├──► modelFetcher reads registry
        ├──► VisionProviderRegistry reads GROQ_VISION_MODEL
        ├──► rag/providers/* read EMBEDDINGS.*
        ├──► Settings dropdown (via src/utils/modelUtils.ts adapter) renders MODELS[*].dropdown
        └──► fallback chains read MODELS[provider].fallback
        │
        ▼
capabilityHint() consulted first; regex/pattern resolver handles open-world IDs
```

Adding a model = one registry entry → it appears in the UI, becomes selectable, and participates in fallback automatically. User-typed / Ollama / custom IDs continue to resolve capabilities through the unchanged pattern path.

## Error Handling

- **Open-world IDs still resolve.** Any ID not in the registry (user-typed, Ollama-discovered, custom endpoint) falls through to the existing `modelCapabilities.ts` regex resolver — no behavior change, no new failure mode.
- **Registry invariants are guarded by a test** (see Test Strategy) so a malformed edit (default not in dropdown, empty/duplicate fallback, hint keyed to an unknown ID) fails CI rather than shipping.
- **Deletion safety.** No symbol is deleted until `findReferences` confirms it is test-only (ProviderRouter routing half) or its runtime consumers have been repointed (MVM fallback chains). This prevents removing a live code path.

## Testing Strategy

1. **Convert literal assertions to registry imports.** Tests that assert a specific default ID as a *configuration* fact (e.g. `expect(default).toBe('gpt-5.4')`) become `expect(default).toBe(MODELS.openai.default)`, so a future default bump is a one-line registry change with no test churn.
2. **Keep intentional behavioral literals.** Tests that pin a specific ID to exercise *behavior* (e.g. a regex-capability test asserting how a particular ID string resolves) keep their literals — these are the documented exemptions in the verification grep.
3. **Add a `modelRegistry` guard test** asserting the registry's internal invariants:
   - every provider's `default` appears in its `dropdown`;
   - every `fallback` list is non-empty and has no duplicates;
   - every `hints` key is a syntactically valid model ID;
   - `CODEX.default` and `CODEX.fast` both appear in `CODEX.presets`.
4. **Delete MVM tests** along with the module.
5. **Trim ProviderRouter tests** to the live surface (`CircuitBreaker`, `routeLLMProviders`, `routeWithScopeFallback`, `assertProviderDataScopes`); remove assertions covering the deleted routing half.

## Verification Plan

Single validation cycle (build validation on Windows is expensive; done once, at the end).

**During implementation (WSL, continuous):**
- `tsc` typecheck across all three compilation contexts (renderer ESM, main CommonJS, vite node) to catch import/shape errors early.
- LSP `findReferences` on every deletion target before removing it.
- Grep audit: model-ID literals outside `modelRegistry.ts` and the documented behavioral test exemptions should return nothing.

**Final pass (Windows, per AGENTS.md):**
1. `npm install`
2. `npm test`
3. `npm run dist`
4. Install the built `Iago-Setup-<ver>.exe /S`
5. `npm run test:fixture-smoke` (audio→STT→mode pipeline end-to-end)

**Success criteria:**
- Grep for model-ID literals outside the registry/tests returns only documented behavioral exemptions.
- Changing a default model = one registry line.
- User-typed / Ollama IDs still resolve capabilities correctly.
- `npm test` and `test:fixture-smoke` are green.

## Non-Goals

- **No plugin system / `register()` API.** The registry is static data, not an extensibility framework.
- **No policy centralization.** Cascade order, hedged racing, thinking budgets, seeds, and prompt tiering stay in `LLMHelper` / `modelCapabilities.ts`. Only model *identity* is centralized.
- **No STT changes.** `src/config/stt.constants.ts` is already centralized. Stray IDs in `electron/audio/*STT.ts` are a separate future pass.
- **No `shared/` root and no build-config changes.** The registry lives under `electron/llm/` and relies on the existing renderer-imports-pure-electron-module precedent.
- **No open-world model enumeration.** The registry lists only what Iago ships/shows/defaults to; arbitrary IDs remain the pattern resolver's job.
- **No third-party provider-abstraction library** (rationale above).
- **No embedding-dimension migration.** Only model IDs move; dimension coupling stays with each provider.

## Risks

| Risk | Mitigation |
|---|---|
| **MVM runtime consumers under-enumerated.** Deleting `ModelVersionManager` while a live path still calls it would break runtime model selection. | Enumerate ALL consumers via LSP `findReferences` (not grep) before deletion. Exploration found only the vision/text fallback chains; confirm exhaustively and repoint each to `MODELS[provider].fallback` before removing the module. |
| **Renderer import of `electron/llm/modelRegistry.ts` fails under vite.** The shared-module premise rests on the `rollingTranscriptState` precedent; a stray Node import in the registry would break the renderer bundle. | Keep the registry strictly Node-import-free (pure data + pure functions). Validate the renderer bundle in the final Windows `npm run dist` pass; typecheck the renderer ESM context in WSL during implementation. |
| **A dropdown option or capability hint is silently dropped during repointing.** Consolidating scattered literals risks losing a UI choice or a capability override. | Populate `dropdown`/`hints` from the actual literals found at each repoint site; the guard test asserts `default ∈ dropdown` and valid hint keys; grep audit confirms no orphaned literals remain. |
| **A "dead" ProviderRouter symbol is actually live.** Removing a still-referenced routing helper would break provider selection. | `findReferences` each target and confirm test-only before deletion; keep the verified-live surface (`CircuitBreaker`, `routeLLMProviders`, `routeWithScopeFallback`, `assertProviderDataScopes`) untouched. |
| **Single-shot change surfaces an integration break only at the end.** No phased rollout means the first full validation is the Windows pass. | Continuous WSL typechecking during implementation; the final Windows pass runs the full build + install + fixture-smoke so any break is caught before the change is considered done. |

## Open Questions

- Whether `hints` is needed at all, or whether the existing `modelCapabilities.ts` regex path already covers every shipped ID correctly. Resolved during implementation by checking each shipped default against the pattern resolver; `hints` is added only where the pattern would be wrong.
- Whether embedding `dimensions` should eventually join the registry alongside model IDs. Deferred — out of scope for this ID-centralization pass.
