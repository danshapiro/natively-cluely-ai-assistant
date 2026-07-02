# Saved Mode Presets and DM Helper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use trycycle-executing to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convert hard-coded mode/template/trigger behavior into editable saved mode settings and ship a first-class D&D Dungeon Master Helper mode that uses the user's prompt, campaign documents, recent transcript window, and jump-in rules.

**Architecture:** Add a persisted `ModeSettings` model that becomes the runtime source of truth for mode prompt, trigger config, dynamic action triggers, summary sections, routing prior, premium-intercept policy, icon/description, and preset provenance. Keep a small code-level `FACTORY_MODE_PRESETS` catalog only for first-run seeding, "reset to recommended", and corrupt/missing-settings fallback; runtime consumers load normalized settings from the database through `ModesManager`. Keep `DatabaseManager` migrations schema-only; `ModePresetService` owns seeding/backfill after it can safely read both the database and legacy `SettingsManager` trigger configs. Preserve existing modes, recordings, note sections, reference files, and electron-store trigger configs with additive migrations and one-time backfills.

**Tech Stack:** Electron main process, React/TypeScript renderer, SQLite via `better-sqlite3`, `electron-store` settings migration, existing LLM prompt/retrieval services, Node test runner.

---

## Strategy Gate

The user's real request is not only "add a D&D mode"; it is to make mode behavior editable and saved so future specialized helpers do not require code changes. The clean steady state is therefore: a mode is a saved settings bundle; presets are factory/user snapshots used to create or reset modes; mode runtime code consumes saved settings rather than switching on hard-coded template tables.

Do not replace every literal in the codebase with database rows. Keep a minimal factory catalog in source because a first run, corrupted database, or deleted preset library still needs safe defaults. That catalog must not be used directly by prompt/runtime paths except through a normalizer fallback when a persisted mode is absent or invalid.

Keep source-of-truth boundaries strict:

- `ModeSettings.ts` is pure types/validation/normalization and must not import `SettingsManager`, `DatabaseManager`, or `factoryModePresets.ts`. Callers pass fallback settings/presets into the normalizer. This avoids circular imports and keeps tests runnable outside Electron app startup.
- `DatabaseManager.runMigrations()` may add columns/tables and expose CRUD, but it must not import `SettingsManager` or mode factory data. The one-time saved-settings backfill runs in `ModePresetService.ensureSeeded()` after app startup, where legacy electron-store settings can be read safely.
- `FACTORY_MODE_PRESETS` may import prompt constants and default trigger constants, but no runtime answer, trigger, summary, or renderer path may read factory presets directly.

The risky boundaries are:

- Existing user data: `meetings`, `transcripts`, `ai_interactions`, `mode_reference_files`, `mode_note_sections`, and existing `modes` rows must survive unchanged.
- Existing behavior: built-in modes must continue to route, prompt, retrieve reference files, generate summaries, and gate premium intercepts the same way after migration unless a user edits them.
- Transcript window semantics: `triggerConfig.bigModel.transcriptWindow` must affect the actual What-to-Answer context window, not only the fast gate slider already present in the UI.
- Dynamic actions: today they are hard-coded in `DynamicActionDetector.ts`; after this work they must come from active mode settings so custom modes and DM Helper can define jump-in cards.
- Template identifiers: existing code and stored rows use strings such as `technical-interview`, while dynamic action trigger packs use mismatched strings such as `technical_interview`. The cutover should normalize these into one saved setting contract and leave only compatibility shims at boundaries.
- Secondary routing/assembly surfaces: `ContextRouter`, `ProfileIntelligenceRouter`, `LiveMomentRouter`, and `PromptAssemblerV2` all have their own hard-coded mode or answer-contract maps today. DM Helper and neutral custom modes must be added to those maps and, where practical, those maps should consume normalized active mode info instead of silently falling back to generic assistant behavior.

## User-Visible Behavior

- Modes settings shows saved modes as editable settings bundles, not immutable templates.
- The existing built-in modes are present as saved, editable modes after migration: General, Sales, Recruiting, Team Meet, Looking for Work, Technical Interview, Lecture, and D&D DM Helper.
- Creating a new mode starts from a preset snapshot, lets the user name it, and then saves an independent copy. Later edits to the preset do not silently rewrite existing user modes.
- Each mode exposes:
  - Name, description/icon/category metadata.
  - Editable system prompt / real-time prompt instructions.
  - Reference documents upload/delete, still indexed and retrieved only for that mode.
  - Note sections.
  - Auto-suggestion controls: enabled, criteria, debounce, cooldown, fast-gate transcript window, answer transcript window.
  - Dynamic action triggers: enabled prompt-action cards with phrase/regex patterns, label, priority, prompt instruction, and answer style.
  - Reset section to recommended for prompt, note sections, triggers, dynamic actions, or the whole mode.
  - Export mode JSON and import mode JSON.
- D&D DM Helper preset:
  - Has a DM-oriented prompt that advises the DM, not players.
  - Encourages succinct suggestions for NPC dialogue, rulings, pacing, consequences, descriptions, clues, encounter balancing, improvisation, and campaign continuity.
  - Uses uploaded campaign docs as reference material through the existing per-mode retrieval path.
  - Uses a longer default recent transcript window than interview/sales modes, because table context often develops over several minutes.
  - Has conservative jump-in defaults: respond at scene breaks, rules questions, player confusion, long pauses, "what do I see/do", combat/initiative/ruling cues, or explicit DM-help phrases; avoid interrupting ordinary roleplay.

## Important Contracts and Invariants

- Runtime prompt assembly must call `ModesManager.getActiveModeSettings()` or a narrower accessor derived from it. It must not read `TEMPLATE_SYSTEM_PROMPTS`, `TEMPLATE_NOTE_SECTIONS`, `MODE_CONTEXT_PROFILES`, or `MODE_TRIGGERS` directly.
- `FACTORY_MODE_PRESETS` is allowed for seeding/reset/fallback only.
- Saved `systemPrompt` is editable and is stored per mode. Existing hard-coded `MODE_*_PROMPT` values are copied into the database during seeding/migration.
- Saved `customContext` remains the user-authored pinned "Real-time prompt"; it continues to be capped for prompt injection and excluded from reference retrieval to avoid duplication.
- Reference documents remain in `mode_reference_files` and `mode_reference_chunks`; no migration deletes or rewrites file content.
- Existing note sections remain in `mode_note_sections`. New recommended sections are inserted only for new seeded modes or when the user explicitly resets a section.
- Existing per-mode trigger configs in `SettingsManager.triggerConfigs` are migrated into saved mode settings, then left in electron-store as harmless legacy data for rollback safety.
- A lightweight app-state marker records completion of the settings backfill, e.g. `saved_mode_settings_backfill_v1`. If the marker is absent, `ModePresetService.ensureSeeded()` must fill only missing/invalid `settings_json` and seed missing built-ins idempotently. It must be safe to call on every startup.
- If a mode has invalid JSON/settings, log a warning and use a normalized factory fallback for that mode only; do not crash and do not mutate user settings unless the user saves/reset.
- Mode switch must reload trigger settings, dynamic action settings, routing prior, and prompt settings immediately.
- Saving, resetting, or importing settings for the active mode must also invalidate the active-mode cache and refresh the live IntelligenceEngine trigger/dynamic-action context immediately. Do not require a mode switch or app restart for edited prompt, routing, transcript-window, or jump-in rules to take effect.
- `ActiveModeInfo` should expose the canonical `modeKind` and a compatibility `templateType` mirror during this cutover, because existing hot paths still pass `templateType` to screen, memory, and telemetry helpers. New routing logic should prefer `modeKind`.
- Manual hotkey/button triggers must continue to bypass cooldown. Only automatic speculative triggers are rate limited.
- UI validation must clamp dangerous values: transcript windows, cooldown, debounce, priority, regex length, pattern count, prompt sizes.
- All logs for migration or settings normalization should use structured JSONL-style objects with severity and safe identifiers only; never log prompt contents, uploaded document contents, transcript text, or secrets.

## File Structure

- Create `electron/services/modes/ModeSettings.ts`
  - Owns TypeScript interfaces, schema version, normalizer, validators, clone helpers, and safe JSON parse/stringify for saved mode settings.
  - Exports `ModeSettings`, `ModePreset`, `ModeRoutingProfile`, `ModeTriggerConfig`, `ModeDynamicActionTrigger`, `normalizeModeSettings`, `normalizeModePreset`, and `clonePresetToModeSettings`.
  - Must stay dependency-light and must not import factory presets, `SettingsManager`, or the database.

- Create `electron/services/modes/factoryModePresets.ts`
  - Owns the minimal built-in preset catalog used only by migrations, seeding, reset-to-recommended, and fallback.
  - Imports existing prompt constants from `electron/llm/prompts.ts`.
  - Contains presets for the seven existing modes plus `dnd-dm-helper`.

- Create `electron/services/modes/ModePresetService.ts`
  - Owns seed/reseed, create-from-preset, reset sections, export/import JSON, and `getPresetLibrary`.
  - Calls `DatabaseManager` for persisted presets and modes.
  - Owns all one-time data backfill from existing mode rows and legacy `SettingsManager.triggerConfigs`.

- Modify `electron/db/DatabaseManager.ts`
  - Add additive schema migration v18 -> v19.
  - Add mode columns: `settings_json`, `preset_id`, `preset_version`, `is_builtin`, `description`, `icon`, `updated_at`.
  - Add `mode_presets` table.
  - Add CRUD helpers for mode settings and presets.
  - Do not import factory presets or `SettingsManager`; only add schema and persistence helpers.

- Modify `electron/services/ModesManager.ts`
  - Replace hard-coded runtime tables with saved settings accessors.
  - Keep exported compatibility types during transition where tests/callers expect them, but implement them through factory preset data or persisted settings as appropriate.
  - Add `ensureSeeded()` logic that delegates to `ModePresetService`.
  - Add APIs for preset library, reset, export/import, dynamic action triggers, prompt update, and settings update.
  - Invalidate cached active-mode info on any settings, prompt, reset, import, or metadata write that can affect active runtime behavior.

- Modify `electron/services/SettingsManager.ts`
  - Keep `DEFAULT_TRIGGER_CONFIG` only as a fallback and migration source.
  - Export validation helpers or move trigger config types into `ModeSettings.ts` and re-export for compatibility.

- Modify `electron/IntelligenceEngine.ts`
  - Load active mode trigger config from `ModesManager`, not `SettingsManager.triggerConfigs`.
  - Use saved `bigModel.transcriptWindow` in `getContext`, `prepareTranscriptForWhatToAnswer`, `buildTemporalContext`, retrieval query context, and fallback `answerLLM` context.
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
  - Add IPC for preset library, create-from-preset, update settings, reset sections/all, export/import, and dynamic action trigger validation.
  - Update `trigger:get-config` and `trigger:set-config` to delegate to saved mode settings while preserving channel names for the existing UI.

- Modify `src/components/settings/ModesSettings.tsx`
  - Replace local hard-coded template labels/icons/descriptions with preset library data from IPC.
  - Add UI for editable system prompt, saved presets, reset-to-recommended controls, import/export, transcript window, trigger criteria, and dynamic action triggers.
  - Include D&D DM Helper icon/label and help text only where it labels fields, not as a marketing page.

- Modify tests:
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
ALTER TABLE modes ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE modes ADD COLUMN icon TEXT NOT NULL DEFAULT 'sparkles';
ALTER TABLE modes ADD COLUMN updated_at TEXT;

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

## Task 1: Add Saved Mode Settings Model and Factory Presets

**Files:**
- Create: `electron/services/modes/ModeSettings.ts`
- Create: `electron/services/modes/factoryModePresets.ts`
- Modify: `electron/services/SettingsManager.ts`
- Test: `electron/services/__tests__/ModePresetService.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add source-level tests that import the compiled modules after `npm run build:electron` and assert behavior, not copy:

```js
test('factory presets normalize into complete saved mode settings', async () => {
  const { FACTORY_MODE_PRESETS } = await import(pathToFileURL(path.join(distRoot, 'services/modes/factoryModePresets.js')).href);
  const { normalizeModeSettings } = await import(pathToFileURL(path.join(distRoot, 'services/modes/ModeSettings.js')).href);

  for (const preset of FACTORY_MODE_PRESETS) {
    const settings = normalizeModeSettings(JSON.parse(JSON.stringify(preset.settings)), preset.settings);
    assert.equal(settings.schemaVersion, 1);
    assert.ok(settings.systemPrompt.trim().length > 200);
    assert.ok(settings.triggerConfig.bigModel.transcriptWindow >= 30);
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
  assert.ok(preset.settings.triggerConfig.bigModel.transcriptWindow >= 300);
  assert.ok(preset.settings.dynamicActions.triggers.some(t => /rules|ruling/i.test(`${t.type} ${t.label}`)));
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
  - Clamps `fastModelGate.transcriptWindow` to 10-300 seconds.
  - Clamps `bigModel.transcriptWindow` to 30-900 seconds.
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

  runSavedSettingsBackfill(db, { triggerConfigs: {} });

  assert.deepEqual(db.all('SELECT id, title, start_time, duration_ms, summary_json FROM meetings'), [
    { id: 'm1', title: 'Old session', start_time: 1000, duration_ms: 60000, summary_json: '{"ok":true}' }
  ]);
  assert.equal(db.get('SELECT content FROM transcripts WHERE meeting_id = ?', 'm1').content, 'The door has old runes.');
  assert.equal(db.get('SELECT ai_response FROM ai_interactions WHERE meeting_id = ?', 'm1').ai_response, 'hint');
  assert.equal(db.get('SELECT content FROM mode_reference_files WHERE id = ?', 'ref1').content, 'Do not rewrite me.');
  assert.equal(db.get('SELECT title FROM mode_note_sections WHERE id = ?', 'ns1').title, 'Objections');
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
public updateModeMetadata(id: string, updates: { description?: string; icon?: string; presetId?: string; presetVersion?: number; isBuiltin?: boolean }): void
```

Create `ModePresetService.ts`:

- `ensureFactoryPresetsSeeded()`
- `ensureBuiltinModesSeeded()`
- `backfillLegacyModesToSettings(legacyTriggerConfigs)`
- `createModeFromPreset({ presetId, name })`
- `resetModeToPreset(modeId, scope)`
- `exportMode(modeId)`
- `importMode(payload)`
- `getPresetLibrary()`
- `updateModeSettings(modeId, settings)` / section-specific update helpers that normalize input and return whether the active mode was changed.

Important implementation details:

- `ensureSeeded()` reads `SettingsManager.getInstance().get('triggerConfigs') || {}` once and passes that plain object into pure backfill helpers. Do not make pure helpers import `SettingsManager`.
- Insert or update factory presets with stable IDs and versions through `ModePresetService`, not through `DatabaseManager.runMigrations()`.
- For every existing mode with missing/invalid `settings_json`, build settings from:
  - Factory preset matching `template_type`.
  - Existing `custom_context`.
  - Existing legacy trigger config for `mode.id` if available.
  - Existing note sections are not overwritten.
- Seed missing editable built-in modes for all factory presets, including D&D DM Helper, without deleting or replacing user-created modes. Use stable IDs such as `mode_builtin_dnd_dm_helper`.
- If an existing active mode exists, keep it active; otherwise set General active.
- Write an app-state marker after the backfill succeeds. The backfill must remain idempotent and must not overwrite valid user-edited `settings_json` if the marker is missing.
- Wrap multi-row seed/backfill in a transaction.
- Do not delete legacy `triggerConfigs`.
- Do not mutate existing reference files.
- Do not overwrite custom note sections unless user calls reset for note sections.
- Add a migration/backfill regression fixture that snapshots `meetings`, `transcripts`, `ai_interactions`, `mode_reference_files`, and `mode_note_sections` before and after `ensureSeeded()`/backfill. The test must fail on any deleted, rewritten, or duplicated recording/history row.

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

## Task 3: Make ModesManager the Runtime Source of Saved Settings

**Files:**
- Modify: `electron/services/ModesManager.ts`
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

test('active mode info exposes mode kind and custom name without relying on template tables', () => {
  const info = ModesManager.getInstance().getActiveModeInfo();
  assert.equal(info.modeKind, 'dnd-dm-helper');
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

Expected: FAIL because `ModesManager` still uses static prompt/profile tables and `MeetingPersistence` still has a template-section fallback.

- [ ] **Step 3: Write minimal implementation**

In `ModesManager`:

- Add `getModeSettings(modeId): ModeSettings`.
- Add `getActiveModeSettings(pinnedModeId?)`.
- Change `createMode` to call `ModePresetService.createModeFromPreset` or clone default General preset.
- Change `ensureSeeded` to call preset seeding.
- Change `getActiveModeSystemPromptSuffix` to strip shared prefix from saved `settings.systemPrompt`.
- Change `getActiveModePinnedInstructions` to use saved settings `customContext` synchronized with legacy `mode.customContext`.
- Change `getActiveModeInfo` to include `modeKind`, `routingProfile`, and `isCustom`.
- Keep `getActiveModeInfo().templateType` as a compatibility mirror of `modeKind` for existing callers during this cutover, and update new mode-aware code to read `modeKind` first. This prevents screen understanding, memory, telemetry, and tests from breaking while runtime mode behavior moves to saved settings.
- Change `isPremiumKnowledgeInterceptAllowed` to read `settings.routingProfile.premiumKnowledgeInterceptAllowed`.
- Add `updateModeSettings(modeId, settings)` and reset/import wrappers that delegate to `ModePresetService`, synchronize legacy mirror fields such as `custom_context` and `template_type`, and invalidate `_activeModeInfoCache` whenever the changed mode is active.
- Keep `MODE_TEMPLATES` as a compatibility export backed by factory preset metadata until renderer is migrated.

In `modeProfiles.ts`:

- Keep `applyModeFallback` pure.
- Accept `activeMode.routingProfile` and use it instead of `MODE_CONTEXT_PROFILES[templateType]`.
- Treat unknown/missing profile as neutral fallback.

In `electron/llm/index.ts`:

- Stop exporting `MODE_CONTEXT_PROFILES`. Update tests to assert routing through saved `routingProfile` instead of table membership.

In `MeetingPersistence.ts`:

- Remove fallback reads from `TEMPLATE_NOTE_SECTIONS`.
- Ask `ModesManager`/`DatabaseManager` for saved `mode_note_sections` first.
- If a mode has zero saved note sections, use `mode.settings_json.summary.recommendedSections` as the fallback.
- If settings are invalid or missing, use the normalized factory fallback returned by `ModesManager.getModeSettings(modeId)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesManager.test.mjs electron/services/__tests__/ModePinnedInstructions.test.mjs electron/services/__tests__/MeetingPersistenceModeSections.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Remove direct runtime references to `TEMPLATE_SYSTEM_PROMPTS` and `TEMPLATE_NOTE_SECTIONS` from `ModesManager`, except compatibility exports that read the factory catalog. Remove runtime references to `TEMPLATE_NOTE_SECTIONS` from `MeetingPersistence`.

Run: `rg -n "TEMPLATE_SYSTEM_PROMPTS|TEMPLATE_NOTE_SECTIONS|MODE_CONTEXT_PROFILES" electron/MeetingPersistence.ts electron/services/ModesManager.ts electron/llm`

Expected: no runtime use; only compatibility exports/tests/factory data if consciously retained.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/services/ModesManager.ts electron/llm/modeProfiles.ts electron/llm/index.ts electron/MeetingPersistence.ts electron/services/__tests__/ModesManager.test.mjs electron/services/__tests__/ModePinnedInstructions.test.mjs electron/services/__tests__/MeetingPersistenceModeSections.test.mjs
git commit -m "feat: read active mode behavior from saved settings"
```

## Task 4: Apply Saved Transcript Windows and Trigger Configs in IntelligenceEngine

**Files:**
- Modify: `electron/IntelligenceEngine.ts`
- Modify: `electron/ipcHandlers.ts`
- Test: `electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs`
- Test: `electron/llm/__tests__/TriggerGate.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add/extend a test that stubs a mode with `bigModel.transcriptWindow = 420` and verifies the WTA path requests a 420-second session window:

```js
test('what-to-answer uses saved big-model transcript window', async () => {
  const engine = makeEngineWithSessionSpy();
  engine.reloadTriggerConfig();
  await engine.runWhatShouldISay('What should happen next?', 0.9, undefined, { skipCooldown: true });
  assert.ok(session.getContextCalls.includes(420));
  assert.ok(session.temporalContextCalls.includes(420));
});

test('auto trigger planning uses the same saved answer transcript window', async () => {
  const engine = makeEngineWithSessionSpy();
  engine.reloadTriggerConfig();
  await engine.handleSuggestionTrigger({ lastQuestion: 'The table goes quiet. What should I do?', confidence: 0.9 });
  assert.ok(session.getContextCalls.includes(420));
});
```

Keep existing manual cooldown tests intact.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs`

Expected: FAIL because WTA still hard-codes 180 seconds in key paths.

- [ ] **Step 3: Write minimal implementation**

In `IntelligenceEngine`:

- Replace `loadTriggerConfig` internals:

```ts
const mm = ModesManager.getInstance();
this.triggerConfig = mm.getActiveModeSettings()?.triggerConfig ?? DEFAULT_TRIGGER_CONFIG;
```

- Add helper:

```ts
private getAnswerTranscriptWindowSeconds(): number {
  return this.triggerConfig.bigModel.transcriptWindow || DEFAULT_TRIGGER_CONFIG.bigModel.transcriptWindow;
}
```

- Replace WTA-specific `180` constants used for:
  - `planSuggestionTrigger()` context loading and transcript preparation.
  - `this.session.getContext(180)`
  - `buildTemporalContext(..., 180)`
  - `this.session.getFormattedContext(180)` fallback path
  - `buildRetrievedActiveModeContextBlockHybrid(... preparedTranscript ...)` transcript/query window dependencies where applicable
  - live transcript brain `getCurrentQuestion(180)`
- Keep `triggerCooldown` reading from the saved `bigModel.cooldown` getter; verify no separate stale cooldown cache remains.
- Do not replace unrelated recap/follow-up/assist windows unless they are part of auto-suggestion/What-to-Answer behavior.
- Preserve `shouldThrottleTrigger` behavior exactly for manual skip and speculative bypass.

In `ipcHandlers.ts`:

- Make `trigger:get-config` return `ModesManager.getModeSettings(modeId).triggerConfig`.
- Make `trigger:set-config` validate/clamp and save into `mode.settings_json`.
- After saving trigger config for the active mode, call `intelligenceManager.reloadTriggerConfig()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Search for hard-coded WTA transcript windows:

Run: `rg -n "getContext\\(180\\)|getFormattedContext\\(180\\)|buildTemporalContext\\([^\\n]+180|CurrentQuestion\\(180\\)" electron/IntelligenceEngine.ts`

Expected: no remaining WTA-path hard-coded 180s; unrelated legacy windows must be consciously documented if left.

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/IntelligenceEngine.ts electron/ipcHandlers.ts electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs electron/llm/__tests__/TriggerGate.test.mjs
git commit -m "feat: honor saved transcript windows"
```

## Task 5: Move Dynamic Action Triggers to Saved Mode Settings

**Files:**
- Modify: `electron/services/dynamic-actions/DynamicActionDetector.ts`
- Modify: `electron/services/dynamic-actions/DynamicActionEngine.ts`
- Modify: `electron/IntelligenceEngine.ts`
- Modify: `electron/ipcHandlers.ts`
- Test: `electron/services/__tests__/DynamicActionEngine.test.mjs`
- Test: `electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs`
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs`

Expected: FAIL because engine still reads static `MODE_TRIGGERS`.

- [ ] **Step 3: Write minimal implementation**

In `DynamicActionDetector`:

- Convert saved patterns into RegExp at detection time or precompile safely.
- Phrase pattern matching should escape user text and match case-insensitively.
- Regex pattern matching should catch invalid regex and skip the pattern.
- Only enabled triggers are considered.

In `DynamicActionEngine`:

- Add `setModeTriggers(triggers: ModeDynamicActionTrigger[])`.
- Store normalized triggers in the detector.
- Keep `modeTemplateType` in `DynamicAction` payload for compatibility, but detection is based on saved triggers.

In `IntelligenceEngine.setDynamicActionContext`:

- Fetch active mode settings.
- Pass `settings.dynamicActions.enabled ? settings.dynamicActions.triggers : []` to the engine.

In `ipcHandlers.ts`:

- On mode switch, pass saved dynamic action triggers when rebinding dynamic action context.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Remove exported `MODE_TRIGGERS` from runtime use. If tests still need factory triggers, import them from `factoryModePresets.ts`.

Run: `rg -n "MODE_TRIGGERS|SALES_TRIGGERS|TECHNICAL_TRIGGERS|LECTURE_TRIGGERS" electron src tests`

Expected: only factory preset definitions and tests remain.

- [ ] **Step 6: Commit**

```bash
git add electron/services/dynamic-actions/DynamicActionDetector.ts electron/services/dynamic-actions/DynamicActionEngine.ts electron/IntelligenceEngine.ts electron/ipcHandlers.ts electron/services/__tests__/DynamicActionEngine.test.mjs electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs electron/services/__tests__/DynamicActionPromptInstructionWiring.test.mjs
git commit -m "feat: save dynamic action triggers per mode"
```

## Task 6: Wire DM Helper Prompt, Documents, and Routing into Advice Generation

**Files:**
- Modify: `electron/llm/WhatToAnswerLLM.ts`
- Modify: `electron/llm/AnswerPlanner.ts`
- Modify: `electron/llm/modeProfiles.ts`
- Modify: `electron/llm/ProfileIntelligenceRouter.ts`
- Modify: `electron/intelligence/ContextRouter.ts`
- Modify: `electron/intelligence/PromptAssemblerV2.ts`
- Modify: `electron/intelligence/LiveMomentRouter.ts`
- Modify: `electron/services/ModesManager.ts`
- Test: `electron/services/__tests__/DmHelperMode.test.mjs`
- Test: `electron/services/__tests__/ModeContextRetriever.test.mjs`
- Test: `electron/llm/__tests__/suggestionPromptAssembly.test.mjs`
- Test: `electron/intelligence/__tests__/DmHelperRouting.test.mjs`
- Test: `electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add tests:

```js
test('dm helper advice includes saved prompt and retrieved campaign document context', async () => {
  const packet = await buildWhatToAnswerPromptForMode({
    modeKind: 'dnd-dm-helper',
    systemPrompt: 'DM SAVED PROMPT SENTINEL',
    customContext: 'The party is in Barovia. Strahd should feel present but unseen.',
    referenceFiles: [{ fileName: 'campaign.md', content: 'Ireena knows the hidden chapel password: dawnflower.' }],
    transcript: 'Player: I search the chapel door for an inscription.'
  });

  assert.match(packet.systemPrompt, /DM SAVED PROMPT SENTINEL/);
  assert.match(packet.userContent, /Barovia/);
  assert.match(packet.userContent, /dawnflower/);
  assert.doesNotMatch(packet.userContent, /resume|candidate/i);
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: FAIL because no D&D mode exists and prompt/routing assembly does not know it.

- [ ] **Step 3: Write minimal implementation**

Ensure:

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
- Do not reuse `general_meeting_answer` for DM Helper fallthrough; use it only for explicit generic meeting/recap asks outside DM mode.
- Update `ModeTemplateType` / mode normalization in `modeProfiles.ts`, `ProfileIntelligenceRouter.ts`, and `ContextRouter.ts` to accept `dnd-dm-helper` and `custom`, preferably by reading `activeMode.modeKind` when available and falling back to `templateType`. Unknown custom/user modes should normalize to neutral saved routing, not throw and not force candidate/profile behavior.
- Add `dm_advice` to `ContextRouter.AnswerContract` and `PromptAssemblerV2.CONTRACT_INSTRUCTIONS`.
- Update `LiveMomentRouter.actionForAnswerType()` so `dm_advice_answer` does not fall into generic direct-answer telemetry; it should produce a DM advice/help classification and keep the required context-layer hints.
- Ensure the PromptAssemblerV2 shadow path in `WhatToAnswerLLM.ts` chooses `dm_advice` for `dm_advice_answer`, not the current coding/interview fallback split.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run mode-related tests:

Run: `npm run build:electron && node --test electron/services/__tests__/Mode*.test.mjs electron/services/__tests__/DmHelperMode.test.mjs electron/llm/__tests__/modePrompts.test.mjs electron/llm/__tests__/ContextLeakGuards.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/llm/WhatToAnswerLLM.ts electron/llm/AnswerPlanner.ts electron/llm/modeProfiles.ts electron/llm/ProfileIntelligenceRouter.ts electron/intelligence/ContextRouter.ts electron/intelligence/PromptAssemblerV2.ts electron/intelligence/LiveMomentRouter.ts electron/services/ModesManager.ts electron/services/__tests__/DmHelperMode.test.mjs electron/services/__tests__/ModeContextRetriever.test.mjs electron/llm/__tests__/suggestionPromptAssembly.test.mjs electron/intelligence/__tests__/DmHelperRouting.test.mjs electron/intelligence/__tests__/PromptAssemblerV2.test.mjs
git commit -m "feat: add dungeon master helper mode"
```

## Task 7: Add Preset and Saved Settings IPC

**Files:**
- Modify: `electron/ipcHandlers.ts`
- Modify: `electron/preload.ts`
- Modify: `src/types/electron.d.ts`
- Test: `electron/services/__tests__/SkillsIpcWiring.test.mjs` or new `electron/services/__tests__/ModesPresetIpc.test.mjs`

- [ ] **Step 1: Identify or write the failing test**

Add IPC bridge tests that prove the channels are exposed and delegate to `ModesManager`/`ModePresetService`. Do not stop at a test that only checks `ipcHandlers.ts` contains channel-name strings.

```js
test('mode preset IPC delegates to saved settings services', async () => {
  const calls = [];
  const fakeModesManager = {
    getPresetLibrary: () => [{ id: 'dnd-dm-helper', name: 'D&D DM Helper' }],
    createModeFromPreset: (input) => { calls.push(['create', input]); return { id: 'mode_dm', name: input.name }; },
    getModeSettings: (modeId) => ({ modeKind: 'dnd-dm-helper', systemPrompt: 'prompt', triggerConfig: validTriggerConfig }),
    updateModeSettings: (modeId, settings) => { calls.push(['update', modeId, settings.modeKind]); return { success: true }; },
    resetModeToPreset: (modeId, scope) => { calls.push(['reset', modeId, scope]); return { success: true }; },
    exportMode: (modeId) => ({ version: 1, mode: { id: modeId }, settings: validDmSettings }),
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
  const fakeWindows = captureWebContentsSends();
  const ipc = await installIpcHandlersWithFakes({
    modesManager: fakeModesManager,
    intelligenceManager: fakeIntelligenceManager,
    browserWindows: fakeWindows,
  });

  const result = await ipc.invoke('modes:update-settings', 'mode_dm', {
    ...validDmSettings,
    triggerConfig: { ...validTriggerConfig, bigModel: { transcriptWindow: 420, cooldown: 9000 } },
  });

  assert.equal(result.success, true);
  assert.deepEqual(calls.map(c => c[0]), ['settings', 'reload-trigger', 'dynamic-context']);
  assert.ok(fakeWindows.sent.some(event => event.channel === 'mode-settings-changed' && event.payload.modeId === 'mode_dm'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesPresetIpc.test.mjs`

Expected: FAIL because channels and delegation seams do not exist.

- [ ] **Step 3: Write minimal implementation**

Add IPC:

- `modes:get-presets`
- `modes:create-from-preset`
- `modes:get-settings`
- `modes:update-settings`
- `modes:reset-to-preset`
- `modes:export`
- `modes:import`
- Keep existing `modes:create`, `modes:update`, `trigger:get-config`, and `trigger:set-config` as compatibility wrappers.

Validation:

- Never accept arbitrary mode ids for deleting/resetting without checking mode exists.
- Normalize settings server-side before save.
- Reject import payloads above a reasonable size, e.g. 512 KB without reference files.
- Export metadata and settings only; do not embed uploaded document contents by default. Include document names and counts. This prevents accidental leakage and keeps imports small.
- Add or reuse an IPC test harness that stubs `ipcMain.handle` and invokes registered handlers directly. The test should verify return shapes, service calls, and validation failures, not merely scan source for channel names.
- After `modes:update-settings`, `modes:reset-to-preset`, `modes:import` for an active mode, or compatibility `trigger:set-config`, refresh live runtime state:
  - call `intelligenceManager.reloadTriggerConfig()`;
  - rebind dynamic action context with the active mode's saved triggers;
  - broadcast a lightweight `mode-settings-changed` event to renderer windows so open settings panels and overlays can reload derived state;
  - keep prompt/routing cache invalidation inside `ModesManager`, not in renderer code.

Update `preload.ts` and `electron.d.ts` with typed methods.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run build:electron && node --test electron/services/__tests__/ModesPresetIpc.test.mjs`

Expected: PASS.

- [ ] **Step 5: Refactor and verify**

Run: `npm run typecheck:electron`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts electron/services/__tests__/ModesPresetIpc.test.mjs
git commit -m "feat: expose saved mode preset ipc"
```

## Task 8: Update Modes Settings UI

**Files:**
- Modify: `src/components/settings/ModesSettings.tsx`
- Modify: `src/types/electron.d.ts`
- Test: TypeScript checks and any existing renderer/e2e coverage that can run without starting the Electron app in WSL.

- [ ] **Step 1: Identify or write the failing test**

Add a lightweight source test if the repo has a renderer test pattern; otherwise use TypeScript as the failing check after adding strict types. The behavior to protect:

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

Refactor `ModesSettings.tsx`:

- Replace local template maps with `presetLibrary` state from `window.electronAPI.modesGetPresets()`.
- Add `modeSettings` state loaded by `modesGetSettings(selectedMode.id)`.
- Add "Preset" selector only in create form; selected mode no longer changes immutable template type as its primary behavior.
- Replace "Template selector" for an existing mode with "Recommended preset" metadata and reset buttons.
- Keep name and active/deactivate behavior.
- Rename "Real-time Prompt" to keep the existing user-facing concept, and add "System Prompt" as an advanced editable textarea.
- Keep reference documents and note sections.
- Improve Auto-Suggestions:
  - Show "Advice considers last N minutes" for `bigModel.transcriptWindow`.
  - Keep fast-gate transcript window separately named "Fast gate checks last N seconds".
  - Keep cooldown and criteria controls.
- Add Dynamic Actions advanced section:
  - List saved triggers with enabled checkbox, label, pattern text, prompt instruction, priority, answer style.
  - Add/remove triggers.
  - Validate regex errors inline without saving invalid patterns.
- Add reset buttons:
  - Reset prompt
  - Reset auto-suggestions
  - Reset dynamic actions
  - Reset note sections
  - Reset all
- Add import/export buttons.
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
git add src/components/settings/ModesSettings.tsx src/types/electron.d.ts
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
  electron/services/__tests__/ModesManager.test.mjs \
  electron/services/__tests__/ModePresetService.test.mjs \
  electron/services/__tests__/DmHelperMode.test.mjs \
  electron/services/__tests__/ModePinnedInstructions.test.mjs \
  electron/services/__tests__/ModeContextRetriever.test.mjs \
  electron/services/__tests__/DynamicActionEngine.test.mjs \
  electron/services/__tests__/IntelligenceEngineDynamicActions.test.mjs \
  electron/services/__tests__/IntelligenceEnginePreparedContext.test.mjs \
  electron/llm/__tests__/TriggerGate.test.mjs \
  electron/llm/__tests__/modePrompts.test.mjs \
  electron/llm/__tests__/ContextLeakGuards.test.mjs \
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
rg -n "TEMPLATE_SYSTEM_PROMPTS|TEMPLATE_NOTE_SECTIONS|MODE_CONTEXT_PROFILES|MODE_TRIGGERS|triggerConfigs" electron src tests
```

Expected:

- `factoryModePresets.ts` may define factory data.
- Migration/backfill tests may mention legacy `triggerConfigs`.
- Compatibility exports/tests may mention old names while delegating through saved settings.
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
