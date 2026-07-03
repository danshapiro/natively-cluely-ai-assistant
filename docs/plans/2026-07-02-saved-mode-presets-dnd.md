# Saved Mode Presets and DM Helper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use trycycle-executing to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convert hard-coded mode/template/trigger behavior into editable saved mode settings and ship a first-class D&D Dungeon Master Helper mode that uses the user's prompt, campaign documents, recent transcript window, and jump-in rules.

**Architecture:** Add a persisted `ModeSettings` model as the canonical saved configuration, plus a small tested runtime adapter that composes saved settings with compatibility mirrors for legacy mode identity, note-section rows, trigger configs, and router contracts until each hot path is proven migrated. Keep a code-level `FACTORY_MODE_PRESETS` catalog only for first-run seeding, reset-to-recommended, and corrupt/missing-settings fallback; runtime consumers must go through `ModeRuntimeAdapter`/`ModesManager` accessors rather than importing factory tables directly. Keep `DatabaseManager` migrations schema-only, then run an idempotent, fixture-tested `ModePresetService` backfill through an explicit startup gate before `IntelligenceManager`/`IntelligenceEngine` can read active mode state.

**Tech Stack:** Electron main process, React/TypeScript renderer, SQLite via `better-sqlite3`, `electron-store` settings migration, existing LLM prompt/retrieval services, Node test runner.

---

## Strategy Gate

The user's real request is not only "add a D&D mode"; it is to make mode behavior editable and saved so future specialized helpers do not require code changes. The target steady state is therefore: a mode is a saved settings bundle; presets are factory/user snapshots used to create or reset modes; mode runtime code consumes saved settings through a narrow adapter rather than switching on hard-coded template tables.

Do not replace every literal in the codebase with database rows. Keep a minimal factory catalog in source because a first run, corrupted database, or deleted preset library still needs safe defaults. That catalog must not be used directly by prompt/runtime paths except through a normalizer fallback when a persisted mode is absent or invalid.

The load-bearing evaluation falsified the earlier assumption that one persisted object could immediately become the single runtime source of truth, and it also falsified the assumption that the current startup order is safe. This plan now takes a compatibility-adapter cutover with an explicit startup gate:

- `ModeSettings` is the canonical saved model, not the only runtime object.
- `ModeRuntimeAdapter` builds a fully normalized runtime snapshot from saved settings plus legacy-safe mirrors: `template_type`, existing `mode_note_sections`, legacy `SettingsManager.triggerConfigs` during backfill, and pure router/dynamic-action compatibility registries.
- Startup must initialize schema, seed presets, and backfill missing settings before constructing or initializing `IntelligenceManager`. If startup seeding fails on a recoverable row, runtime must still obtain a normalized fallback snapshot from `ModeRuntimeAdapter`; it must never read half-migrated saved state directly.
- Legacy mode identity cannot be inferred as "built-in" from mutable `name`, `template_type`, or `custom_context`. Existing pre-v19 rows without stable preset metadata are migrated as user-owned saved modes. Factory built-in mode rows are seeded with stable ids/metadata only when that specific built-in row is missing, so a renamed or duplicated legacy Sales row remains the user's row and does not get overwritten or silently claimed as the canonical Sales mode.
- Legacy mirrors (`template_type`, `custom_context`, compatibility trigger configs) are write-through mirrors, not peer sources of truth. After v19, every save/reset/import/old IPC write that touches these fields must go through one transactional service method that updates `settings_json` and mirrors together, returns a mutation result, and triggers the refresh coordinator.
- Each runtime hot path gets a failing test before it stops reading hard-coded tables. If a hot path has no safe test seam, add the seam first instead of guessing.
- The old constants stay available only to the factory catalog, compatibility exports, and migration tests until the final search proves no prompt, routing, trigger, dynamic-action, summary, or renderer UI path reads them directly.

Keep source-of-truth boundaries strict:

- `ModeSettings.ts` is pure types/validation/normalization and must not import `SettingsManager`, `DatabaseManager`, or `factoryModePresets.ts`. Callers pass fallback settings/presets into the normalizer. This avoids circular imports and keeps tests runnable outside Electron app startup.
- `ModeKind.ts` is the only place that normalizes legacy identifiers such as `team_meeting`, `team-meet`, `technical_interview`, `technical-interview`, and dynamic-action-only pack ids such as `interview`. Do not spread string cleanup across call sites.
- `ModeRuntimeAdapter.ts` is pure composition: it accepts a mode row, optional saved settings, note-section rows, preset fallback, and legacy trigger config; it returns `ModeRuntimeSnapshot` with `modeKind`, compatibility `templateType`, prompt settings, trigger policy, dynamic-action triggers, routing profile, premium policy, and summary sections. It must not import Electron app singletons.
- `DatabaseManager.runMigrations()` may add columns/tables and expose CRUD, but it must not import `SettingsManager` or mode factory data. The one-time saved-settings backfill runs in `ModePresetService.ensureSeeded()` after app startup, where legacy electron-store settings can be read safely.
- `FACTORY_MODE_PRESETS` may import prompt constants and default trigger constants, but no runtime answer, trigger, summary, or renderer path may read factory presets directly.

The risky boundaries are:

- Existing user data: `meetings`, `transcripts`, `ai_interactions`, `mode_reference_files`, `mode_note_sections`, and existing `modes` rows must survive unchanged.
- Existing behavior: built-in modes must continue to route, prompt, retrieve reference files, generate summaries, and gate premium intercepts the same way after migration unless a user edits them.
- Transcript window semantics: do not rely on one existing `bigModel.transcriptWindow` field until tests prove which paths consume it. Add an explicit `transcriptPolicy` with separate `fastGateWindowSeconds`, `answerContextWindowSeconds`, and `retrievalQueryWindowSeconds`. The user-facing "Advice considers last N minutes" control writes `answerContextWindowSeconds`; retrieval can default to the same value but remains separately clamped and tested.
- Export/import privacy: mode export is metadata/settings-only by default and must not embed uploaded campaign document contents. Export may include document names, counts, byte sizes, and `referenceFilesIncluded: false`; importing such a mode recreates the mode settings only and leaves documents for the user to upload again. Do not add a document-content export option in this pass unless the product manager explicitly asks for it later.
- Dynamic actions: today they are hard-coded in `DynamicActionDetector.ts`; after this work they must come from active mode settings so custom modes and DM Helper can define jump-in cards. Add a saved-pattern compiler with parity tests before removing runtime use of existing trigger packs. Every legacy `MODE_TRIGGERS` pack must be accounted for by a conversion audit: mapped into exactly one factory mode preset, retained only as an explicit legacy-import fallback, or removed with proof that it is unreachable and not part of user-visible behavior.
- Template identifiers: existing code and stored rows use strings such as `technical-interview`, while dynamic action trigger packs use mismatched strings such as `technical_interview`, `team_meeting`, and `interview`. Normalize these through `ModeKind.ts` and keep `templateType` as a compatibility mirror until final verification proves no legacy caller is broken. The current `negotiation` dynamic-action pack is not a built-in mode template; do not silently drop it. Either attach it to an existing legacy `template_type = 'negotiation'` row during backfill as a custom saved mode, or document it in the conversion audit as unreachable runtime code before deleting the runtime dependency.
- Secondary routing/assembly surfaces: `ContextRouter`, `ProfileIntelligenceRouter`, `LiveMomentRouter`, and `PromptAssemblerV2` all have their own hard-coded mode or answer-contract maps today. Add DM Helper and neutral custom contracts behind pure-router tests before wiring the preset/UI, so a missing DM route cannot silently fall into interview/candidate behavior.

## Load-Bearing Corrections

- LB1: Treat data migration as a two-phase operation: schema-only migration, then idempotent backfill with before/after fixture snapshots for old DB shapes, duplicate built-in/template rows, renamed built-ins, custom modes, legacy trigger configs, and newly introduced built-ins such as D&D DM Helper. Legacy `triggerConfigs` remain in electron-store and are not deleted. Backfill must not overwrite valid `settings_json`, custom note sections, reference files, recordings, transcripts, or interaction rows.
- LB2: Legacy identity classification must be conservative because existing persisted identity uses mutable `id`, `name`, `template_type`, and `custom_context`. Add `classifyLegacyModeRow()` and fixture tests before seeding built-in mode rows. Pre-v19 rows without stable preset metadata become user-owned saved modes; only known stable ids or v19 metadata can mark a row as a seeded built-in. Seed missing factory built-ins alongside user rows instead of overwriting renamed or duplicate legacy rows.
- LB3: Do not make `ModesManager` a magical single source of truth. Add `ModeKind.ts`, `ModeRuntimeAdapter`, and `ModeRuntimeRefreshCoordinator` so persistence, runtime snapshots, identifier compatibility, and refresh side effects are explicit and testable. Runtime consumers may only switch after a failing test proves their old table read.
- LB4: Add a dedicated DM routing/prompt-contract task before UI work. `dm_advice_answer` must prove saved prompt + reference documents + live transcript reach the answer exactly once, and candidate/resume/JD/negotiation context is forbidden.
- LB5: Saved prompt/settings and legacy `custom_context`/`template_type` mirrors must be updated transactionally. Add one `applyModeSettingsMutation()` path for saves, resets, imports, template changes, legacy `modes:update`, and old trigger writes. Tests must prove last-write behavior is explicit, mirrors stay synchronized, valid user settings are not overwritten by backfill, and old IPC writes update `settings_json` rather than only `modes.custom_context`.
- LB6: Add a refresh coordinator and call it from mode switch, save, reset, import, compatibility trigger updates, active-mode metadata writes, and active-mode deletion. Tests must prove live trigger config, transcript policy, dynamic actions, prompt/routing snapshots, and renderer notifications refresh without app restart or manual mode reactivation.
- LB7-LB8: Replace the single-window assumption with `transcriptPolicy`, path inventory, and tests for WTA planning, manual WTA, fallback answer context, retrieval query context, SessionTracker retention limits, and intentionally retained hard-coded windows. Generated advice must use durable context for long answer windows and a separately built retrieval-query transcript for document search; `ModeContextRetriever` must not be passed the same cleaned transcript blindly when the two configured windows differ.
- LB15: Export/import stays privacy-preserving by default. The plan explicitly excludes uploaded document contents from exported mode JSON, includes only document metadata, and adds IPC/service tests that prove the export payload has no `content` fields. This keeps the user's campaign documents safe while still satisfying saved settings/preset portability.
- LB16: Add saved dynamic-action pattern validation/compilation and parity tests against current trigger packs before deleting static runtime trigger use. Invalid regex or oversized pattern input must be skipped with structured warnings, never executed directly.
- LB17: Add an IPC handler test seam that invokes registered production handlers with faked managers. New preset/settings IPC cannot be considered covered by source string checks alone.
- LB9: Decompose `ModesSettings.tsx` behind the current UI behavior before adding preset, transcript-policy, dynamic-action, reset, import, and export controls. Keep the first UI task behavior-preserving, then add saved-settings controls through focused subcomponents.
- Verified LB10: Keep WSL source/type/unit checks and leave packaged Electron validation to the Windows checkout as the final manual gate.

## Current-State Evidence From Revalidation

This section records the facts the implementation must treat as proven, so later tasks do not depend on stale assumptions.

- Startup order is currently unsafe for saved-mode runtime reads. `electron/main.ts` calls `AppState.getInstance()` after credentials initialization, and `AppState` constructs `this.intelligenceManager = new IntelligenceManager(...)` inside its constructor. The current `ModesManager.getInstance().ensureSeeded()` call happens later and is wrapped as non-fatal. Therefore the startup initializer must run before `AppState.getInstance()` or at the very top of the `AppState` constructor before the `new IntelligenceManager` line. A late no-op/assertion is allowed; a late first seed/backfill is not.
- Trigger config is currently not a live saved-mode contract. `IntelligenceEngine.loadTriggerConfig()` reads `SettingsManager.get('triggerConfigs')`, looks up the active mode id, and falls back to `DEFAULT_TRIGGER_CONFIG`. Compatibility trigger configs can remain as backfill input, but the engine must read `ModesManager.getActiveRuntimeSnapshot()` after Task 2A.
- Mode identity is currently mutable and ambiguous. The `modes` table has only `id`, `name`, `template_type`, `custom_context`, `is_active`, and timestamps; `ModesManager.rowToMode()` maps `template_type` directly; `createMode()` creates arbitrary `mode_${uuid}` rows from templates; and `updateMode()` lets callers change `name`, `template_type`, and `custom_context` independently. Therefore backfill cannot reliably decide that a renamed or duplicate legacy Sales row is the built-in Sales row. The safe classification is: preserve all existing rows as user-owned saved modes unless a stable seeded id/metadata proves otherwise, then seed any missing factory built-in rows separately.
- Legacy prompt/settings writes currently split state. `modes:update` calls `ModesManager.updateMode()`, which writes only individual `modes` columns; future `settings_json` writes would otherwise diverge from `custom_context` and `template_type`. The implementation must introduce one transactional mode-settings mutation path before exposing new IPC/UI saves.
- `trigger:set-config` currently persists only to `SettingsManager.triggerConfigs` and does not reload the live engine. `modes:set-active` manually clears session context, broadcasts `mode-changed`, rebinds dynamic actions, reloads trigger config, starts prewarm, and emits telemetry. `modes:update`, `modes:delete`, and compatibility trigger writes do not perform equivalent refresh. The refresh coordinator must cover all active-mode mutations, not only mode switching.
- The generated-advice transcript window is currently hard-coded in several places: `planSuggestionTrigger()` uses `session.getContext(180)`; WTA generation uses `session.getContext(180)`, `buildTemporalContext(..., 180)`, and `LiveTranscriptBrain.getCurrentQuestion(180)`; follow-up refinement uses 120 seconds; assist mode uses 60 seconds. Only WTA/manual advice/auto-advice/retrieval-query paths are controlled by the user's "Advice considers last N minutes" setting. Other windows must stay named and tested as separate behavior.
- `SessionTracker.getContext(lastSeconds)` cannot currently honor windows above roughly 120 seconds because `evictOldEntries()` prunes `contextItems` to `contextWindowDuration = 120`. `SessionTracker.getDurableContext(lastSeconds)` reads `fullTranscript` and already exists for longer windows. The saved advice-window work must route prepared advice context through a durable-window path before exposing values above 120 seconds in the UI.
- Retrieval currently reuses the same string for query and transcript: `IntelligenceEngine.runWhatShouldISay()` passes `preparedTranscript` as both arguments to `buildRetrievedActiveModeContextBlockHybrid()`, and `WhatToAnswerLLM.generateStream()` passes `cleanedTranscript` as both arguments to lexical/hybrid retrieval. `ModeContextRetriever` then concatenates `options.query` and `options.transcript`. To make `retrievalQueryWindowSeconds` real, the engine must build and pass a separate retrieval-query transcript.
- Dynamic action runtime keys currently do not line up with saved/built-in mode identifiers. Production mode switch passes `activeMode.templateType` such as `team-meet` and `technical-interview` to `setDynamicActionContext()`, while `MODE_TRIGGERS` is keyed as `team_meeting`, `technical_interview`, `interview`, and `negotiation`. Static tests call the underscore ids directly, so parity tests must include the real production binding path as well as the legacy pack ids.
- DM Helper cannot be represented safely by current routing alone. `AnswerType` has no `dm_advice_answer`; `ContextRouter.AnswerContract` has no `dm_advice`; `PromptAssemblerV2` only maps to interview/coding/sales/lecture/team/general contracts; current mode fallbacks are static `MODE_CONTEXT_PROFILES`. The existing prompt assembly can pin custom mode instructions and retrieve mode reference files, but a DM contract is required to avoid candidate/interview/profile behavior.
- IPC handlers are currently registered inside `initializeIpcHandlers(appState)` through a local `safeHandle` that closes over `ipcMain`, `SettingsManager`, `BrowserWindow`, and singleton managers. Existing tests mostly scan source slices. New mode-settings IPC must first extract an injectable registration seam, such as `registerModePresetIpcHandlers({ ipc, appState, deps })`, so tests invoke the actual production handlers with fake managers.

## User-Visible Behavior

- Modes settings shows saved modes as editable settings bundles, not immutable templates.
- The existing built-in modes are present as saved, editable modes after migration: General, Sales, Recruiting, Team Meet, Looking for Work, Technical Interview, Lecture, and D&D DM Helper.
- Creating a new mode starts from a preset snapshot, lets the user name it, and then saves an independent copy. Later edits to the preset do not silently rewrite existing user modes.
- Each mode exposes:
  - Name, description/icon/category metadata.
  - Editable system prompt / real-time prompt instructions.
  - Reference documents upload/delete, still indexed and retrieved only for that mode.
  - Note sections.
  - Auto-suggestion controls: enabled, criteria, debounce, cooldown, fast-gate transcript window, answer transcript window, and document-search transcript window.
  - Dynamic action triggers: enabled prompt-action cards with phrase/regex patterns, label, priority, prompt instruction, and answer style.
  - Reset section to recommended for prompt, note sections, triggers, dynamic actions, or the whole mode.
  - Export mode JSON and import mode JSON. Exported JSON includes mode metadata/settings and reference-document metadata only; it does not include uploaded campaign document contents.
- D&D DM Helper preset:
  - Has a DM-oriented prompt that advises the DM, not players.
  - Encourages succinct suggestions for NPC dialogue, rulings, pacing, consequences, descriptions, clues, encounter balancing, improvisation, and campaign continuity.
  - Uses uploaded campaign docs as reference material through the existing per-mode retrieval path.
  - Uses a longer default recent transcript window than interview/sales modes, because table context often develops over several minutes.
  - Has conservative jump-in defaults: respond at scene breaks, rules questions, player confusion, long pauses, "what do I see/do", combat/initiative/ruling cues, or explicit DM-help phrases; avoid interrupting ordinary roleplay.

## Important Contracts and Invariants

- Runtime prompt assembly, trigger loading, dynamic actions, premium gating, and routing must call `ModesManager.getActiveRuntimeSnapshot()` or a narrower accessor derived from `ModeRuntimeAdapter`. They must not read `TEMPLATE_SYSTEM_PROMPTS`, `TEMPLATE_NOTE_SECTIONS`, `MODE_CONTEXT_PROFILES`, or `MODE_TRIGGERS` directly.
- `FACTORY_MODE_PRESETS` is allowed for seeding/reset/fallback only.
- Saved `systemPrompt` is editable and is stored per mode. Existing hard-coded `MODE_*_PROMPT` values are copied into the database during seeding/migration.
- Saved `customContext` remains the user-authored pinned "Real-time prompt"; it continues to be capped for prompt injection and excluded from reference retrieval to avoid duplication.
- DM Helper's saved `customContext` must be treated as active-mode campaign instruction, not candidate/profile context. Existing custom-context sensitivity gates must not drop DM campaign instructions such as "do not reveal the villain yet" or "secret chapel password" from `dm_advice_answer`, while resume/JD/negotiation/profile context remains forbidden.
- Reference documents remain in `mode_reference_files` and `mode_reference_chunks`; no migration deletes or rewrites file content.
- Existing note sections remain in `mode_note_sections` and are the canonical saved note-section source. New recommended sections are inserted only for new seeded modes or when the user explicitly resets a section.
- Existing per-mode trigger configs in `SettingsManager.triggerConfigs` are copied into saved mode settings only when a mode has no valid saved trigger settings, then left in electron-store as rollback-safe legacy data.
- A lightweight app-state marker records completion of the settings backfill, e.g. `saved_mode_settings_backfill_v1`. If the marker is absent, `ModePresetService.ensureSeeded()` must fill only missing/invalid `settings_json` and seed missing built-ins idempotently. It must be safe to call on every startup and must be covered by a before/after data-preservation fixture.
- If a mode has invalid JSON/settings, log a warning and use a normalized factory fallback for that mode only; do not crash and do not mutate user settings unless the user saves/reset.
- Mode switch must reload trigger settings, dynamic action settings, routing prior, transcript policy, and prompt settings immediately through `ModeRuntimeRefreshCoordinator`.
- Saving, resetting, importing settings, editing legacy mode metadata, deleting the active mode, or using compatibility trigger IPC for the active mode must also invalidate the active runtime snapshot and refresh or clear the live IntelligenceEngine trigger/dynamic-action context immediately. Do not require a mode switch or app restart for edited prompt, routing, transcript-window, or jump-in rules to take effect.
- Renderer windows must receive `mode-settings-changed` after any active-mode settings write and `mode-changed` after mode activation/deactivation/deletion. These are notification events only; runtime correctness must come from the main-process refresh coordinator.
- `ActiveModeInfo` should expose the canonical `modeKind` and a compatibility `templateType` mirror during this cutover, because existing hot paths still pass `templateType` to screen, memory, and telemetry helpers. New routing logic should prefer `modeKind`.
- `ModeSettings.transcriptPolicy.answerContextWindowSeconds` drives generated WTA/auto-advice context. `fastGateWindowSeconds` drives cheap trigger gating. `retrievalQueryWindowSeconds` drives retrieval query construction when that path uses transcript-derived search text. Any remaining hard-coded transcript window must be named, tested, and documented as unrelated to "advice considers last N minutes".
- Saved dynamic-action regex patterns must be validated and compiled through one helper. Invalid patterns are skipped with a safe warning; they must never crash live detection.
- Manual hotkey/button triggers must continue to bypass cooldown. Only automatic speculative triggers are rate limited.
- UI validation must clamp dangerous values: transcript windows, cooldown, debounce, priority, regex length, pattern count, prompt sizes.
- All logs for migration or settings normalization should use structured JSONL-style objects with severity and safe identifiers only; never log prompt contents, uploaded document contents, transcript text, or secrets.

## File Structure

- Create `electron/services/modes/ModeSettings.ts`
  - Owns TypeScript interfaces, schema version, normalizer, validators, clone helpers, and safe JSON parse/stringify for saved mode settings.
  - Exports `ModeSettings`, `ModePreset`, `ModeRoutingProfile`, `ModeTriggerConfig`, `ModeDynamicActionTrigger`, `normalizeModeSettings`, `normalizeModePreset`, and `clonePresetToModeSettings`.
  - Must stay dependency-light and must not import factory presets, `SettingsManager`, or the database.

- Create `electron/services/modes/ModeKind.ts`
  - Owns canonical mode-kind strings, legacy identifier normalization, `templateType` compatibility mirroring, and tests for all built-in/current aliases.

- Create `electron/services/modes/ModeRuntimeAdapter.ts`
  - Purely composes mode rows, saved settings JSON, preset fallback, note-section rows, and optional legacy trigger config into a `ModeRuntimeSnapshot`.
  - Owns missing/invalid-settings fallback behavior without mutating the database.

- Create `electron/services/modes/ModeRuntimeRefreshCoordinator.ts`
  - Owns refresh notifications after mode switch, settings save, reset, import, and trigger compatibility updates.
  - Calls existing live runtime refresh hooks without importing renderer code.

- Create `electron/services/modes/TranscriptPolicy.ts`
  - Owns transcript-window normalization and path-specific accessors for fast gate, answer context, retrieval query context, and intentionally retained legacy windows.

- Create `electron/services/modes/factoryModePresets.ts`
  - Owns the minimal built-in preset catalog used only by migrations, seeding, reset-to-recommended, and fallback.
  - Imports existing prompt constants from `electron/llm/prompts.ts`.
  - Contains presets for the seven existing modes plus `dnd-dm-helper`.

- Create `electron/services/modes/ModePresetService.ts`
  - Owns seed/reseed, create-from-preset, reset sections, export/import JSON, and `getPresetLibrary`.
  - Calls `DatabaseManager` for persisted presets and modes.
  - Owns one-time data backfill from existing mode rows and legacy `SettingsManager.triggerConfigs`, using `ModeRuntimeAdapter` pure helpers and fixture-tested preservation checks.

- Create `electron/services/modes/ModeStartupInitializer.ts`
  - Owns blocking saved-mode startup initialization.
  - Runs after `DatabaseManager.runMigrations()` and before `AppState` constructs `IntelligenceManager`.
  - Returns structured status (`complete`, `complete_with_warnings`, `failed`) and safe warning counts.
  - Must not log prompt text, transcript text, document contents, or secrets.

- Modify `electron/db/DatabaseManager.ts`
  - Add additive schema migration v18 -> v19.
  - Add mode columns: `settings_json`, `preset_id`, `preset_version`, `is_builtin`, `mode_kind`, `description`, `icon`, `updated_at`, `settings_revision`.
  - Add `mode_presets` table.
  - Add CRUD helpers for mode settings and presets, plus one transactional `applyModeSettingsMutation` helper for saved settings and legacy mirror fields.
  - Do not import factory presets or `SettingsManager`; only add schema and persistence helpers.

- Modify `electron/services/ModesManager.ts`
  - Replace hard-coded runtime tables with runtime snapshot accessors backed by saved settings and explicit compatibility mirrors.
  - Keep exported compatibility types during transition where tests/callers expect them, but implement them through factory preset data or persisted settings as appropriate.
  - Add `ensureSeeded()` logic that delegates to `ModePresetService`.
  - Add APIs for preset library, reset, export/import, dynamic action triggers, prompt update, and settings update. These APIs must delegate settings writes through `ModePresetService.applyModeSettingsMutation()`/`DatabaseManager.applyModeSettingsMutation()` rather than updating `settings_json` or mirror columns separately.
  - Invalidate cached active runtime snapshots on any settings, prompt, reset, import, or metadata write that can affect active runtime behavior.

- Modify `electron/main.ts`
  - Move saved-mode initialization before `new IntelligenceManager(...)` in `AppState`.
  - Remove the late non-fatal `ModesManager.ensureSeeded()` call after `AppState.getInstance()` or turn it into an assertion/no-op smoke that cannot be the first seed/backfill attempt.

- Modify `electron/services/SettingsManager.ts`
  - Keep `DEFAULT_TRIGGER_CONFIG` only as a fallback and migration source.
  - Export validation helpers or move trigger config types into `ModeSettings.ts` and re-export for compatibility.

- Modify `electron/IntelligenceEngine.ts`
  - Load active mode trigger config and transcript policy from `ModesManager.getActiveRuntimeSnapshot()`, not `SettingsManager.triggerConfigs`.
  - Use path-specific saved transcript policy in WTA/manual advice context, auto-trigger context, and retrieval query construction where tests prove those paths contribute to generated advice.
  - Bind dynamic actions with active mode settings, not only template type.

- Modify `electron/services/dynamic-actions/DynamicActionDetector.ts`
  - Convert detector to accept a trigger list from active mode settings.
  - Keep factory trigger definitions in `factoryModePresets.ts`; remove runtime dependency on `MODE_TRIGGERS`.

- Modify `electron/services/dynamic-actions/DynamicActionEngine.ts`
  - Accept dynamic action triggers in `setDynamicActionContext` or constructor/update method.
  - Detect against saved triggers for the active mode.

- Modify `electron/llm/modeProfiles.ts`
  - Replace static `MODE_CONTEXT_PROFILES` with a pure helper that accepts saved `routingProfile`.
  - Route DM Helper fallthroughs to the dedicated `dm_advice_answer` type.

- Modify `electron/llm/AnswerPlanner.ts`, `electron/llm/WhatToAnswerLLM.ts`, and prompt assembly callers as needed
  - Thread active saved mode settings where the planner currently only sees `templateType`.
  - Ensure custom prompt and retrieved documents feed live advice.
  - Add `dm_advice_answer` with a DM-facing template and context-layer contract.

- Modify `electron/LLMHelper.ts` and `electron/llm/streamContextPolicy.ts`
  - Replace the current hard-coded mode-scoped manual-chat whitelist with a route-aware helper so saved mode answer types that require `active_mode`, `custom_context`, or `reference_files` do not silently skip active-mode prompt/context injection.
  - Ensure `dm_advice_answer` manual chat and legacy suggestion paths use the saved DM prompt plus campaign reference documents, not the generic meeting fallback.

- Modify `electron/llm/customContextClassifier.ts`
  - Allow `dm_advice_answer` to receive active-mode custom context, including campaign-secret instructions that the existing classifier would otherwise tag as sensitive.
  - Keep coding/identity/profile and candidate-oriented answers protected from unrelated sensitive custom context.

- Modify `electron/intelligence/ContextRouter.ts`, `electron/llm/ProfileIntelligenceRouter.ts`, `electron/intelligence/LiveMomentRouter.ts`, and `electron/intelligence/PromptAssemblerV2.ts`
  - Add `dnd-dm-helper` and `custom` to mode normalization and saved-routing fallbacks. `custom` should behave as neutral/general unless its saved routing profile says otherwise.
  - Add a dedicated `dm_advice` answer contract and live-moment category where those modules need one.
  - Keep these pure modules free of database imports; they accept already-normalized active mode info from callers.

- Modify `electron/llm/index.ts`
  - Stop exporting `MODE_CONTEXT_PROFILES` as a runtime table. Export only pure helpers/types needed by tests/callers.

- Modify `electron/MeetingPersistence.ts`
  - Replace fallback reads from `TEMPLATE_NOTE_SECTIONS` with saved mode note sections / saved recommended summary settings through `ModesManager`.
  - Keep existing `mode_note_sections` rows as the persisted summary source.

- Modify `electron/ipcHandlers.ts`, `electron/preload.ts`, `src/types/electron.d.ts`
  - Keep `initializeIpcHandlers(appState)` as the app entry point, but delegate the modes/presets/trigger section to an injectable registration module so production handlers can be invoked in tests with fake managers.
  - Update legacy bridge wiring for `modes:create`, `modes:update`, `modes:delete`, `modes:set-active`, `trigger:get-config`, and `trigger:set-config` while preserving channel names for the existing UI.

- Create `electron/ipc/modesIpc.ts`
  - Registers all modes, preset, saved-settings, reference-file metadata, note-section, and compatibility trigger handlers through injected dependencies.
  - Owns active-mode refresh calls and renderer broadcasts for mode settings changes.
  - Must not import singleton managers directly except through a small default-dependency factory used by `ipcHandlers.ts`.

- Create `electron/services/__tests__/ModesPresetIpc.test.mjs`
  - Installs the production `modesIpc` handlers against a fake IPC registry and fake managers.
  - Invokes registered handlers directly and asserts return shapes, validation failures, active-mode refresh calls, and renderer events.

- Modify `src/components/settings/ModesSettings.tsx`
  - Replace local hard-coded template labels/icons/descriptions with preset library data from IPC.
  - Add UI for editable system prompt, saved presets, reset-to-recommended controls, import/export, transcript window, trigger criteria, and dynamic action triggers.
  - Include D&D DM Helper icon/label and help text only where it labels fields, not as a marketing page.

- Create `src/components/settings/modes/ModePresetCreatePanel.tsx`
  - Owns create-from-preset selection and naming.

- Create `src/components/settings/modes/ModePromptPanel.tsx`
  - Owns editable system prompt and real-time prompt.

- Create `src/components/settings/modes/ModeTranscriptPolicyPanel.tsx`
  - Owns advice, fast-gate, and document-search transcript window controls.

- Create `src/components/settings/modes/ModeDynamicActionsPanel.tsx`
  - Owns saved dynamic-action trigger editing and inline validation.

- Create `src/components/settings/modes/ModePresetActionsPanel.tsx`
  - Owns reset, import, and export controls.

- Modify tests:
  - `electron/services/__tests__/ModeKind.test.mjs`
  - `electron/services/__tests__/ModeRuntimeAdapter.test.mjs`
  - `electron/services/__tests__/TranscriptPolicy.test.mjs`
  - `electron/services/__tests__/ModesManager.test.mjs`
  - `electron/services/__tests__/CustomModes.test.mjs`
  - `electron/services/__tests__/ModePinnedInstructions.test.mjs`
  - `electron/services/__tests__/ModeContextRetriever.test.mjs`
  - `electron/services/__tests__/DynamicActionEngine.test.mjs`
  - `electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs`
  - `electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs`
  - `electron/intelligence/__tests__/ContextRouter.test.mjs`
  - `electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`
  - Add `electron/intelligence/__tests__/DmHelperRouting.test.mjs`
  - Add `electron/services/__tests__/ModePresetService.test.mjs`
  - Add `electron/services/__tests__/DmHelperMode.test.mjs`
  - Add/extend renderer-level tests only if the repo has a compatible source-test pattern; otherwise cover renderer behavior with TypeScript type checks and IPC/service tests.

## Data Model

Persist this shape in `modes.settings_json` and `mode_presets.settings_json`:

```ts
export interface ModeSettings {
  schemaVersion: 1;
  modeKind: 'general' | 'sales' | 'recruiting' | 'team-meet' | 'looking-for-work' | 'technical-interview' | 'lecture' | 'dnd-dm-helper' | 'custom';
  systemPrompt: string;
  customContext: string;
  triggerConfig: TriggerConfig;
  transcriptPolicy: {
    fastGateWindowSeconds: number;
    answerContextWindowSeconds: number;
    retrievalQueryWindowSeconds: number;
  };
  dynamicActions: {
    enabled: boolean;
    triggers: ModeDynamicActionTrigger[];
  };
  routingProfile: {
    fallbackLiveAnswerType: AnswerType | null;
    fallbackManualAnswerType: AnswerType | null;
    premiumKnowledgeInterceptAllowed: boolean;
  };
  summary: {
    recommendedSections: Array<{ title: string; description: string }>;
  };
}

export interface ModeDynamicActionTrigger {
  id: string;
  enabled: boolean;
  type: string;
  label: string;
  patterns: Array<{ kind: 'phrase' | 'regex'; value: string; flags?: string }>;
  priority: number;
  promptInstruction: string;
  answerStyle?: {
    maxWords: number;
    format: 'bullets' | 'short_script' | 'code' | 'checklist' | 'summary';
    tone: string;
  };
}
```

`triggerConfig.fastModelGate.transcriptWindow` and `triggerConfig.bigModel.transcriptWindow` remain compatibility mirrors during the cutover. Normalization must keep them synchronized with `transcriptPolicy.fastGateWindowSeconds` and `transcriptPolicy.answerContextWindowSeconds` when reading old data or serving old IPC. New runtime code reads `transcriptPolicy`.

Extend `electron/llm/AnswerPlanner.ts` with `dm_advice_answer` and make the D&D preset's saved routing profile use it for both live and manual fallthroughs:

```ts
routingProfile: {
  fallbackLiveAnswerType: 'dm_advice_answer',
  fallbackManualAnswerType: 'dm_advice_answer',
  premiumKnowledgeInterceptAllowed: false,
}
```

`dm_advice_answer` requires `live_transcript`, `custom_context`, `reference_files`, and `active_mode`; forbids `resume`, `jd`, and `negotiation`; uses neutral assistant explanation voice; and must not enter candidate/interview templates.

Also add the matching pure-router contract:

```ts
export type AnswerContract =
  | 'interview_short'
  | 'interview_detailed'
  | 'coding_answer'
  | 'sales_reply'
  | 'lecture_notes'
  | 'lecture_revision'
  | 'lecture_diagram'
  | 'team_meeting_summary'
  | 'dm_advice'
  | 'general_assistant';
```

`ContextRouter.answerContractFor('dm_advice_answer', 'dnd-dm-helper')` must return `dm_advice`. `PromptAssemblerV2.CONTRACT_INSTRUCTIONS.dm_advice` should instruct concise Dungeon Master advice, no player-facing control, and no candidate/resume/JD framing. `LiveMomentRouter` should classify `dm_advice_answer` as a dedicated DM advice/help action or, if keeping the action taxonomy minimal, as `WHAT_TO_SAY` with `contextLayersHint` including `live_transcript`, `custom_context`, `reference_files`, and `active_mode`.

Add columns/tables:

```sql
ALTER TABLE modes ADD COLUMN settings_json TEXT;
ALTER TABLE modes ADD COLUMN preset_id TEXT;
ALTER TABLE modes ADD COLUMN preset_version INTEGER DEFAULT 1;
ALTER TABLE modes ADD COLUMN is_builtin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE modes ADD COLUMN mode_kind TEXT NOT NULL DEFAULT 'custom';
ALTER TABLE modes ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE modes ADD COLUMN icon TEXT NOT NULL DEFAULT 'sparkles';
ALTER TABLE modes ADD COLUMN updated_at TEXT;
ALTER TABLE modes ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS mode_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'sparkles',
  category TEXT NOT NULL DEFAULT 'general',
  source TEXT NOT NULL DEFAULT 'factory',
  version INTEGER NOT NULL DEFAULT 1,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

The old `template_type` column stays for compatibility and sorting during this pass, but new logic should treat it as `modeKind` mirror data. Do not delete or rename it in this cutover.

`mode_kind`, `preset_id`, `is_builtin`, and stable built-in row ids are the only durable identity markers after v19. For legacy pre-v19 rows, `classifyLegacyModeRow()` must preserve the row as user-owned unless those markers or a known seed id prove it is a factory built-in. `settings_revision` increments on every transactional settings/mirror write and is used only for local conflict tests and stale UI save detection; it is not a sync protocol.

## Task 0: Prove Test Seams and Compatibility Adapters

**Files:**
- Create: `electron/services/modes/ModeKind.ts`
- Create: `electron/services/modes/ModeRuntimeAdapter.ts`
- Create: `electron/services/modes/ModeRuntimeRefreshCoordinator.ts`
- Create: `electron/services/modes/TranscriptPolicy.ts`
- Test: `electron/services/__tests__/ModeRuntimeAdapter.test.mjs`
- Test: `electron/services/__tests__/ModeKind.test.mjs`
- Test: `electron/services/__tests__/TranscriptPolicy.test.mjs`

- [ ] **Step 1: Identify or write the failing tests**

Add tests that prove the assumptions the rest of the plan depends on:

```js
test('mode kind normalization covers legacy and canonical ids', async () => {
  assert.equal(normalizeModeKind('team_meeting'), 'team-meet');
  assert.equal(normalizeModeKind('team-meet'), 'team-meet');
  assert.equal(normalizeModeKind('technical_interview'), 'technical-interview');
  assert.equal(normalizeModeKind('interview'), 'looking-for-work');
  assert.equal(normalizeModeKind('dnd-dm-helper'), 'dnd-dm-helper');
  assert.equal(normalizeModeKind('unknown-user-mode'), 'custom');
  assert.equal(toTemplateTypeMirror('dnd-dm-helper'), 'dnd-dm-helper');
});

test('legacy dynamic action pack ids are explicitly accounted for', async () => {
  assert.deepEqual(dynamicActionPackTargetForLegacyId('team_meeting'), { kind: 'mode', modeKind: 'team-meet' });
  assert.deepEqual(dynamicActionPackTargetForLegacyId('technical_interview'), { kind: 'mode', modeKind: 'technical-interview' });
  assert.deepEqual(dynamicActionPackTargetForLegacyId('interview'), { kind: 'mode', modeKind: 'looking-for-work' });
  assert.deepEqual(dynamicActionPackTargetForLegacyId('negotiation'), { kind: 'legacy-only', modeKind: 'custom' });
});

test('runtime adapter composes saved settings without mutating legacy rows', async () => {
  const row = modeRow({ id: 'm1', template_type: 'sales', custom_context: 'Pinned legacy context' });
  const snapshot = buildModeRuntimeSnapshot({
    modeRow: row,
    settingsJson: null,
    presetFallback: salesPreset.settings,
    noteSections: [{ title: 'Existing section', description: 'Do not replace me' }],
    legacyTriggerConfig: legacySalesTriggerConfig,
  });
  assert.equal(snapshot.modeKind, 'sales');
  assert.equal(snapshot.templateType, 'sales');
  assert.equal(snapshot.settings.customContext, 'Pinned legacy context');
  assert.equal(snapshot.noteSections[0].title, 'Existing section');
  assert.equal(snapshot.triggerConfig.bigModel.cooldown, legacySalesTriggerConfig.bigModel.cooldown);
  assert.equal(row.custom_context, 'Pinned legacy context');
});

test('legacy mode classifier never claims ambiguous template rows as built-ins', async () => {
  const rows = [
    modeRow({ id: 'sales-renamed', template_type: 'sales', name: 'Acme Deal Room' }),
    modeRow({ id: 'sales-second', template_type: 'sales', name: 'Enterprise Sales Clone' }),
    modeRow({ id: 'mode_general_default', template_type: 'general', name: 'General' }),
  ];

  assert.deepEqual(classifyLegacyModeRow(rows[0], rows).ownership, 'user_legacy');
  assert.deepEqual(classifyLegacyModeRow(rows[1], rows).ownership, 'user_legacy');
  assert.deepEqual(classifyLegacyModeRow(rows[2], rows).ownership, 'seeded_builtin');
});

test('transcript policy separates gate, answer, and retrieval windows', async () => {
  const policy = normalizeTranscriptPolicy({
    fastGateWindowSeconds: 45,
    answerContextWindowSeconds: 420,
    retrievalQueryWindowSeconds: 180,
  });
  assert.equal(policy.fastGateWindowSeconds, 45);
  assert.equal(policy.answerContextWindowSeconds, 420);
  assert.equal(policy.retrievalQueryWindowSeconds, 180);
});

test('refresh coordinator centralizes live runtime invalidation hooks', () => {
  const calls = [];
  const coordinator = new ModeRuntimeRefreshCoordinator({
    getActiveRuntimeSnapshot: () => ({
      modeId: 'mode_dm',
      templateType: 'dnd-dm-helper',
      settings: validDmSettings,
    }),
    intelligenceManager: {
      reloadTriggerConfig: () => calls.push('reload-trigger'),
      setDynamicActionContext: (ctx) => calls.push(`dynamic:${ctx.modeId}`),
      clearSessionContext: () => calls.push('clear-session'),
      clearDynamicActionContext: () => calls.push('clear-dynamic'),
    },
    notifyRenderer: (channel, payload) => calls.push(`${channel}:${payload?.modeId ?? 'none'}`),
  });

  coordinator.settingsChanged('mode_dm');
  coordinator.modeDeleted('mode_dm');
  assert.deepEqual(calls, [
    'reload-trigger',
    'dynamic:mode_dm',
    'mode-settings-changed:mode_dm',
    'clear-session',
    'clear-dynamic',
    'mode-changed:mode_dm',
  ]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModeRuntimeAdapter.test.mjs electron/services/__tests__/ModeKind.test.mjs electron/services/__tests__/TranscriptPolicy.test.mjs`

Expected: FAIL because the adapter, normalization, and transcript policy modules do not exist.

- [ ] **Step 3: Write minimal implementation**

Implement:

- `ModeKind.ts` with canonical mode kinds, alias normalization, `templateType` mirror helpers, and a `dynamicActionPackTargetForLegacyId` helper used only by preset conversion/backfill tests.
- `ModeKind.ts` also exports `classifyLegacyModeRow(row, allRows)` with conservative ownership results: `seeded_builtin`, `user_legacy`, or `unknown_custom`. It may recognize known seed ids such as `mode_general_default` and new stable `mode_builtin_*` ids; it must not infer built-in ownership from mutable display name or `template_type` alone.
- `TranscriptPolicy.ts` with clamping:
  - `fastGateWindowSeconds`: 10-300.
  - `answerContextWindowSeconds`: 30-900.
  - `retrievalQueryWindowSeconds`: 30-900.
  - Old `triggerConfig.fastModelGate.transcriptWindow` and `triggerConfig.bigModel.transcriptWindow` are read as fallback values only.
- `ModeRuntimeAdapter.ts` with a pure `buildModeRuntimeSnapshot(input)` that:
  - Normalizes mode identity through `ModeKind.ts`.
  - Parses saved settings safely.
  - Applies preset fallback only for missing/invalid saved settings.
  - Copies legacy trigger config only when saved trigger config is missing/invalid.
  - Preserves passed note-section rows as canonical note sections.
  - Returns safe fallback settings without writing to the database.
- `ModeRuntimeRefreshCoordinator.ts` with no-op-safe hooks that can be injected/stubbed by tests, plus methods for `modeSwitched`, `settingsChanged`, `triggerConfigChanged`, `dynamicActionsChanged`, and `modeDeleted`.
  - Constructor accepts injected hooks for `getActiveRuntimeSnapshot`, `intelligenceManager`, `notifyRenderer`, and safe logging.
  - `modeDeleted` and deactivation paths clear session/dynamic-action context instead of rebinding stale mode settings.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModeRuntimeAdapter.test.mjs electron/services/__tests__/ModeKind.test.mjs electron/services/__tests__/TranscriptPolicy.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/services/modes/ModeKind.ts electron/services/modes/ModeRuntimeAdapter.ts electron/services/modes/ModeRuntimeRefreshCoordinator.ts electron/services/modes/TranscriptPolicy.ts electron/services/__tests__/ModeRuntimeAdapter.test.mjs electron/services/__tests__/ModeKind.test.mjs electron/services/__tests__/TranscriptPolicy.test.mjs
git commit -m "feat: add mode runtime compatibility adapters"
```

## Task 1: Add Saved Mode Settings Model and Factory Presets

**Files:**
- Create: `electron/services/modes/ModeSettings.ts`
- Create: `electron/services/modes/factoryModePresets.ts`
- Modify: `electron/services/modes/TranscriptPolicy.ts`
- Modify: `electron/services/SettingsManager.ts`
- Test: `electron/services/__tests__/ModePresetService.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add module-level tests that import the compiled modules after `npm run build:electron` and assert behavior, not copied source text:

```js
test('factory presets normalize into complete saved mode settings', async () => {
  const { FACTORY_MODE_PRESETS } = await import(pathToFileURL(path.join(distRoot, 'services/modes/factoryModePresets.js')).href);
  const { normalizeModeSettings } = await import(pathToFileURL(path.join(distRoot, 'services/modes/ModeSettings.js')).href);

  for (const preset of FACTORY_MODE_PRESETS) {
    const settings = normalizeModeSettings(JSON.parse(JSON.stringify(preset.settings)), preset.settings);
    assert.equal(settings.schemaVersion, 1);
    assert.ok(settings.systemPrompt.trim().length > 200);
    assert.ok(settings.transcriptPolicy.answerContextWindowSeconds >= 30);
    assert.equal(settings.triggerConfig.bigModel.transcriptWindow, settings.transcriptPolicy.answerContextWindowSeconds);
    assert.ok(settings.dynamicActions.triggers.every(t => t.id && t.label && t.promptInstruction));
  }
});

test('dnd dm helper preset is grounded as a DM advisor', async () => {
  const { FACTORY_MODE_PRESETS } = await import(pathToFileURL(path.join(distRoot, 'services/modes/factoryModePresets.js')).href);
  const preset = FACTORY_MODE_PRESETS.find(p => p.id === 'dnd-dm-helper');
  assert.ok(preset);
  assert.equal(preset.settings.modeKind, 'dnd-dm-helper');
  assert.equal(preset.settings.routingProfile.fallbackLiveAnswerType, 'dm_advice_answer');
  assert.equal(preset.settings.routingProfile.fallbackManualAnswerType, 'dm_advice_answer');
  assert.equal(preset.settings.routingProfile.premiumKnowledgeInterceptAllowed, false);
  assert.ok(preset.settings.transcriptPolicy.answerContextWindowSeconds >= 300);
  assert.ok(preset.settings.dynamicActions.triggers.some(t => /rules|ruling/i.test(`${t.type} ${t.label}`)));
});

test('every legacy dynamic action pack is converted or explicitly legacy-only', async () => {
  const { FACTORY_MODE_PRESETS, LEGACY_DYNAMIC_ACTION_PACK_AUDIT } = await import(pathToFileURL(path.join(distRoot, 'services/modes/factoryModePresets.js')).href);
  const presetByKind = new Map(FACTORY_MODE_PRESETS.map(p => [p.settings.modeKind, p]));
  const audit = Object.fromEntries(LEGACY_DYNAMIC_ACTION_PACK_AUDIT.map(row => [row.legacyPackId, row]));

  for (const legacyPackId of ['general', 'sales', 'recruiting', 'team_meeting', 'interview', 'lecture', 'technical_interview', 'negotiation']) {
    assert.ok(audit[legacyPackId], `${legacyPackId} must be audited`);
    if (audit[legacyPackId].target === 'mode-preset') {
      const preset = presetByKind.get(audit[legacyPackId].modeKind);
      assert.ok(preset, `${legacyPackId} maps to an existing preset`);
      assert.ok(preset.settings.dynamicActions.triggers.length > 0, `${legacyPackId} trigger pack must not be dropped`);
    } else {
      assert.equal(audit[legacyPackId].target, 'legacy-only');
      assert.match(audit[legacyPackId].reason, /not a built-in mode|legacy/i);
    }
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModePresetService.test.mjs`

Expected: FAIL because `services/modes/ModeSettings.js` and `factoryModePresets.js` do not exist.

- [ ] **Step 3: Write minimal implementation**

Create `ModeSettings.ts` with:

- Type definitions above.
- A local, import-safe `DEFAULT_MODE_TRIGGER_CONFIG` clone of the current trigger defaults. Do not import `SettingsManager` from this module.
- `normalizeModeSettings(input, fallbackSettings)` that:
  - Parses unknown JSON safely.
  - Fills missing sections from the caller-provided fallback settings or General-safe defaults.
  - Calls `normalizeTranscriptPolicy`.
  - Mirrors `transcriptPolicy.fastGateWindowSeconds` into `triggerConfig.fastModelGate.transcriptWindow` for old IPC compatibility.
  - Mirrors `transcriptPolicy.answerContextWindowSeconds` into `triggerConfig.bigModel.transcriptWindow` for old IPC compatibility.
  - Clamps `bigModel.cooldown` to 1000-60000 ms.
  - Clamps debounce to 100-5000 ms.
  - Drops invalid dynamic action patterns.
  - Returns a fully populated object.

Create `factoryModePresets.ts`:

- Move current hard-coded data into one catalog:
  - Existing prompts from `electron/llm/prompts.ts`.
  - Existing note sections from `TEMPLATE_NOTE_SECTIONS`.
  - Existing routing priors from `MODE_CONTEXT_PROFILES`.
  - Existing premium intercept allow/block logic.
  - Existing dynamic actions from `DynamicActionDetector.ts`.
  - Existing trigger config defaults from `ModeSettings.ts`.
- Add `dnd-dm-helper` with a DM-specific system prompt and summary sections.
- Export `LEGACY_DYNAMIC_ACTION_PACK_AUDIT` from `factoryModePresets.ts` and use `ModeKind.dynamicActionPackTargetForLegacyId` while building presets:
  - `general`, `sales`, `recruiting`, and `lecture` map directly to their matching factory presets.
  - `team_meeting` maps to `team-meet`.
  - `technical_interview` maps to `technical-interview`.
  - `interview` maps to `looking-for-work`, preserving the existing interview-help trigger pack as saved editable settings for that mode.
  - `negotiation` is `legacy-only` unless an existing persisted mode row has `template_type = 'negotiation'`; in that backfill case, preserve its triggers in that row's saved `custom` settings. Do not create a new user-visible Negotiation mode unless a real persisted mode already exists.

Use an explicit prompt for D&D:

```ts
const DND_DM_HELPER_SYSTEM_PROMPT = `${SHARED_MODE_PREFIX_SHORT}
<mode_definition>
You are a private Dungeon Master helper. Advise the DM, not the players. Use the live table transcript, the DM's real-time prompt, and uploaded campaign documents to offer concise, usable suggestions.
</mode_definition>
<dm_helper_rules>
- Preserve player agency; suggest options, consequences, clues, and vivid details rather than forcing outcomes.
- Keep rulings practical and table-safe. If an official rule is uncertain, say what to check and offer a fair temporary ruling.
- Respect campaign continuity from reference documents. Do not invent canon that conflicts with uploaded lore.
- Favor short DM-facing notes: NPC line, scene beat, rule/ruling, encounter tweak, clue, consequence, or pacing advice.
- Avoid interrupting ordinary roleplay unless the trigger strongly suggests the DM needs help.
</dm_helper_rules>`;
```

Use D&D trigger defaults such as:

```ts
{
  id: 'dm_rules_question',
  enabled: true,
  type: 'dm_rules_question',
  label: 'Suggest ruling',
  patterns: [
    { kind: 'phrase', value: 'can i roll' },
    { kind: 'phrase', value: 'what do i roll' },
    { kind: 'regex', value: '\\b(rule|ruling|check|saving throw|initiative|armor class|dc)\\b', flags: 'i' }
  ],
  priority: 0.9,
  promptInstruction: 'You are helping the Dungeon Master. Give a concise ruling suggestion, including uncertainty and a fair table ruling if the exact rule is unclear.',
  answerStyle: { maxWords: 120, format: 'bullets', tone: 'practical' }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModePresetService.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Remove duplicated definitions from files only after downstream consumers are migrated in later tasks. For now, keep compatibility exports if needed.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/services/modes/ModeSettings.ts electron/services/modes/factoryModePresets.ts electron/services/SettingsManager.ts electron/services/__tests__/ModePresetService.test.mjs
git commit -m "feat: define saved mode settings presets"
```

## Task 2: Persist Presets and Backfill Existing Modes Safely

**Files:**
- Modify: `electron/db/DatabaseManager.ts`
- Create: `electron/services/modes/ModePresetService.ts`
- Modify: `electron/services/modes/ModeRuntimeAdapter.ts`
- Test: `electron/services/__tests__/ModePresetService.test.mjs`
- Test: `electron/services/__tests__/ModesManager.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Extend tests with an in-memory/stub DB case:

```js
test('migration backfill preserves existing mode fields and copies trigger config into settings', () => {
  const existingMode = modeRow({
    id: 'sales-mode',
    template_type: 'sales',
    name: 'My Sales',
    custom_context: 'Use Acme proof points.',
    is_active: 1
  });
  const triggerConfigs = {
    'sales-mode': {
      enabled: true,
      criteria: [{ id: 'custom', type: 'silence', threshold: 12, enabled: true }],
      fastModelGate: { enabled: false, model: '', gatePrompt: '', transcriptWindow: 90 },
      bigModel: { transcriptWindow: 420, cooldown: 9000 },
      debounceMs: 750
    }
  };

  const settings = backfillModeSettingsFromLegacy(existingMode, triggerConfigs);
  assert.equal(settings.customContext, 'Use Acme proof points.');
  assert.equal(settings.transcriptPolicy.answerContextWindowSeconds, 420);
  assert.equal(settings.triggerConfig.bigModel.transcriptWindow, 420);
  assert.equal(existingMode.name, 'My Sales');
});

test('saved settings migration preserves meetings, transcripts, interactions, reference files, and note sections', () => {
  const db = openMigratedFixture({
    meetings: [{ id: 'm1', title: 'Old session', start_time: 1000, duration_ms: 60000, summary_json: '{"ok":true}' }],
    transcripts: [{ meeting_id: 'm1', speaker: 'DM', content: 'The door has old runes.', timestamp_ms: 1200 }],
    aiInteractions: [{ meeting_id: 'm1', type: 'assist', timestamp: 1300, user_query: 'help', ai_response: 'hint', metadata_json: '{}' }],
    modes: [modeRow({ id: 'sales-mode', template_type: 'sales', name: 'My Sales', custom_context: 'Use Acme proof points.' })],
    referenceFiles: [{ id: 'ref1', mode_id: 'sales-mode', file_name: 'playbook.md', content: 'Do not rewrite me.' }],
    noteSections: [{ id: 'ns1', mode_id: 'sales-mode', title: 'Objections', description: 'Customer objections', sort_order: 0 }]
  });

  const before = snapshotDataSafetyTables(db);
  runSavedSettingsBackfill(db, { triggerConfigs: {} });
  const after = snapshotDataSafetyTables(db);

  assert.deepEqual(after.meetings, before.meetings);
  assert.deepEqual(after.transcripts, before.transcripts);
  assert.deepEqual(after.aiInteractions, before.aiInteractions);
  assert.deepEqual(after.referenceFiles, before.referenceFiles);
  assert.deepEqual(after.noteSections, before.noteSections);
  assert.ok(db.get('SELECT settings_json FROM modes WHERE id = ?', 'sales-mode').settings_json);
});

test('saved settings backfill is idempotent and does not overwrite valid user settings', () => {
  const db = openMigratedFixture({
    modes: [modeRow({
      id: 'dm-mode',
      template_type: 'dnd-dm-helper',
      name: 'My Campaign',
      settings_json: JSON.stringify({ ...validDmSettings, systemPrompt: 'USER EDITED PROMPT' })
    })]
  });

  runSavedSettingsBackfill(db, { triggerConfigs: {} });
  runSavedSettingsBackfill(db, { triggerConfigs: { 'dm-mode': legacyDmTriggerConfig } });

  const settings = JSON.parse(db.get('SELECT settings_json FROM modes WHERE id = ?', 'dm-mode').settings_json);
  assert.equal(settings.systemPrompt, 'USER EDITED PROMPT');
});

test('backfill treats ambiguous renamed and duplicate template rows as user-owned saved modes', () => {
  const db = openMigratedFixture({
    modes: [
      modeRow({ id: 'sales-renamed', template_type: 'sales', name: 'Acme Deal Room', custom_context: 'Acme only.', is_active: 1 }),
      modeRow({ id: 'sales-second', template_type: 'sales', name: 'Enterprise Sales Clone', custom_context: 'Clone context.' }),
      modeRow({ id: 'custom-legacy', template_type: 'mystery-homebrew', name: 'Homebrew Helper', custom_context: 'User custom mode.' })
    ]
  });

  runSavedSettingsBackfill(db, { triggerConfigs: {} });

  const rows = db.all('SELECT id, name, template_type, mode_kind, is_builtin, settings_json FROM modes ORDER BY id');
  assert.equal(rows.find(r => r.id === 'sales-renamed').name, 'Acme Deal Room');
  assert.equal(rows.find(r => r.id === 'sales-renamed').is_builtin, 0);
  assert.equal(rows.find(r => r.id === 'sales-renamed').mode_kind, 'sales');
  assert.equal(rows.find(r => r.id === 'sales-second').name, 'Enterprise Sales Clone');
  assert.equal(rows.find(r => r.id === 'sales-second').is_builtin, 0);
  assert.equal(JSON.parse(rows.find(r => r.id === 'custom-legacy').settings_json).modeKind, 'custom');
  assert.equal(rows.filter(r => r.id === 'mode_builtin_dnd_dm_helper').length, 1);
  assert.equal(rows.filter(r => r.id === 'mode_builtin_sales').length, 1);
  assert.equal(rows.find(r => r.id === 'mode_builtin_sales').is_builtin, 1);
});

test('backfill preview reports unsafe legacy rows before writes', () => {
  const db = openMigratedFixture({
    modes: [
      modeRow({ id: 'bad-json', template_type: 'general', name: 'Bad JSON', settings_json: '{"broken"' }),
      modeRow({ id: 'negotiation-mode', template_type: 'negotiation', name: 'Negotiation Coach' })
    ]
  });

  const preview = previewLegacyModeBackfill(db, { triggerConfigs: {} });
  assert.equal(preview.modeCount, 2);
  assert.ok(preview.warnings.some(w => w.modeId === 'bad-json' && w.code === 'invalid_settings_json'));
  assert.ok(preview.warnings.some(w => w.modeId === 'negotiation-mode' && w.code === 'legacy_dynamic_action_pack'));
});

test('legacy customContext writes update settings_json and mirror column in one transaction', () => {
  const db = openMigratedFixture({
    modes: [modeRow({
      id: 'mode_dm',
      template_type: 'dnd-dm-helper',
      name: 'Campaign',
      custom_context: 'Old mirror',
      settings_json: JSON.stringify({ ...validDmSettings, customContext: 'Old mirror' }),
      settings_revision: 1,
    })],
  });

  applyModeSettingsMutation(db, 'mode_dm', {
    source: 'legacy_update_mode',
    legacyUpdates: { customContext: 'New campaign secret', templateType: 'dnd-dm-helper' },
  });

  const row = db.get('SELECT custom_context, template_type, settings_json, settings_revision FROM modes WHERE id = ?', 'mode_dm');
  assert.equal(row.custom_context, 'New campaign secret');
  assert.equal(JSON.parse(row.settings_json).customContext, 'New campaign secret');
  assert.equal(row.settings_revision, 2);
});

test('settings save updates template/customContext mirrors transactionally', () => {
  const db = openMigratedFixture({
    modes: [modeRow({
      id: 'mode_dm',
      template_type: 'general',
      custom_context: '',
      settings_json: JSON.stringify(validDmSettings),
      settings_revision: 7,
    })],
  });

  applyModeSettingsMutation(db, 'mode_dm', {
    source: 'settings_save',
    settings: { ...validDmSettings, customContext: 'Pinned DM instruction', modeKind: 'dnd-dm-helper' },
  });

  const row = db.get('SELECT custom_context, template_type, mode_kind, settings_json, settings_revision FROM modes WHERE id = ?', 'mode_dm');
  assert.equal(row.custom_context, 'Pinned DM instruction');
  assert.equal(row.template_type, 'dnd-dm-helper');
  assert.equal(row.mode_kind, 'dnd-dm-helper');
  assert.equal(JSON.parse(row.settings_json).customContext, 'Pinned DM instruction');
  assert.equal(row.settings_revision, 8);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModePresetService.test.mjs electron/services/__tests__/ModesManager.test.mjs`

Expected: FAIL because persistence/backfill helpers do not exist.

- [ ] **Step 3: Write minimal implementation**

In `DatabaseManager.runMigrations()` append v19:

- Add mode columns with `try { ALTER TABLE ... } catch {}` style used in existing migrations.
- Create `mode_presets`.
- Do not import `SettingsManager`, `ModePresetService`, or `factoryModePresets.ts` from the migration. Schema migration must be safe in tests and during early database initialization.
- Do not seed/backfill data inside `runMigrations()` beyond schema-compatible defaults required by SQLite `ALTER TABLE`.

In `DatabaseManager` add:

```ts
public getModePresets(): any[]
public upsertModePreset(preset: PersistedModePreset): void
public getModeSettings(modeId: string): string | null
public updateModeSettings(modeId: string, settingsJson: string): void
public applyModeSettingsMutation(modeId: string, mutation: ModeSettingsMutation): ModeMutationResult
public updateModeMetadata(id: string, updates: { description?: string; icon?: string; presetId?: string; presetVersion?: number; isBuiltin?: boolean }): void
```

Create `ModePresetService.ts`:

- `ensureFactoryPresetsSeeded()`
- `ensureBuiltinModesSeeded()`
- `backfillLegacyModesToSettings(legacyTriggerConfigs)` using `ModeRuntimeAdapter` rather than direct table constants.
- `previewLegacyModeBackfill(legacyTriggerConfigs)` returning counts and warnings without writes; tests use this to prove old rows can be represented before mutation.
- `classifyLegacyModeRow(row, allRows)` delegated from `ModeKind.ts`; backfill must use this result before deciding whether to set `is_builtin`.
- `applyModeSettingsMutation(modeId, mutation)` as the only write-through API for saved settings plus legacy mirrors. It normalizes settings, updates `modes.settings_json`, `modes.custom_context`, `modes.template_type`, `modes.mode_kind`, `updated_at`, and `settings_revision` in one transaction, and returns `{ activeModeChanged, runtimeSettingsChanged, modeId, newRevision }`.
- `createModeFromPreset({ presetId, name })`
- `resetModeToPreset(modeId, scope)`
- `exportMode(modeId)`
- `importMode(payload)`
- `getPresetLibrary()`
- `updateModeSettings(modeId, settings)` / section-specific update helpers that normalize input and return whether the active mode was changed.

Important implementation details:

- `ensureSeeded()` reads `SettingsManager.getInstance().get('triggerConfigs') || {}` once and passes that plain object into pure backfill helpers. Do not make pure helpers import `SettingsManager`.
- Insert or update factory presets with stable IDs and versions through `ModePresetService`, not through `DatabaseManager.runMigrations()`.
- For every existing mode with missing/invalid `settings_json`, build settings through `buildModeRuntimeSnapshot` from:
  - Factory preset matching `template_type`.
  - Existing `custom_context`.
  - Existing legacy trigger config for `mode.id` if available.
  - Existing note sections are not overwritten.
- Classify existing pre-v19 rows before seeding built-ins:
  - `mode_general_default` can become the editable built-in General row if it has not already been converted.
  - Rows with `is_builtin = 1`, stable `preset_id`, or stable `mode_builtin_*` ids are built-in rows.
  - All other legacy rows, including renamed or duplicate rows with known template types, are user-owned saved modes. Preserve their names and set `is_builtin = 0`.
  - Seed canonical built-in rows for any missing factory presets after legacy rows are converted, so users see all built-ins without losing renamed/duplicate modes.
- For an existing mode whose legacy `template_type` is not a built-in mode kind but matches a legacy dynamic-action pack audit row, such as `negotiation`, normalize the saved settings to `modeKind: 'custom'`, preserve the user's name/custom context/note sections/reference files, and copy that legacy trigger pack into `settings.dynamicActions.triggers` as a rollback-safe best effort. Log only the mode id and legacy pack id.
- For every existing mode with valid `settings_json`, do not overwrite it even if the app-state marker is missing.
- Seed missing editable built-in modes for all factory presets, including D&D DM Helper, without deleting or replacing user-created modes. Use stable IDs such as `mode_builtin_dnd_dm_helper`.
- If an existing active mode exists, keep it active; otherwise set General active.
- Write an app-state marker after the backfill succeeds. The backfill must remain idempotent and must not overwrite valid user-edited `settings_json` if the marker is missing.
- Wrap multi-row seed/backfill in a transaction.
- Do not delete legacy `triggerConfigs`.
- After v19, old APIs (`modes:update`, `trigger:set-config`) must not write only legacy columns/stores. They must call the same transactional mutation API and then leave electron-store `triggerConfigs` as rollback data.
- Do not mutate existing reference files.
- Do not overwrite custom note sections unless user calls reset for note sections.
- Add a migration/backfill regression fixture that snapshots `meetings`, `transcripts`, `ai_interactions`, `mode_reference_files`, and `mode_note_sections` before and after `ensureSeeded()`/backfill. The test must fail on any deleted, rewritten, or duplicated recording/history row.
- Add structured safe logs for backfill start/finish/warnings using only mode ids, preset ids, counts, and severity. Do not log prompts, transcripts, document contents, or secrets.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModePresetService.test.mjs electron/services/__tests__/ModesManager.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Make migration helper functions pure where possible so tests do not require real app paths.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/db/DatabaseManager.ts electron/services/modes/ModePresetService.ts electron/services/__tests__/ModePresetService.test.mjs electron/services/__tests__/ModesManager.test.mjs
git commit -m "feat: persist saved mode presets"
```

## Task 2A: Gate Startup Before Runtime Mode Consumers

**Files:**
- Create: `electron/services/modes/ModeStartupInitializer.ts`
- Modify: `electron/main.ts`
- Modify: `electron/services/ModesManager.ts`
- Modify: `electron/IntelligenceEngine.ts`
- Test: `electron/services/__tests__/ModeStartupInitialization.test.mjs`
- Test: `electron/services/__tests__/IntelligenceEngineTriggerConfig.test.mjs` or extend nearest existing trigger-config test

- [ ] **Step 1: Identify or write the failing test**

Add tests that prove startup order and fallback behavior:

```js
test('app startup initializes saved modes before constructing AppState and IntelligenceManager', () => {
  const calls = [];
  const startup = createAppReadyStartup({
    modeInitializer: () => {
      calls.push('saved-mode-init');
      return { status: 'complete', warningCount: 0 };
    },
    appStateFactory: () => {
      calls.push('app-state');
      calls.push('intelligence-manager');
      return fakeAppState();
    },
    ipcInitializer: () => calls.push('ipc'),
  });

  startup.bootAfterReady();
  assert.deepEqual(calls, ['saved-mode-init', 'app-state', 'intelligence-manager', 'ipc']);
});

test('startup fails before AppState construction when strict saved-mode initialization fails', () => {
  const calls = [];
  const startup = createAppReadyStartup({
    modeInitializer: () => {
      calls.push('saved-mode-init');
      return { status: 'failed', warningCount: 0, errorCode: 'schema_unavailable' };
    },
    appStateFactory: () => {
      calls.push('app-state');
      return fakeAppState();
    },
    ipcInitializer: () => calls.push('ipc'),
  });

  assert.throws(() => startup.bootAfterReady(), /schema_unavailable|saved mode/i);
  assert.deepEqual(calls, ['saved-mode-init']);
});

test('startup initializer reports complete_with_warnings without exposing user content', () => {
  const result = initializeSavedModesForStartup({
    modesManager: fakeModesManager({ warnings: [{ modeId: 'bad-json', code: 'invalid_settings_json' }] }),
    logger: captureStructuredLogs(),
  });

  assert.equal(result.status, 'complete_with_warnings');
  assert.equal(result.warningCount, 1);
  assert.ok(result.logs.every(row => row.severity && !JSON.stringify(row).includes('USER PROMPT')));
});

test('trigger config load uses normalized runtime snapshot even if startup fallback is needed', () => {
  const engine = makeEngineWithModesManager({
    getActiveRuntimeSnapshot: () => ({
      modeId: 'mode_dm',
      modeKind: 'dnd-dm-helper',
      templateType: 'dnd-dm-helper',
      triggerConfig: { ...validTriggerConfig, bigModel: { transcriptWindow: 420, cooldown: 9000 } },
      transcriptPolicy: { fastGateWindowSeconds: 45, answerContextWindowSeconds: 420, retrievalQueryWindowSeconds: 240 },
      settings: validDmSettings,
    })
  });

  engine.loadTriggerConfig();
  assert.equal(engine.getTriggerConfigForTest().bigModel.transcriptWindow, 420);
  assert.equal(engine.getTranscriptPolicyForTest().answerContextWindowSeconds, 420);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModeStartupInitialization.test.mjs electron/services/__tests__/IntelligenceEngineTriggerConfig.test.mjs`

Expected: FAIL because startup still constructs `IntelligenceManager` before saved-mode seeding/backfill and `IntelligenceEngine.loadTriggerConfig()` reads legacy electron-store trigger config directly.

- [ ] **Step 3: Write minimal implementation**

Create `ModeStartupInitializer.ts`:

- Export `initializeSavedModesForStartup({ modesManager, logger })`.
- Call `modesManager.ensureSeeded({ strictStartup: true })`.
- Return `{ status: 'complete' | 'complete_with_warnings' | 'failed', warningCount, seededPresetCount, backfilledModeCount }`.
- Log only structured safe metadata: severity, event, counts, mode ids, preset ids, and warning codes.
- If the schema is unavailable or backfill throws before runtime-safe fallbacks can be built, return `failed` and let startup surface the error. Do not continue to construct `IntelligenceManager` with unknown mode state.
- If only individual mode rows are invalid, normalize those modes through factory fallback, report `complete_with_warnings`, and continue.

Modify `electron/main.ts`:

- Prefer running `initializeSavedModesForStartup` after `app.whenReady()` / schema setup and before `AppState.getInstance()`. If that refactor is impractical because `AppState` owns the required manager construction, run it at the very top of the `AppState` constructor before `this.intelligenceManager = new IntelligenceManager(...)`.
- Remove the later post-`AppState.getInstance()` first-call seeding block or change it to a debug assertion that calls `ModesManager.getInstance().getSeedState()` and never performs the first seed/backfill.
- Keep credentials loading order intact; do not move user secrets or LLM initialization into the mode initializer.
- Extract the app-ready startup sequence behind a small injectable seam such as `createAppReadyStartup({ modeInitializer, appStateFactory, ipcInitializer, logger })`. Production still calls the same startup flow from `app.whenReady()`, but tests assert call order by invoking this seam rather than scanning `main.ts` source text.

Modify `ModesManager`:

- Make `ensureSeeded({ strictStartup?: boolean })` delegate to `ModePresetService`.
- Cache seed state and expose `getSeedState()` for tests and diagnostics.
- In strict startup mode, do not swallow database/schema failures. In normal/lazy mode, return a failed status and let callers use runtime fallback snapshots.

Modify `IntelligenceEngine.loadTriggerConfig()`:

- Read `ModesManager.getActiveRuntimeSnapshot()` for trigger config and transcript policy.
- If snapshot resolution throws in a unit test or partial boot, use `ModeRuntimeAdapter` fallback plus `DEFAULT_TRIGGER_CONFIG`, and log a safe warning once.
- Do not read `SettingsManager.triggerConfigs` directly from the engine after this task; legacy trigger configs enter through backfill or adapter input only.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModeStartupInitialization.test.mjs electron/services/__tests__/IntelligenceEngineTriggerConfig.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `rg -n "ensureSeeded\\(\\);|triggerConfigs" electron/main.ts electron/IntelligenceEngine.ts`

Expected: no late first-call seeding in `main.ts`; no direct `SettingsManager.triggerConfigs` reads in `IntelligenceEngine.ts`.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/services/modes/ModeStartupInitializer.ts electron/main.ts electron/services/ModesManager.ts electron/IntelligenceEngine.ts electron/services/__tests__/ModeStartupInitialization.test.mjs electron/services/__tests__/IntelligenceEngineTriggerConfig.test.mjs
git commit -m "feat: initialize saved modes before intelligence startup"
```

## Task 3: Route Runtime Mode Reads Through the Adapter

**Files:**
- Modify: `electron/services/ModesManager.ts`
- Modify: `electron/services/modes/ModeRuntimeAdapter.ts`
- Modify: `electron/services/modes/ModeRuntimeRefreshCoordinator.ts`
- Modify: `electron/llm/modeProfiles.ts`
- Modify: `electron/llm/index.ts`
- Modify: `electron/MeetingPersistence.ts`
- Test: `electron/services/__tests__/ModesManager.test.mjs`
- Test: `electron/services/__tests__/ModePinnedInstructions.test.mjs`
- Test: `electron/services/__tests__/MeetingPersistenceModeSections.test.mjs` or extend the nearest existing MeetingPersistence summary test

- [ ] **Step 1: Identify or write the failing test**

Add tests:

```js
test('active mode system prompt suffix comes from saved mode settings', () => {
  installDb(makeDb({
    modes: [modeRow({
      id: 'dm-mode',
      template_type: 'dnd-dm-helper',
      name: 'Campaign DM',
      custom_context: 'Keep Strahd subtle.',
      is_active: 1,
      settings_json: JSON.stringify({
        ...validDmSettings,
        systemPrompt: `${SHARED_MODE_PREFIX_SHORT}\n<mode_definition>DM SAVED PROMPT SENTINEL</mode_definition>`
      })
    })]
  }));
  const suffix = ModesManager.getInstance().getActiveModeSystemPromptSuffix();
  assert.match(suffix, /DM SAVED PROMPT SENTINEL/);
});

test('active runtime snapshot exposes mode kind, compatibility template type, and routing profile', () => {
  const info = ModesManager.getInstance().getActiveRuntimeSnapshot();
  assert.equal(info.modeKind, 'dnd-dm-helper');
  assert.equal(info.templateType, 'dnd-dm-helper');
  assert.equal(info.name, 'Campaign DM');
  assert.equal(info.routingProfile.fallbackLiveAnswerType, 'dm_advice_answer');
});

test('meeting summary fallback reads saved note sections instead of template constants', () => {
  installDb(makeDb({
    modes: [modeRow({
      id: 'dm-mode',
      template_type: 'dnd-dm-helper',
      is_active: 1,
      settings_json: JSON.stringify(validDmSettings)
    })],
    noteSections: [
      { id: 'ns1', mode_id: 'dm-mode', title: 'Campaign continuity', description: 'Important lore continuity', sort_order: 0 }
    ]
  }));
  const sections = loadSummarySectionsForMode('dm-mode');
  assert.deepEqual(sections.map(s => s.title), ['Campaign continuity']);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesManager.test.mjs electron/services/__tests__/ModePinnedInstructions.test.mjs`

Expected: FAIL because `ModesManager` still uses static prompt/profile tables, has no runtime snapshot accessor, and `MeetingPersistence` still has a template-section fallback.

- [ ] **Step 3: Write minimal implementation**

In `ModesManager`:

- Add `getModeSettings(modeId): ModeSettings`.
- Add `getModeRuntimeSnapshot(modeId): ModeRuntimeSnapshot`.
- Add `getActiveRuntimeSnapshot(pinnedModeId?)`.
- Keep `getActiveModeSettings(pinnedModeId?)` as a compatibility wrapper that returns `snapshot.settings`.
- Change `createMode` to call `ModePresetService.createModeFromPreset` or clone default General preset.
- Change `ensureSeeded` to call preset seeding.
- Change `getActiveModeSystemPromptSuffix` to strip shared prefix from saved `settings.systemPrompt`.
- Change `getActiveModePinnedInstructions` to use saved settings `customContext` synchronized with legacy `mode.customContext`.
- Change `getActiveModeInfo` to derive from `getActiveRuntimeSnapshot()` and include `modeKind`, `routingProfile`, and `isCustom`.
- Keep `getActiveModeInfo().templateType` as a compatibility mirror supplied by `ModeKind.ts` for existing callers during this cutover, and update new mode-aware code to read `modeKind` first. This prevents screen understanding, memory, telemetry, and tests from breaking while runtime mode behavior moves to saved settings.
- Change `isPremiumKnowledgeInterceptAllowed` to read `snapshot.routingProfile.premiumKnowledgeInterceptAllowed`.
- Add `updateModeSettings(modeId, settings)` and reset/import wrappers that delegate to `ModePresetService.applyModeSettingsMutation()`, which synchronizes legacy mirror fields such as `custom_context`, `template_type`, `mode_kind`, and `settings_revision` transactionally. Invalidate runtime snapshot caches whenever the changed mode is active.
- Return structured mutation results from `updateMode`, `deleteMode`, `setActiveMode`, `updateModeSettings`, reset, import, and compatibility trigger updates: `{ activeModeChanged, activeModeDeleted, runtimeSettingsChanged, modeId }`. The IPC layer uses these results to call `ModeRuntimeRefreshCoordinator`; persistence methods should not import Electron `BrowserWindow` or renderer APIs.
- Use `ModeRuntimeRefreshCoordinator` after active settings updates; do not make callers know which live hooks need refresh.
- Keep `MODE_TEMPLATES` as a compatibility export backed by factory preset metadata until renderer is migrated.

In `ModeRuntimeRefreshCoordinator`:

- Implement `modeSwitched(modeId | null)`, `settingsChanged(modeId)`, `triggerConfigChanged(modeId)`, `dynamicActionsChanged(modeId)`, and `modeDeleted(modeId)`.
- On active settings/trigger/dynamic-action changes, call `intelligenceManager.reloadTriggerConfig()` and rebind `setDynamicActionContext()` with the active runtime snapshot's saved dynamic triggers.
- On active deletion/deactivation, call `intelligenceManager.clearSessionContext()` and `clearDynamicActionContext()` and emit the same renderer notifications that mode switch currently emits.
- Keep all methods no-op-safe for startup/tests where an intelligence manager or renderer window is unavailable.

In `modeProfiles.ts`:

- Keep `applyModeFallback` pure.
- Accept `activeMode.routingProfile` and use it instead of `MODE_CONTEXT_PROFILES[templateType]` when present.
- Treat unknown/missing profile as neutral fallback.

In `electron/llm/index.ts`:

- Stop exporting `MODE_CONTEXT_PROFILES`. Update tests to assert routing through saved `routingProfile` instead of table membership.

In `MeetingPersistence.ts`:

- Remove fallback reads from `TEMPLATE_NOTE_SECTIONS`.
- Ask `ModesManager`/`DatabaseManager` for saved `mode_note_sections` first.
- If a mode has zero saved note sections, use `mode.settings_json.summary.recommendedSections` as the fallback.
- If settings are invalid or missing, use the normalized factory fallback returned by `ModesManager.getModeRuntimeSnapshot(modeId)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesManager.test.mjs electron/services/__tests__/ModePinnedInstructions.test.mjs electron/services/__tests__/MeetingPersistenceModeSections.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Remove direct runtime references to `TEMPLATE_SYSTEM_PROMPTS` and `TEMPLATE_NOTE_SECTIONS` from `ModesManager`, except compatibility exports that read the factory catalog. Remove runtime references to `TEMPLATE_NOTE_SECTIONS` from `MeetingPersistence`.

Run: `rg -n "TEMPLATE_SYSTEM_PROMPTS|TEMPLATE_NOTE_SECTIONS|MODE_CONTEXT_PROFILES" electron/MeetingPersistence.ts electron/services/ModesManager.ts electron/llm`

Expected: no runtime use; only compatibility exports/tests/factory data if consciously retained and routed through adapter helpers.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/services/ModesManager.ts electron/services/modes/ModeRuntimeAdapter.ts electron/services/modes/ModeRuntimeRefreshCoordinator.ts electron/llm/modeProfiles.ts electron/llm/index.ts electron/MeetingPersistence.ts electron/services/__tests__/ModesManager.test.mjs electron/services/__tests__/ModePinnedInstructions.test.mjs electron/services/__tests__/MeetingPersistenceModeSections.test.mjs
git commit -m "feat: route active mode behavior through saved snapshots"
```

## Task 4: Apply Saved Transcript Policy and Trigger Configs in IntelligenceEngine

**Files:**
- Modify: `electron/IntelligenceEngine.ts`
- Modify: `electron/SessionTracker.ts`
- Modify: `electron/utils/preparedTranscriptContext.ts`
- Modify: `electron/services/modes/TranscriptPolicy.ts`
- Modify: `electron/ipcHandlers.ts`
- Test: `electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs`
- Test: `electron/llm/__tests__/TriggerGate.test.mjs`
- Test: `electron/intelligence/__tests__/DurableMemoryWiring.test.mjs` or a new focused durable prepared-context test

- [ ] **Step 1: Identify or write the failing test**

Add/extend tests that stub a mode with `transcriptPolicy.answerContextWindowSeconds = 420` and `transcriptPolicy.retrievalQueryWindowSeconds = 240`, then verify each generated-advice path uses the correct window:

```js
test('manual what-to-answer uses saved answer transcript window', async () => {
  const engine = makeEngineWithSessionSpy();
  engine.reloadTriggerConfig();
  await engine.runWhatShouldISay('What should happen next?', 0.9, undefined, { skipCooldown: true });
  assert.ok(session.preparedContextCalls.some(call => call.lastSeconds === 420 && call.kind === 'answer'));
  assert.ok(session.temporalContextCalls.includes(420));
});

test('auto trigger planning uses saved answer transcript window', async () => {
  const engine = makeEngineWithSessionSpy();
  engine.reloadTriggerConfig();
  await engine.handleSuggestionTrigger({ lastQuestion: 'The table goes quiet. What should I do?', confidence: 0.9 });
  assert.ok(session.preparedContextCalls.some(call => call.lastSeconds === 420 && call.kind === 'answer'));
});

test('reference retrieval query uses saved retrieval transcript window when query text is transcript-derived', async () => {
  const engine = makeEngineWithSessionSpy();
  await engine.runWhatShouldISay('', 0.9, undefined, { skipCooldown: true });
  assert.ok(modeRetriever.calls.some(call =>
    call.query.includes('last 240 seconds sentinel') &&
    call.transcript.includes('last 240 seconds sentinel') &&
    !call.query.includes('answer-only 420 seconds sentinel')
  ));
});

test('answer context and retrieval query context can intentionally differ', async () => {
  const session = makeSessionWithDurableWindows({
    answerOnlyTurn: { secondsAgo: 390, text: 'answer-only 420 seconds sentinel' },
    retrievalTurn: { secondsAgo: 210, text: 'last 240 seconds sentinel' },
  });
  const engine = makeEngineWithSessionSpy({ session, answerContextWindowSeconds: 420, retrievalQueryWindowSeconds: 240 });
  await engine.runWhatShouldISay('', 0.9, undefined, { skipCooldown: true });
  assert.match(whatToAnswerLLM.lastCleanedTranscript, /answer-only 420 seconds sentinel/);
  assert.doesNotMatch(modeRetriever.calls.at(-1).query, /answer-only 420 seconds sentinel/);
  assert.match(modeRetriever.calls.at(-1).query, /last 240 seconds sentinel/);
});

test('fast gate keeps its separate saved transcript window', async () => {
  const engine = makeEngineWithSessionSpy({ fastGateWindowSeconds: 45 });
  await engine.handleSuggestionTrigger({ lastQuestion: 'Should I help?', confidence: 0.9 });
  assert.ok(fastGate.calls.some(call => call.transcriptWindowSeconds === 45));
});

test('advice transcript window can exceed current session retention without lying to the UI', async () => {
  const session = makeSessionWithRetentionSpy({ retainedSeconds: 120 });
  const engine = makeEngineWithSessionSpy({ session, answerContextWindowSeconds: 420 });
  await engine.runWhatShouldISay('What happened earlier in the scene?', 0.9, undefined, { skipCooldown: true });
  assert.ok(session.getPreparedContextCalls.some(call => call.lastSeconds === 420 && call.source === 'durable'));
});

test('prepared advice context uses durable transcript when requested window exceeds rolling retention', () => {
  const session = makeSessionWithRollingRetention({
    rollingSeconds: 120,
    durableTurns: [
      { role: 'interviewer', text: 'Ancient clue from seven minutes ago', timestamp: Date.now() - 420_000 },
      { role: 'interviewer', text: 'Current chapel question', timestamp: Date.now() - 1_000 },
    ],
  });
  const context = buildPreparedTranscriptContext(session, 420);
  assert.match(context, /Ancient clue/);
  assert.match(context, /Current chapel question/);
});
```

Keep existing manual cooldown tests intact.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs`

Expected: FAIL because WTA still hard-codes 180 seconds in key paths and does not expose separate answer/retrieval/gate policy accessors.

- [ ] **Step 3: Write minimal implementation**

In `IntelligenceEngine`:

- Replace `loadTriggerConfig` internals:

```ts
const snapshot = ModesManager.getInstance().getActiveRuntimeSnapshot();
this.triggerConfig = snapshot.triggerConfig ?? DEFAULT_TRIGGER_CONFIG;
this.transcriptPolicy = snapshot.transcriptPolicy;
```

- Add helpers:

```ts
private getAnswerTranscriptWindowSeconds(): number {
  return this.transcriptPolicy.answerContextWindowSeconds;
}

private getRetrievalQueryWindowSeconds(): number {
  return this.transcriptPolicy.retrievalQueryWindowSeconds;
}

private getFastGateTranscriptWindowSeconds(): number {
  return this.transcriptPolicy.fastGateWindowSeconds;
}
```

- Add a helper that prepares both transcript surfaces before calling `WhatToAnswerLLM`:

```ts
private buildAdviceTranscriptContexts(): {
  answerTranscript: string;
  answerItems: ContextItem[];
  retrievalQueryTranscript: string;
  retrievalItems: ContextItem[];
} {
  const answerSeconds = this.getAnswerTranscriptWindowSeconds();
  const retrievalSeconds = this.getRetrievalQueryWindowSeconds();
  return buildModeTranscriptContexts(this.session, { answerSeconds, retrievalSeconds });
}
```

- `buildModeTranscriptContexts()` must use `getDurableContext(lastSeconds)` when the requested window exceeds rolling retention, merge the latest interim interviewer turn without duplicating a finalized turn, and return separate strings for answer context and retrieval query context.
- Replace WTA/generated-advice `180` constants used for:
  - `planSuggestionTrigger()` context loading and transcript preparation.
  - `this.session.getContext(180)`
  - `buildTemporalContext(..., 180)`
  - `this.session.getFormattedContext(180)` fallback path
  - `buildRetrievedActiveModeContextBlockHybrid(... preparedTranscript ...)` transcript/query window dependencies where applicable
  - live transcript brain `getCurrentQuestion(180)`
- Add a durable prepared-context path before exposing `answerContextWindowSeconds > 120` in the UI:
  - Keep `SessionTracker.getContext()` as the rolling 120-second hot buffer.
  - Use `SessionTracker.getDurableContext(lastSeconds)` for advice windows above the rolling retention limit.
  - Extend `getContextWithInterim(lastSeconds)` or add `getPreparedContextItems(lastSeconds)` so `buildPreparedTranscriptContext()` can include durable finalized turns plus the latest interim interviewer turn without duplicating the last finalized turn.
  - Add a small test helper or metadata marker so tests can prove which source was used; do not expose this metadata to providers.
- The "Advice considers last N minutes" control must not claim a longer window than generated advice can actually read. If durable context cannot be used in a path, clamp the UI/server value to the proven readable window and surface that clamp in returned settings.
- Build an inventory comment or test fixture for every remaining transcript window in `IntelligenceEngine`; retained constants must be recap/follow-up/session-retention paths that do not control the user's "Advice considers last N minutes" setting.
- Pass `retrievalQueryTranscript` into all mode-reference retrieval calls. Do not pass `answerTranscript` or `cleanedTranscript` as the retrieval query when `retrievalQueryWindowSeconds` differs from `answerContextWindowSeconds`.
- Extend `WhatToAnswerLLM.generateStream()` with a small trailing options object or request-snapshot field rather than another positional string if possible:

```ts
requestSnapshot?: WhatToAnswerRequestSnapshot & {
  transcriptPolicy?: TranscriptPolicy;
  modeRetrievalQueryTranscript?: string;
}
```

  `generateStream()` uses `modeRetrievalQueryTranscript ?? cleanedTranscript` for `buildRetrievedActiveModeContextBlock*()` so existing tests/callers remain compatible.
- Keep `triggerCooldown` reading from the saved `bigModel.cooldown` getter; verify no separate stale cooldown cache remains.
- Preserve `shouldThrottleTrigger` behavior exactly for manual skip and speculative bypass.

In `ipcHandlers.ts`:

- Make `trigger:get-config` return `ModesManager.getModeSettings(modeId).triggerConfig`.
- Make `trigger:set-config` validate/clamp, update both the compatibility trigger config and `transcriptPolicy` mirrors, then save into `mode.settings_json`.
- After saving trigger config for the active mode, call `ModeRuntimeRefreshCoordinator.triggerConfigChanged(modeId)` instead of hand-calling only one runtime hook.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Search for hard-coded generated-advice transcript windows:

Run: `rg -n "getContext\\(180\\)|getFormattedContext\\(180\\)|buildTemporalContext\\([^\\n]+180|CurrentQuestion\\(180\\)" electron/IntelligenceEngine.ts`

Expected: no remaining WTA/generated-advice hard-coded 180s; unrelated legacy windows must be named in tests or comments as non-advice paths.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/IntelligenceEngine.ts electron/SessionTracker.ts electron/utils/preparedTranscriptContext.ts electron/services/modes/TranscriptPolicy.ts electron/ipcHandlers.ts electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs electron/intelligence/__tests__/DurableMemoryWiring.test.mjs
git commit -m "feat: honor saved transcript policy"
```

## Task 5: Move Dynamic Action Triggers to Saved Mode Settings

**Files:**
- Modify: `electron/services/dynamic-actions/DynamicActionDetector.ts`
- Modify: `electron/services/dynamic-actions/DynamicActionEngine.ts`
- Create: `electron/services/dynamic-actions/DynamicActionPatternCompiler.ts`
- Modify: `electron/IntelligenceEngine.ts`
- Modify: `electron/ipcHandlers.ts`
- Test: `electron/services/__tests__/DynamicActionEngine.test.mjs`
- Test: `electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs`
- Test: `electron/services/__tests__/DynamicActionPatternCompiler.test.mjs`
- Test: `electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add tests:

```js
test('dynamic action engine detects saved custom trigger patterns', async () => {
  const trigger = {
    id: 'dm_hidden_clue',
    enabled: true,
    type: 'dm_hidden_clue',
    label: 'Offer hidden clue',
    patterns: [{ kind: 'phrase', value: 'investigate the altar' }],
    priority: 0.91,
    promptInstruction: 'Give the DM a subtle clue tied to campaign notes.'
  };
  const engine = new DynamicActionEngine();
  engine.setModeTriggers([trigger]);
  const actions = engine.detectActions({
    transcript: 'I want to investigate the altar for markings.',
    modeTemplateType: 'dnd-dm-helper',
    modeId: 'dm-mode',
    sessionId: 's1'
  });
  assert.equal(actions[0].promptInstruction, trigger.promptInstruction);
});

test('saved pattern compiler preserves current factory trigger behavior', async () => {
  const { compileSavedDynamicActionTriggers } = await importCompiled('services/dynamic-actions/DynamicActionPatternCompiler.js');
  const parityCases = [
    ['sales', factorySalesPreset, 'The price is too high.'],
    ['team_meeting', factoryTeamMeetPreset, 'Who owns this by Friday?'],
    ['interview', factoryLookingForWorkPreset, 'Tell me about yourself.'],
    ['technical_interview', factoryTechnicalInterviewPreset, 'Can you solve this in O(n)?'],
    ['lecture', factoryLecturePreset, 'Can you explain the theorem?'],
  ];

  for (const [legacyPackId, preset, transcript] of parityCases) {
    const legacy = detectWithLegacyModeTriggers(legacyPackId, transcript);
    const saved = detectWithCompiledTriggers(
      compileSavedDynamicActionTriggers(preset.settings.dynamicActions.triggers),
      transcript
    );
    assert.equal(saved[0]?.type, legacy[0]?.type, `${legacyPackId} should preserve trigger type`);
  }
});

test('production mode ids no longer miss legacy dynamic-action packs', async () => {
  const engine = new DynamicActionEngine();
  engine.setModeTriggers(factoryTeamMeetPreset.settings.dynamicActions.triggers);
  const teamActions = engine.detectActions({
    transcript: 'Who owns this and by when?',
    modeTemplateType: 'team-meet',
    modeId: 'mode_team',
    sessionId: 'session_team',
  });
  assert.ok(teamActions.some(action => action.type === 'owner_deadline_check'));

  engine.setModeTriggers(factoryTechnicalInterviewPreset.settings.dynamicActions.triggers);
  const techActions = engine.detectActions({
    transcript: 'What is the time complexity?',
    modeTemplateType: 'technical-interview',
    modeId: 'mode_tech',
    sessionId: 'session_tech',
  });
  assert.ok(techActions.some(action => action.type === 'complexity_analysis'));
});

test('invalid saved regex is skipped without crashing detection', async () => {
  const trigger = { ...validDmTrigger, patterns: [{ kind: 'regex', value: '[invalid' }] };
  const compiled = compileSavedDynamicActionTriggers([trigger]);
  assert.deepEqual(detectWithCompiledTriggers(compiled, 'anything'), []);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/DynamicActionPatternCompiler.test.mjs electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs`

Expected: FAIL because engine still reads static `MODE_TRIGGERS` and there is no saved-pattern compiler.

- [ ] **Step 3: Write minimal implementation**

In `DynamicActionPatternCompiler.ts`:

- Convert saved patterns into RegExp safely.
- Phrase pattern matching should escape user text and match case-insensitively.
- Regex pattern matching should catch invalid regex and skip the pattern.
- Only enabled triggers are considered.
- Clamp pattern count, regex length, priority, answer-style max words, and prompt-instruction length before compile.
- Export `compileSavedDynamicActionTriggers` and a pure detection helper used by tests.

In `DynamicActionDetector`:

- Accept compiled trigger definitions from `DynamicActionPatternCompiler`.
- Keep legacy static trigger detection available only in tests/factory comparison until parity is proven.
- Stop looking up trigger packs by `modeTemplateType` in runtime detection. `modeTemplateType` remains payload metadata only; the detector receives the already-compiled active trigger list.
- Add a temporary compatibility helper in tests/factory conversion that maps `team-meet` -> `team_meeting`, `technical-interview` -> `technical_interview`, and `looking-for-work` -> `interview` only for proving legacy parity. Do not use that mapping on the live path after saved triggers are bound.

In `DynamicActionEngine`:

- Add `setModeTriggers(triggers: ModeDynamicActionTrigger[])`.
- Store normalized triggers in the detector.
- Keep `modeTemplateType` in `DynamicAction` payload for compatibility, but detection is based on saved triggers.

In `IntelligenceEngine.setDynamicActionContext`:

- Accept either explicit `dynamicActionTriggers` from the refresh coordinator/IPC binding or fetch the active runtime snapshot by `modeId`.
- Pass `snapshot.settings.dynamicActions.enabled ? snapshot.settings.dynamicActions.triggers : []` to the engine.
- Preserve the existing behavior where changing `sessionId` clears the per-session action store, but do not clear the store merely because settings changed for the same session unless trigger ids changed. Add a test for both cases.

In `ipcHandlers.ts`:

- On mode switch and active-mode settings refresh, pass saved dynamic action triggers when rebinding dynamic action context.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/DynamicActionPatternCompiler.test.mjs electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Remove exported `MODE_TRIGGERS` from runtime use only after the compiler parity test passes. If tests still need factory triggers, import them from `factoryModePresets.ts`.

Run: `rg -n "MODE_TRIGGERS|SALES_TRIGGERS|TECHNICAL_TRIGGERS|LECTURE_TRIGGERS" electron src tests`

Expected: only factory preset definitions and tests remain.

- [ ] **Step 6: Commit**

```bash
git add electron/services/dynamic-actions/DynamicActionPatternCompiler.ts electron/services/dynamic-actions/DynamicActionDetector.ts electron/services/dynamic-actions/DynamicActionEngine.ts electron/IntelligenceEngine.ts electron/ipcHandlers.ts electron/services/__tests__/DynamicActionPatternCompiler.test.mjs electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs
git commit -m "feat: save dynamic action triggers per mode"
```

## Task 6: Wire DM Helper Prompt, Documents, and Routing into Advice Generation

**Files:**
- Modify: `electron/llm/WhatToAnswerLLM.ts`
- Modify: `electron/LLMHelper.ts`
- Modify: `electron/llm/AnswerPlanner.ts`
- Modify: `electron/llm/streamContextPolicy.ts`
- Modify: `electron/llm/customContextClassifier.ts`
- Modify: `electron/llm/modeProfiles.ts`
- Modify: `electron/llm/ProfileIntelligenceRouter.ts`
- Modify: `electron/intelligence/ContextRouter.ts`
- Modify: `electron/intelligence/PromptAssemblerV2.ts`
- Modify: `electron/intelligence/LiveMomentRouter.ts`
- Modify: `electron/services/ModesManager.ts`
- Test: `electron/services/__tests__/DmHelperMode.test.mjs`
- Test: `electron/services/__tests__/ModeContextRetriever.test.mjs`
- Test: `electron/llm/__tests__/suggestionPromptAssembly.test.mjs`
- Test: `electron/llm/__tests__/StreamContextPolicy.test.mjs`
- Test: `electron/llm/__tests__/CustomContextClassifier.test.mjs`
- Test: `electron/intelligence/__tests__/DmHelperRouting.test.mjs`
- Test: `electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add tests that first prove the pure routing/prompt contract before any UI or preset wiring:

```js
test('dm advice contract forbids candidate context and requires DM context layers', () => {
  const contract = getAnswerTypeContract('dm_advice_answer');
  assert.ok(contract.requiredContextLayers.includes('live_transcript'));
  assert.ok(contract.requiredContextLayers.includes('custom_context'));
  assert.ok(contract.requiredContextLayers.includes('reference_files'));
  assert.ok(contract.requiredContextLayers.includes('active_mode'));
  assert.ok(contract.forbiddenContextLayers.includes('resume'));
  assert.ok(contract.forbiddenContextLayers.includes('jd'));
  assert.equal(contract.profileContextPolicy, 'forbidden');
});

test('dm helper advice includes saved prompt and retrieved campaign document context', async () => {
  const packet = await buildWhatToAnswerPromptForMode({
    modeKind: 'dnd-dm-helper',
    systemPrompt: 'DM SAVED PROMPT SENTINEL',
    customContext: 'The party is in Barovia. Do not reveal Strahd is watching from the balcony until the chapel bell rings.',
    referenceFiles: [{ fileName: 'campaign.md', content: 'Ireena knows the hidden chapel password: dawnflower.' }],
    transcript: 'Player: I search the chapel door for an inscription.'
  });

  assert.match(packet.systemPrompt, /DM SAVED PROMPT SENTINEL/);
  assert.match(packet.userContent, /Barovia/);
  assert.match(packet.userContent, /Do not reveal Strahd/);
  assert.match(packet.userContent, /dawnflower/);
  assert.doesNotMatch(packet.userContent, /resume|candidate/i);
});

test('dm advice keeps campaign-secret real-time prompt while candidate answers still gate it', () => {
  const classified = classifyCustomContext(
    'Do not reveal the villain is the count until the bell rings.\n\nKeep NPC dialogue terse.'
  );
  const dmSelection = selectCustomContextForAnswer(classified, 'dm_advice_answer');
  assert.match(dmSelection.included.map(c => c.text).join('\n'), /Do not reveal the villain/);
  assert.match(dmSelection.included.map(c => c.text).join('\n'), /Keep NPC dialogue terse/);

  const codingSelection = selectCustomContextForAnswer(classified, 'coding_question_answer');
  assert.equal(codingSelection.included.length, 0);
});

test('dm helper routes ambiguous turns to dm_advice_answer with safe context layers', async () => {
  const plan = planAnswer({
    question: 'The player asks about the chapel door inscription.',
    source: 'what_to_answer',
    activeMode: {
      id: 'dm-mode',
      templateType: 'dnd-dm-helper',
      modeKind: 'dnd-dm-helper',
      name: 'Campaign DM',
      routingProfile: {
        fallbackLiveAnswerType: 'dm_advice_answer',
        fallbackManualAnswerType: 'dm_advice_answer',
        premiumKnowledgeInterceptAllowed: false
      }
    }
  });
  assert.equal(plan.answerType, 'dm_advice_answer');
  assert.ok(plan.requiredContextLayers.includes('reference_files'));
  assert.ok(plan.requiredContextLayers.includes('custom_context'));
  assert.ok(plan.forbiddenContextLayers.includes('resume'));
  assert.ok(plan.forbiddenContextLayers.includes('jd'));
});

test('dm helper is recognized by pure routing and v2 prompt contracts', () => {
  const decision = routeContext({
    userQuery: 'The player asks about the chapel inscription.',
    source: 'what_to_answer',
    mode: 'dnd-dm-helper',
    hasLiveTranscript: true,
    referenceFilesAvailable: true,
    profileAvailable: true,
    jdAvailable: true
  });

  assert.equal(decision.answerType, 'dm_advice_answer');
  assert.equal(decision.answerContract, 'dm_advice');
  assert.equal(decision.useProfileTree, false);
  assert.equal(decision.useReferenceFiles, true);

  const contract = toPromptContextContract(fuseContext([
    { source: 'mode_instructions', content: 'DM SAVED PROMPT SENTINEL' },
    { source: 'reference_files', content: 'campaign secret: dawnflower' },
    { source: 'live_transcript_current', content: 'Player searches the chapel door.' }
  ]));
  const packet = assemblePromptV2({ contract, answerContract: 'dm_advice', mode: 'dnd-dm-helper', query: 'chapel inscription' });
  assert.match(packet.contractInstruction, /Dungeon Master|DM/i);
  assert.doesNotMatch(packet.contractInstruction, /candidate|resume|JD/i);
});

test('manual chat keeps active DM mode prompt and documents for dm_advice_answer', async () => {
  const route = {
    answerType: 'dm_advice_answer',
    requiredContextLayers: ['live_transcript', 'custom_context', 'reference_files', 'active_mode'],
    forbiddenContextLayers: ['resume', 'jd', 'negotiation'],
  };
  const helper = makeLLMHelperStreamStub({
    modesManager: {
      getActiveModeSystemPromptSuffix: () => '<mode_definition>DM SAVED PROMPT SENTINEL</mode_definition>',
      getActiveModePinnedInstructions: () => 'Keep Strahd subtle.',
      buildRetrievedActiveModeContextBlock: (_query, _transcript, _budget, answerType, excludeCustomContext) => {
        assert.equal(answerType, 'dm_advice_answer');
        assert.equal(excludeCustomContext, true);
        return '<mode_reference_files>campaign secret: dawnflower</mode_reference_files>';
      },
    },
  });

  const packet = await captureManualStreamPacket(helper, {
    message: 'What should I do with the chapel inscription?',
    systemPromptOverride: CHAT_MODE_PROMPT,
    route,
  });

  assert.match(packet.systemPrompt, /DM SAVED PROMPT SENTINEL/);
  assert.match(packet.systemPrompt, /Keep Strahd subtle/);
  assert.match(packet.userContent, /dawnflower/);
  assert.doesNotMatch(packet.userContent, /resume|candidate/i);
});

test('legacy generateSuggestion scopes mode retrieval through active saved routing profile', async () => {
  const calls = [];
  const helper = makeLLMHelperSuggestionStub({
    modesManager: {
      getActiveRuntimeSnapshot: () => ({
        routingProfile: { fallbackLiveAnswerType: 'dm_advice_answer' },
      }),
      getActiveModeSystemPromptSuffix: () => '<mode_definition>DM SAVED PROMPT SENTINEL</mode_definition>',
      buildRetrievedActiveModeContextBlock: (_lastQuestion, _context, _budget, answerType) => {
        calls.push(answerType);
        return '<mode_reference_files>chapel password: dawnflower</mode_reference_files>';
      },
    },
  });

  await helper.generateSuggestion('Player searches the chapel door.', 'What inscription is here?');
  assert.deepEqual(calls, ['dm_advice_answer']);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/llm/__tests__/StreamContextPolicy.test.mjs electron/llm/__tests__/CustomContextClassifier.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: FAIL because no D&D mode exists, `dm_advice_answer` has no contract, prompt/routing assembly does not know it, active-mode campaign-secret custom context is still filtered like unrelated sensitive profile context, and `LLMHelper` still skips active-mode injection for `CHAT_MODE_PROMPT` unless the answer type is in its old mode-scoped whitelist.

- [ ] **Step 3: Write minimal implementation**

Ensure:

- Add the DM contract and pure-router behavior before changing mode creation or renderer code.
- D&D mode uses saved `systemPrompt` through `getActiveModeSystemPromptSuffix`.
- D&D `customContext` is pinned through `getActiveModePinnedInstructions`.
- Campaign documents are retrieved through `buildRetrievedActiveModeContextBlockHybrid`.
- Add `dm_advice_answer` to `AnswerType`.
- Add a DM-facing response template. It should produce concise advice for the Dungeon Master, not player-facing narration unless explicitly requested.
- Make the D&D preset routing profile use `dm_advice_answer` for both live and manual fallthroughs.
- Required layers: `live_transcript`, `custom_context`, `reference_files`, `active_mode`.
- Forbidden layers: `resume`, `jd`, `negotiation`.
- Profile context policy: `forbidden`.
- Voice: neutral assistant explanation / DM-facing advice.
- Answer planner does not route DM questions to interview/profile/candidate answer types due to stray words like "character", "background", "campaign", or "challenge".
- Update `customContextClassifier.ts` so `dm_advice_answer` is allowed to receive active-mode custom context, including chunks tagged sensitive by words like "secret", "confidential", or "do not reveal". This is not permission to inject resume, JD, negotiation, or global profile context into DM answers; those layers stay forbidden by the answer contract and stream route policy. Keep coding, identity, and candidate/profile answer tests proving sensitive custom context remains excluded.
- Extend `StreamRouteOptions` in `streamContextPolicy.ts` with `requiredContextLayers?: ContextLayer[]` and export a pure `modeInjectionRequiredByRoute(route)` helper.
  - It returns true when `requiredContextLayers` includes `active_mode`, `custom_context`, or `reference_files`.
  - It also returns true for compatibility answer types that were previously hard-coded as mode-scoped (`sales_answer`, `product_candidate_mix_answer`, `lecture_answer`) and for `dm_advice_answer`.
  - Existing callers that pass no route options keep legacy behavior.
- In `LLMHelper._streamChatInner`, replace the local `isModeScopedAnswer` whitelist with `modeInjectionRequiredByRoute(routeOptions)`. A manual DM advice stream using `CHAT_MODE_PROMPT` must append the saved mode prompt, pinned real-time prompt, and reference-file context even though the system prompt is a universal override.
- When manual chat and WTA callers pass an `AnswerPlan` into `streamChat` / `generateStream`, include both `requiredContextLayers` and `forbiddenContextLayers` in the route options so the injection policy is derived from the answer contract, not a second hard-coded list.
- In `LLMHelper.generateSuggestion`, resolve the active runtime snapshot and scope `buildRetrievedActiveModeContextBlock(...)` with `snapshot.routingProfile.fallbackLiveAnswerType ?? 'general_meeting_answer'`. This keeps the legacy suggestion IPC compatible while allowing DM Helper suggestions to use `dm_advice_answer` routing and campaign documents.
- Do not reuse `general_meeting_answer` for DM Helper fallthrough; use it only for explicit generic meeting/recap asks outside DM mode.
- Update `ModeTemplateType` / mode normalization in `modeProfiles.ts`, `ProfileIntelligenceRouter.ts`, and `ContextRouter.ts` to accept `dnd-dm-helper` and `custom`, preferably by reading `activeMode.modeKind` when available and falling back to `templateType`. Unknown custom/user modes should normalize to neutral saved routing, not throw and not force candidate/profile behavior.
- Add `dm_advice` to `ContextRouter.AnswerContract` and `PromptAssemblerV2.CONTRACT_INSTRUCTIONS`.
- Update `LiveMomentRouter.actionForAnswerType()` so `dm_advice_answer` does not fall into generic direct-answer telemetry; it should produce a DM advice/help classification and keep the required context-layer hints.
- Ensure the PromptAssemblerV2 shadow path in `WhatToAnswerLLM.ts` chooses `dm_advice` for `dm_advice_answer`, not the current coding/interview fallback split.
- If a pure router cannot support `dm_advice_answer` without a broad rewrite, do not silently route DM Helper to interview/general paths. Add a localized `mode_advice_answer` contract with the same required/forbidden context rules, update the D&D preset to use it, and keep the tests above asserting DM prompt + reference documents + no candidate/resume/JD context. Document the substitution in the task commit message.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/llm/__tests__/StreamContextPolicy.test.mjs electron/llm/__tests__/CustomContextClassifier.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run mode-related tests:

Run: `npm run build:electron && node --test electron/services/__tests__/Mode*.test.mjs electron/services/__tests__/DmHelperMode.test.mjs electron/llm/__tests__/modePrompts.test.mjs electron/llm/__tests__/ContextLeakGuards.test.mjs electron/llm/__tests__/StreamContextPolicy.test.mjs electron/llm/__tests__/CustomContextClassifier.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/LLMHelper.ts electron/llm/WhatToAnswerLLM.ts electron/llm/AnswerPlanner.ts electron/llm/streamContextPolicy.ts electron/llm/customContextClassifier.ts electron/llm/modeProfiles.ts electron/llm/ProfileIntelligenceRouter.ts electron/intelligence/ContextRouter.ts electron/intelligence/PromptAssemblerV2.ts electron/intelligence/LiveMomentRouter.ts electron/services/ModesManager.ts electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/llm/__tests__/StreamContextPolicy.test.mjs electron/llm/__tests__/CustomContextClassifier.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs
git commit -m "feat: add dungeon master helper mode"
```

## Task 7: Add Preset and Saved Settings IPC

**Files:**
- Create: `electron/ipc/modesIpc.ts`
- Modify: `electron/ipcHandlers.ts`
- Modify: `electron/preload.ts`
- Modify: `src/types/electron.d.ts`
- Test: `electron/services/__tests__/SkillsIpcWiring.test.mjs` or extend it for preload parity
- Test: `electron/services/__tests__/ModesPresetIpc.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add IPC bridge tests that prove the production handlers can be installed into a fake IPC registry and delegate to `ModesManager`/`ModePresetService`. Do not stop at a test that only checks `ipcHandlers.ts` contains channel-name strings.

```js
test('mode preset IPC delegates to saved settings services', async () => {
  const calls = [];
  const fakeModesManager = {
    getPresetLibrary: () => [{ id: 'dnd-dm-helper', name: 'D&D DM Helper' }],
    createModeFromPreset: (input) => { calls.push(['create', input]); return { id: 'mode_dm', name: input.name }; },
    getModeSettings: (modeId) => ({ modeKind: 'dnd-dm-helper', systemPrompt: 'prompt', triggerConfig: validTriggerConfig }),
    updateModeSettings: (modeId, settings) => { calls.push(['update', modeId, settings.modeKind]); return { success: true }; },
    resetModeToPreset: (modeId, scope) => { calls.push(['reset', modeId, scope]); return { success: true }; },
    exportMode: (modeId) => ({
      version: 1,
      mode: { id: modeId },
      settings: validDmSettings,
      referenceFilesIncluded: false,
      referenceFiles: [{ fileName: 'barovia-notes.md', byteLength: 1234 }],
    }),
    importMode: (payload) => { calls.push(['import', payload.mode?.name]); return { id: 'mode_imported' }; }
  };

  const ipc = await installIpcHandlersWithFakes({ modesManager: fakeModesManager });

  assert.deepEqual(await ipc.invoke('modes:get-presets'), [{ id: 'dnd-dm-helper', name: 'D&D DM Helper' }]);
  assert.equal((await ipc.invoke('modes:create-from-preset', { presetId: 'dnd-dm-helper', name: 'Curse of Strahd' })).mode.id, 'mode_dm');
  assert.equal((await ipc.invoke('modes:get-settings', 'mode_dm')).settings.modeKind, 'dnd-dm-helper');
  assert.equal((await ipc.invoke('modes:update-settings', 'mode_dm', validDmSettings)).success, true);
  assert.equal((await ipc.invoke('modes:reset-to-preset', 'mode_dm', 'triggers')).success, true);
  assert.equal((await ipc.invoke('modes:export', 'mode_dm')).settings.modeKind, 'dnd-dm-helper');
  assert.equal((await ipc.invoke('modes:import', { mode: { name: 'Imported DM' }, settings: validDmSettings })).mode.id, 'mode_imported');

  assert.deepEqual(calls.map(c => c[0]), ['create', 'update', 'reset', 'import']);
});

test('mode export is metadata/settings only and never embeds uploaded document contents', async () => {
  const fakeModesManager = {
    exportMode: () => ({
      version: 1,
      mode: { id: 'mode_dm', name: 'Curse of Strahd' },
      settings: validDmSettings,
      referenceFilesIncluded: false,
      referenceFiles: [{ fileName: 'barovia-notes.md', byteLength: 1234, createdAt: '2026-07-02T00:00:00.000Z' }],
    }),
  };
  const ipc = await installIpcHandlersWithFakes({ modesManager: fakeModesManager });
  const exported = await ipc.invoke('modes:export', 'mode_dm');
  assert.equal(exported.referenceFilesIncluded, false);
  assert.equal(exported.referenceFiles[0].fileName, 'barovia-notes.md');
  assert.equal(JSON.stringify(exported).includes('raw campaign secret'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(exported.referenceFiles[0], 'content'), false);
});

test('legacy modes metadata IPC refreshes active runtime state', async () => {
  const calls = [];
  const fakeModesManager = {
    getActiveMode: () => ({ id: 'mode_dm', name: 'Old name', templateType: 'dnd-dm-helper' }),
    getModeSettings: () => validDmSettings,
    updateMode: (id, updates) => calls.push(['update-mode', id, updates.name]),
    deleteMode: (id) => calls.push(['delete-mode', id]),
  };
  const fakeRefreshCoordinator = {
    settingsChanged: (id) => calls.push(['settings-refresh', id]),
    modeDeleted: (id) => calls.push(['mode-deleted', id]),
  };
  const fakeWindows = captureWebContentsSends();
  const ipc = await installIpcHandlersWithFakes({
    modesManager: fakeModesManager,
    refreshCoordinator: fakeRefreshCoordinator,
    browserWindows: fakeWindows,
  });

  assert.equal((await ipc.invoke('modes:update', 'mode_dm', { name: 'New name' })).success, true);
  assert.equal((await ipc.invoke('modes:delete', 'mode_dm')).success, true);
  assert.deepEqual(calls.map(c => c[0]), ['update-mode', 'settings-refresh', 'delete-mode', 'mode-deleted']);
  assert.ok(fakeWindows.sent.some(event => event.channel === 'mode-settings-changed'));
  assert.ok(fakeWindows.sent.some(event => event.channel === 'mode-changed'));
});

test('mode preset IPC rejects oversized import payloads before service delegation', async () => {
  const fakeModesManager = { importMode: () => { throw new Error('should not delegate'); } };
  const ipc = await installIpcHandlersWithFakes({ modesManager: fakeModesManager });
  const result = await ipc.invoke('modes:import', { mode: { name: 'Huge' }, settings: validDmSettings, filler: 'x'.repeat(600 * 1024) });
  assert.equal(result.success, false);
  assert.match(result.error, /too large/i);
});

test('active mode settings writes refresh live trigger and dynamic-action runtime state', async () => {
  const calls = [];
  const fakeModesManager = {
    getActiveMode: () => ({ id: 'mode_dm', name: 'Campaign DM', templateType: 'dnd-dm-helper' }),
    getModeSettings: () => ({ ...validDmSettings, dynamicActions: { enabled: true, triggers: [validDmTrigger] } }),
    updateModeSettings: (modeId, settings) => {
      calls.push(['settings', modeId, settings.triggerConfig.bigModel.transcriptWindow]);
      return { activeModeChanged: true };
    },
  };
  const fakeIntelligenceManager = {
    reloadTriggerConfig: () => calls.push(['reload-trigger']),
    setDynamicActionContext: (ctx) => calls.push(['dynamic-context', ctx.modeId, ctx.modeTemplateType]),
  };
  const fakeRefreshCoordinator = {
    settingsChanged: (modeId) => {
      calls.push(['settings-refresh', modeId]);
      fakeIntelligenceManager.reloadTriggerConfig();
      fakeIntelligenceManager.setDynamicActionContext({ modeId, modeTemplateType: 'dnd-dm-helper' });
    },
  };
  const fakeWindows = captureWebContentsSends();
  const ipc = await installIpcHandlersWithFakes({
    modesManager: fakeModesManager,
    refreshCoordinator: fakeRefreshCoordinator,
    intelligenceManager: fakeIntelligenceManager,
    browserWindows: fakeWindows,
  });

  const result = await ipc.invoke('modes:update-settings', 'mode_dm', {
    ...validDmSettings,
    transcriptPolicy: { fastGateWindowSeconds: 45, answerContextWindowSeconds: 420, retrievalQueryWindowSeconds: 240 },
    triggerConfig: { ...validTriggerConfig, bigModel: { transcriptWindow: 420, cooldown: 9000 } },
  });

  assert.equal(result.success, true);
  assert.deepEqual(calls.map(c => c[0]), ['settings', 'settings-refresh', 'reload-trigger', 'dynamic-context']);
  assert.ok(fakeWindows.sent.some(event => event.channel === 'mode-settings-changed' && event.payload.modeId === 'mode_dm'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesPresetIpc.test.mjs`

Expected: FAIL because channels and delegation seams do not exist.

- [ ] **Step 3: Write minimal implementation**

Create `electron/ipc/modesIpc.ts`:

- Export `registerModeIpcHandlers({ ipc, appState, deps })`.
- `ipc` is a tiny adapter with `handle`, `removeHandler`, `on`, and `removeAllListeners`; production passes Electron `ipcMain`, tests pass a fake registry with `invoke(channel, ...args)`.
- `deps` includes `modesManager`, `refreshCoordinator`, `settingsManager`, `browserWindows`, `dialog`, `fs`, `path`, and `isProOrTrialActive`. Provide `createDefaultModeIpcDeps(appState)` for production so `ipcHandlers.ts` remains a thin wrapper.
- Move the existing mode/reference-file/note-section/trigger handler bodies into this module in the same task, preserving current behavior before adding new channels. This is the registration seam required before new IPC can be covered with real handler tests.

Add IPC:

- `modes:get-presets`
- `modes:create-from-preset`
- `modes:get-settings`
- `modes:update-settings`
- `modes:reset-to-preset`
- `modes:export`
- `modes:import`
- Keep existing `modes:create`, `modes:update`, `modes:delete`, `modes:set-active`, `trigger:get-config`, and `trigger:set-config` as compatibility wrappers.

Validation:

- Never accept arbitrary mode ids for deleting/resetting without checking mode exists.
- Normalize settings server-side before save.
- Reject import payloads above a reasonable size, e.g. 512 KB without reference files.
- Export metadata and settings only; do not embed uploaded document contents. Include `referenceFilesIncluded: false`, document names, byte counts, and created timestamps if available. This prevents accidental leakage and keeps imports small. Imports of these files create no reference-file rows; the returned result should include a safe `missingReferenceFiles`/`referenceFilesIncluded: false` flag so the UI can indicate that documents need to be uploaded again.
- Add or reuse an IPC test harness that stubs `ipcMain.handle` and invokes registered handlers directly. The test should verify return shapes, service calls, and validation failures, not merely scan source for channel names.
- After `modes:update`, `modes:delete`, `modes:update-settings`, `modes:reset-to-preset`, `modes:import` for an active mode, or compatibility `trigger:set-config`, refresh live runtime state:
  - call `ModeRuntimeRefreshCoordinator.settingsChanged(modeId)` or the narrower trigger/dynamic-action method;
  - the coordinator calls `intelligenceManager.reloadTriggerConfig()` and rebinds dynamic action context with the active mode's saved triggers;
  - when the active mode is deleted or deactivated, the coordinator clears mode-specific session context and dynamic-action context rather than rebinding stale settings;
  - broadcast a lightweight `mode-settings-changed` event to renderer windows so open settings panels and overlays can reload derived state;
  - keep prompt/routing cache invalidation inside `ModesManager`, not in renderer code.

Update `preload.ts` and `electron.d.ts` with typed methods.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesPresetIpc.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `npm run typecheck:electron`

Expected: PASS.

Run: `npm run build:electron && node --test electron/services/__tests__/SkillsIpcWiring.test.mjs`

Expected: PASS, proving preload invokes still have matching handlers after moving modes IPC into the registration module.

- [ ] **Step 6: Commit**

```bash
git add electron/ipc/modesIpc.ts electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts electron/services/__tests__/ModesPresetIpc.test.mjs electron/services/__tests__/SkillsIpcWiring.test.mjs
git commit -m "feat: expose saved mode preset ipc"
```

## Task 8A: Decompose Modes Settings Without Behavior Change

**Files:**
- Modify: `src/components/settings/ModesSettings.tsx`
- Create: `src/components/settings/modes/ModePresetCreatePanel.tsx`
- Create: `src/components/settings/modes/ModePromptPanel.tsx`
- Create: `src/components/settings/modes/ModeTranscriptPolicyPanel.tsx`
- Create: `src/components/settings/modes/ModeDynamicActionsPanel.tsx`
- Create: `src/components/settings/modes/ModePresetActionsPanel.tsx`
- Test: TypeScript checks and any existing renderer component tests for settings components

- [ ] **Step 1: Identify or write the failing test**

Use the existing renderer component test pattern if present. If the root `src/` settings UI has no runnable component-test harness, do not add a source-string test that merely checks imported component names. Use TypeScript prop contracts and the existing build/type checks as the refactor guard, then reserve behavioral coverage for the saved-settings IPC/service tests and Task 8 UI wiring.

```js
test('ModePromptPanel preserves existing prompt editing callbacks', async () => {
  const saves = [];
  render(<ModePromptPanel modeName="Campaign DM" systemPrompt="" realTimePrompt="Old prompt" onSaveRealTimePrompt={(value) => saves.push(value)} />);
  await userEvent.clear(screen.getByLabelText(/real-time prompt/i));
  await userEvent.type(screen.getByLabelText(/real-time prompt/i), 'Keep Strahd subtle');
  await userEvent.click(screen.getByRole('button', { name: /save prompt/i }));
  assert.deepEqual(saves, ['Keep Strahd subtle']);
});
```

Before changing behavior, capture the current workflows that must still compile after extraction:

- Existing mode list renders from current IPC.
- Existing create mode form can still name and create a mode.
- Existing real-time prompt/custom context controls still save.
- Existing reference documents and note sections remain in the same parent flow.
- Existing auto-suggestion controls remain available until Task 8 rewires them to saved settings.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsc --noEmit`

Expected: FAIL after adding typed component imports/props and before creating the extracted components. If a real component-test harness exists and the optional test above was added, it also fails because `ModePromptPanel` does not exist yet.

- [ ] **Step 3: Write minimal implementation**

Refactor only structure in this task:

- Move create-mode preset/name UI into `ModePresetCreatePanel.tsx`, initially backed by the existing create-mode data.
- Move existing prompt/custom-context fields into `ModePromptPanel.tsx`, still using the existing save callbacks.
- Create `ModeTranscriptPolicyPanel.tsx`, `ModeDynamicActionsPanel.tsx`, and `ModePresetActionsPanel.tsx` as focused shells with typed props and no new behavior yet if the backing IPC from Task 7 is not wired in the renderer.
- Keep reference documents, note sections, mode list selection, and active/deactivate behavior in `ModesSettings.tsx` unless a smaller extraction already matches local style.
- Do not add saved-settings behavior in this task. The only intended user-visible change is no change.
- Keep existing styling density and avoid nested cards.
- Do not add tests that only read source files to assert component names or import strings.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsc --noEmit`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/components/settings/ModesSettings.tsx src/components/settings/modes/ModePresetCreatePanel.tsx src/components/settings/modes/ModePromptPanel.tsx src/components/settings/modes/ModeTranscriptPolicyPanel.tsx src/components/settings/modes/ModeDynamicActionsPanel.tsx src/components/settings/modes/ModePresetActionsPanel.tsx
git commit -m "refactor: split mode settings panels"
```

## Task 8: Update Modes Settings UI

**Files:**
- Modify: `src/components/settings/ModesSettings.tsx`
- Modify: `src/components/settings/modes/ModePresetCreatePanel.tsx`
- Modify: `src/components/settings/modes/ModePromptPanel.tsx`
- Modify: `src/components/settings/modes/ModeTranscriptPolicyPanel.tsx`
- Modify: `src/components/settings/modes/ModeDynamicActionsPanel.tsx`
- Modify: `src/components/settings/modes/ModePresetActionsPanel.tsx`
- Modify: `src/types/electron.d.ts`
- Test: TypeScript checks and any existing renderer/e2e coverage that can run without starting the Electron app in WSL.

- [ ] **Step 1: Identify or write the failing test**

Add a lightweight component/interaction test only if the repo has a renderer test pattern for `src/`; otherwise use TypeScript as the failing check after adding strict IPC/component types. Do not add source-string tests. The behavior to protect:

- UI fetches preset library from IPC instead of local `TEMPLATE_LABELS`.
- New mode form creates from preset id.
- Prompt textarea updates saved settings.
- Trigger sliders save into saved mode settings.
- Dynamic action editor saves triggers.
- D&D preset appears from IPC data, not hard-coded renderer constants.
- Open settings panels respond to `mode-settings-changed` by reloading the selected mode settings instead of showing stale trigger/prompt/dynamic-action state.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsc --noEmit`

Expected: FAIL until renderer types and component code match the new IPC contract.

- [ ] **Step 3: Write minimal implementation**

Wire saved-mode behavior through the decomposed settings panels:

- Replace local template maps with `presetLibrary` state from `window.electronAPI.modesGetPresets()` in `ModesSettings.tsx` and pass it to `ModePresetCreatePanel`.
- Add `modeSettings` state loaded by `modesGetSettings(selectedMode.id)` and pass focused slices to the new panels.
- Add "Preset" selector only in `ModePresetCreatePanel`; selected mode no longer changes immutable template type as its primary behavior.
- Replace "Template selector" for an existing mode with recommended preset metadata and reset buttons in `ModePresetActionsPanel`.
- Keep name and active/deactivate behavior.
- Keep "Real-time Prompt" as the existing user-facing concept in `ModePromptPanel`, and add "System Prompt" as an advanced editable textarea.
- Keep reference documents and note sections.
- Improve Auto-Suggestions in `ModeTranscriptPolicyPanel`:
  - Show "Advice considers last N minutes" for `transcriptPolicy.answerContextWindowSeconds`.
  - Keep fast-gate transcript window separately named "Fast gate checks last N seconds" for `transcriptPolicy.fastGateWindowSeconds`.
  - Show "Document search uses last N minutes" as an advanced control for `transcriptPolicy.retrievalQueryWindowSeconds`, defaulting to the advice window when unchanged.
  - Keep cooldown and criteria controls.
- Add Dynamic Actions advanced section in `ModeDynamicActionsPanel`:
  - List saved triggers with enabled checkbox, label, pattern text, prompt instruction, priority, answer style.
  - Add/remove triggers.
  - Validate regex errors inline without saving invalid patterns.
- Add reset buttons in `ModePresetActionsPanel`:
  - Reset prompt
  - Reset auto-suggestions
  - Reset dynamic actions
  - Reset note sections
  - Reset all
- Add import/export buttons in `ModePresetActionsPanel`.
- Subscribe to `mode-settings-changed` in addition to `mode-changed`; when the selected mode id matches the event payload, reload mode settings, trigger controls, and dynamic-action rows from IPC.

Design constraints:

- Keep the existing dense settings-panel style.
- Use lucide icons already imported; add `ScrollText`, `Swords`, `RotateCcw`, `Download`, `UploadCloud` as needed.
- No landing/marketing page.
- Do not nest cards inside cards.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsc --noEmit`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `npm run typecheck:electron`

Expected: PASS.

If a local web UI check is needed, do not start or build the Electron app in WSL. Use the Windows checkout after commit per `AGENTS.md`.

- [ ] **Step 6: Commit**

```bash
git add src/components/settings/ModesSettings.tsx src/components/settings/modes/ModePresetCreatePanel.tsx src/components/settings/modes/ModePromptPanel.tsx src/components/settings/modes/ModeTranscriptPolicyPanel.tsx src/components/settings/modes/ModeDynamicActionsPanel.tsx src/components/settings/modes/ModePresetActionsPanel.tsx src/types/electron.d.ts
git commit -m "feat: edit saved mode presets in settings"
```

## Task 9: End-to-End Regression and Data Safety Verification

**Files:**
- Modify tests as needed only to strengthen coverage.
- Do not modify production code unless tests reveal a real defect.

- [ ] **Step 1: Run focused mode and trigger suites**

Run:

```bash
npm run build:electron && node --test \
  electron/services/__tests__/ModeKind.test.mjs \
  electron/services/__tests__/ModeRuntimeAdapter.test.mjs \
  electron/services/__tests__/TranscriptPolicy.test.mjs \
  electron/services/__tests__/ModesManager.test.mjs \
  electron/services/__tests__/ModePresetService.test.mjs \
  electron/services/__tests__/DmHelperMode.test.mjs \
  electron/services/__tests__/ModePinnedInstructions.test.mjs \
  electron/services/__tests__/ModeContextRetriever.test.mjs \
  electron/services/__tests__/DynamicActionPatternCompiler.test.mjs \
  electron/services/__tests__/DynamicActionEngine.test.mjs \
  electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs \
  electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs \
  electron/llm/__tests__/TriggerGate.test.mjs \
  electron/llm/__tests__/modePrompts.test.mjs \
  electron/llm/__tests__/ContextLeakGuards.test.mjs \
  electron/llm/__tests__/CustomContextClassifier.test.mjs \
  electron/llm/__tests__/StreamContextPolicy.test.mjs \
  electron/llm/__tests__/suggestionPromptAssembly.test.mjs \
  electron/intelligence/__tests__/DmHelperRouting.test.mjs \
  electron/intelligence/__tests__/PromptAssemblerV2.test.mjs \
  electron/intelligence/__tests__/ContextRouter.test.mjs
```

Expected: PASS.

- [ ] **Step 2: Run type checks**

Run:

```bash
npm run typecheck:electron
npx tsc --noEmit
```

Expected: PASS.

- [ ] **Step 3: Search for forbidden hard-coded runtime use**

Run:

```bash
rg -n "TEMPLATE_SYSTEM_PROMPTS|TEMPLATE_NOTE_SECTIONS|MODE_CONTEXT_PROFILES|MODE_TRIGGERS|triggerConfigs|isModeScopedAnswer|getContext\\(180\\)|getFormattedContext\\(180\\)" electron src tests
```

Expected:

- `factoryModePresets.ts` may define factory data.
- Migration/backfill tests may mention legacy `triggerConfigs`.
- Compatibility exports/tests may mention old names while delegating through saved settings.
- Transcript-window tests may mention old hard-coded values only to prove they are gone or intentionally unrelated to generated advice.
- Manual-chat route-policy tests may mention the removed `isModeScopedAnswer` name only to prove the local whitelist is gone.
- No runtime prompt, trigger, routing, dynamic action, or renderer UI path should read these old constants directly.

- [ ] **Step 4: Manual data-safety smoke in a throwaway profile**

Do not use the user's real app profile. Use an isolated Electron user-data path or a test DB fixture:

- Create an old-style DB with:
  - One General mode.
  - One Sales mode with custom context.
  - One uploaded reference file.
  - One meeting/transcript row.
  - One electron-store trigger config for the sales mode.
- Start only the migration/bootstrap path or instantiate `DatabaseManager` with the test path if there is already a test seam.
- Assert:
  - Meeting/transcript rows unchanged.
  - Reference file unchanged.
  - Existing mode names unchanged.
  - Sales trigger config copied into `settings_json`.
  - D&D built-in mode inserted.
  - Active mode preserved.

- [ ] **Step 5: Windows build/run instructions for final validation**

Because this repo's app is built and installed on Windows, do not run `npm run dist` or the Electron app in WSL. After commits are pulled into `C:\src\natively-cluely-ai-assistant`, validate there:

```powershell
cd C:\src\natively-cluely-ai-assistant
git pull
npm run dist
release\Natively-Setup-<ver>.exe /S
Start-Process "$env:LOCALAPPDATA\Programs\Natively\Natively.exe"
```

Manual checks:

- Modes settings opens.
- D&D DM Helper exists.
- Create a custom mode from D&D preset and name it.
- Change "Advice considers last" transcript window and cooldown.
- Upload a campaign document.
- Start a session, switch to DM mode, trigger advice, and confirm response uses DM prompt plus campaign doc context.
- Switch to another mode and confirm D&D triggers/documents do not bleed.

- [ ] **Step 6: Commit final fixes**

If verification required changes:

```bash
git add <changed-files>
git commit -m "fix: stabilize saved mode preset cutover"
```

## Cutover Notes

- This is a single cutover. Do not ship an interim state where the UI writes saved settings but runtime prompt/trigger paths still read hard-coded tables.
- Do not delete legacy columns or electron-store keys in this pass.
- Do not reduce existing tests. If a test breaks because the expected source moved from hard-coded constants to factory presets, update the test to assert behavior through `ModesManager` or `ModePresetService`.
- Do not package/build/run the Electron app in WSL; use Windows checkout for app build/install validation.
