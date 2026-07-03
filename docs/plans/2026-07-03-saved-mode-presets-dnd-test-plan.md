# Saved Mode Presets and DM Helper Test Plan

## Harness requirements

1. **Saved-mode service harness**
   - What it does: runs compiled Electron service modules against in-memory or temp-file SQLite databases and fake electron-store trigger config objects.
   - What it exposes: mode preset seeding, legacy backfill preview, `applyModeSettingsMutation`, runtime snapshot building, transcript policy normalization, dynamic-action compilation, and safe structured log capture.
   - Estimated complexity: medium. It needs reusable DB fixture builders for old v10-v18 shapes, but most tests are normal Node test runner checks.
   - Tests depending on it: 1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 14, 15, 16.

2. **Production IPC harness**
   - What it does: registers real modes/preset/trigger IPC handlers into a fake IPC registry and invokes those handlers without launching Electron.
   - What it exposes: handler return values, validation failures, fake manager calls, runtime refresh calls, and renderer event broadcasts.
   - Estimated complexity: medium. It requires extracting `electron/ipc/modesIpc.ts` as an injectable production registration seam.
   - Tests depending on it: 8, 9, 13.

3. **Renderer interaction harness**
   - What it does: verifies settings UI behavior through the strongest available local renderer test pattern. If no component harness exists, TypeScript and IPC/service tests carry automated assertions, while Playwright Electron supplies end-to-end evidence in Windows.
   - What it exposes: typed preload calls, settings panel state transitions, preset-driven mode creation, settings reload on `mode-settings-changed`, and screenshots.
   - Estimated complexity: medium to high if a new component harness is needed; low if covered by TypeScript plus Playwright Electron.
   - Tests depending on it: 17, 18, 19.

4. **Playwright Electron evidence harness**
   - What it does: launches the real app against an isolated user-data path, drives the Modes settings journey, and captures screenshots/videos/traces.
   - What it exposes: actual renderer-to-preload-to-main behavior, modal/panel rendering, editable controls, persistence after reload, and discoverability of D&D DM Helper.
   - Estimated complexity: high because this repo builds/runs the app in the Windows checkout, not WSL.
   - Tests depending on it: 19, 20, 21.

5. **Acceptance artifact harness**
   - What it does: writes durable evidence under `/home/dan/code/natively/.worktrees/saved-mode-presets-dnd/.trycycle-artifacts/` so a later blank-slate reviewer can inspect the outcome without rerunning tests.
   - What it exposes: command transcripts, DB before/after snapshots, IPC snapshots, prompt/context assembly packets, screenshots, optional AI response artifacts, and Windows build/install logs.
   - Estimated complexity: low once paths are standardized.
   - Tests depending on it: all tests.

## Test plan

1. **Existing mode suite starts red for saved-preset assumptions and ends green**
   - **Type**: regression
   - **Disposition**: extend
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Current branch before implementation, then implementation branch after each task. WSL may fail native DB tests because of `better-sqlite3` ABI; Windows/native-compatible runs are authoritative for DB-backed checks.
   - **Actions**: Run `npm run test:modes:no-build` before implementation to preserve the known baseline. After implementation, run the focused command from the implementation plan's Task 9 Step 1.
   - **Expected outcome**: The final focused mode and trigger suite passes in a native-compatible environment. Existing tests that assumed an exact seven-template list are updated to assert saved presets and runtime behavior through `ModesManager` or `ModePresetService`.
   - **Artifacts to preserve**: `.trycycle-artifacts/test-logs/modes-baseline-wsl.log`, `.trycycle-artifacts/test-logs/focused-mode-suite.log`.
   - **Interactions**: Existing mode tests, compiled Electron services, native SQLite module, reference retrieval tests.

2. **First-run seed creates editable factory presets and saved built-in modes**
   - **Type**: integration
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Empty migrated temp DB with no modes, no presets, no reference files, and empty legacy trigger config.
   - **Actions**: Run schema migration, call startup seeding/backfill, fetch preset library and modes through service APIs.
   - **Expected outcome**: General, Sales, Recruiting, Team Meet, Looking for Work, Technical Interview, Lecture, and D&D DM Helper exist as saved editable presets/modes. `FACTORY_MODE_PRESETS` is used only for seeding/reset/fallback, not direct runtime prompt/trigger reads.
   - **Artifacts to preserve**: DB snapshot JSON with seeded presets/modes, seed log transcript.
   - **Interactions**: `DatabaseManager`, `ModePresetService`, `ModeSettings`, `factoryModePresets`, structured logs.

3. **Legacy migration preserves user data while adding saved settings**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Temp old-style DB fixture with meetings, transcripts, AI interactions, mode rows, active mode, reference files, reference chunks, note sections, recordings if present in schema, and legacy per-mode trigger config.
   - **Actions**: Snapshot all safety tables, run schema migration and backfill, snapshot the same tables again, and inspect each migrated mode's `settings_json`.
   - **Expected outcome**: Meetings, transcripts, interactions, reference files/chunks, note sections, recordings, active mode, mode names, and custom context are not deleted, rewritten, or duplicated. Legacy trigger config is copied into saved settings when missing and left in electron-store as rollback-safe data.
   - **Artifacts to preserve**: `.trycycle-artifacts/db/data-safety-before.json`, `.trycycle-artifacts/db/data-safety-after.json`, migration command transcript.
   - **Interactions**: SQLite migration, backfill transaction, legacy trigger config, data safety tables.

4. **Ambiguous legacy rows remain user-owned and missing built-ins are seeded beside them**
   - **Type**: boundary
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Temp DB with renamed Sales row, duplicate Sales row, unknown custom template row, stable `mode_general_default`, and no canonical D&D built-in.
   - **Actions**: Run `previewLegacyModeBackfill`, then run backfill and inspect mode ownership metadata.
   - **Expected outcome**: Renamed and duplicate Sales rows are `is_builtin = 0` user-owned saved modes; stable seeded IDs may be converted; canonical missing factory built-ins including `mode_builtin_dnd_dm_helper` are inserted without overwriting user rows.
   - **Artifacts to preserve**: Backfill preview JSON, after-backfill mode metadata table dump.
   - **Interactions**: `ModeKind.classifyLegacyModeRow`, preset seeding, mode identity migration.

5. **Corrupt or missing settings fall back safely without mutating user data**
   - **Type**: boundary
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Mode rows with malformed `settings_json`, missing preset fallback, invalid trigger JSON, and valid user-edited settings.
   - **Actions**: Build runtime snapshots for each mode and call startup initializer in warning mode.
   - **Expected outcome**: Invalid rows produce safe normalized fallback snapshots and structured warning logs; valid user-edited settings are not overwritten; no prompt text, transcript text, document content, or secrets appear in logs.
   - **Artifacts to preserve**: Runtime snapshot JSON with content redacted where needed, structured warning log JSONL.
   - **Interactions**: `ModeRuntimeAdapter`, startup initializer, logger, saved settings normalizer.

6. **Transactional settings mutation keeps saved settings and legacy mirrors synchronized**
   - **Type**: integration
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Temp DB with a saved D&D mode, `custom_context`, `template_type`, `mode_kind`, and `settings_revision`.
   - **Actions**: Apply legacy `modes:update`, saved settings save, trigger compatibility save, reset-to-preset, and import mutations through the single mutation path.
   - **Expected outcome**: `settings_json`, `custom_context`, `template_type`, `mode_kind`, `updated_at`, and `settings_revision` update atomically. Stale revision saves fail or return an explicit conflict result without partial writes.
   - **Artifacts to preserve**: Mutation transcript and before/after row dump for each mutation.
   - **Interactions**: `DatabaseManager.applyModeSettingsMutation`, `ModePresetService`, old mode metadata APIs, trigger compatibility APIs.

7. **Startup initializes saved modes before runtime mode consumers**
   - **Type**: invariant
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Injectable app-ready startup seam with fake mode initializer, app state factory, intelligence manager constructor, and IPC initializer.
   - **Actions**: Run successful, warning, and failed startup flows.
   - **Expected outcome**: Successful order is saved-mode init, AppState, IntelligenceManager, IPC. Strict saved-mode initialization failure stops before AppState/IntelligenceManager construction. Recoverable row warnings continue with safe fallbacks and safe logs.
   - **Artifacts to preserve**: Startup call-order transcript and warning/failure log JSON.
   - **Interactions**: `ModeStartupInitializer`, `electron/main.ts` startup seam, `ModesManager.ensureSeeded`, `IntelligenceManager` construction.

8. **Modes and preset IPC delegates to production services and refreshes active runtime state**
   - **Type**: integration
   - **Disposition**: new
   - **Harness**: Production IPC harness.
   - **Preconditions**: Fake IPC registry with real `registerModeIpcHandlers`, fake modes manager, fake refresh coordinator, and fake browser windows.
   - **Actions**: Invoke `modes:get-presets`, `modes:create-from-preset`, `modes:get-settings`, `modes:update-settings`, `modes:reset-to-preset`, `modes:export`, `modes:import`, legacy `modes:update`, legacy `modes:delete`, `trigger:get-config`, and `trigger:set-config`.
   - **Expected outcome**: Handlers call services with normalized payloads, reject invalid/oversized imports, return stable success/error shapes, refresh active runtime state after active changes, and emit `mode-settings-changed` or `mode-changed` as appropriate.
   - **Artifacts to preserve**: IPC invocation transcript and fake-window event log.
   - **Interactions**: IPC handlers, preload contract, refresh coordinator, mode services.

9. **Mode export/import is settings-only and does not leak campaign document contents**
   - **Type**: boundary
   - **Disposition**: new
   - **Harness**: Production IPC harness and saved-mode service harness.
   - **Preconditions**: D&D mode with uploaded campaign reference file containing a clear secret sentinel.
   - **Actions**: Export mode through service and IPC, inspect JSON, import it into a temp DB.
   - **Expected outcome**: Export includes mode metadata/settings and reference-file metadata only. It does not include file contents, chunks, embeddings, transcript text, or secrets. Import creates settings only and reports that reference documents must be re-uploaded.
   - **Artifacts to preserve**: Export JSON with secret sentinel absent, import result JSON.
   - **Interactions**: Export/import service, reference-file metadata, IPC validation, privacy boundary.

10. **Runtime snapshot replaces direct hard-coded mode prompt, note-section, routing, and trigger reads**
   - **Type**: invariant
   - **Disposition**: extend
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Active mode with saved custom system prompt sentinel, saved note sections, saved routing profile, saved trigger config, and saved dynamic actions.
   - **Actions**: Call `getActiveModeSystemPromptSuffix`, pinned instructions, active runtime snapshot, meeting summary section loader, routing fallback, trigger load, and dynamic action context binding.
   - **Expected outcome**: Each runtime surface reads from `ModesManager.getActiveRuntimeSnapshot()` or derived accessors. Factory/hard-coded constants are not runtime sources except for tested fallback normalization when saved data is invalid or absent.
   - **Artifacts to preserve**: Runtime snapshot JSON, command transcript for the forbidden-hard-coded-use search.
   - **Interactions**: `ModesManager`, `ModeRuntimeAdapter`, `MeetingPersistence`, routing helpers, `IntelligenceEngine`.

11. **Transcript policy controls fast gate, generated advice, and retrieval query windows separately**
   - **Type**: integration
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Active D&D mode with `fastGateWindowSeconds = 45`, `answerContextWindowSeconds = 420`, `retrievalQueryWindowSeconds = 240`, session fixture with turns only visible in specific windows, and durable transcript turns older than rolling retention.
   - **Actions**: Trigger manual what-to-answer, auto suggestion planning, fast gate planning, and mode-reference retrieval.
   - **Expected outcome**: Fast gate uses 45 seconds, advice context uses 420 seconds through durable context when needed, retrieval query uses 240 seconds, and answer-only older turns do not pollute retrieval query text when windows differ.
   - **Artifacts to preserve**: Prepared-context call log, request snapshot JSON, retrieval call transcript.
   - **Interactions**: `IntelligenceEngine`, `SessionTracker`, prepared transcript utilities, `WhatToAnswerLLM`, `ModeContextRetriever`.

12. **Saved dynamic-action triggers replace runtime static trigger packs with parity and safety**
   - **Type**: integration
   - **Disposition**: extend
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Factory presets converted from legacy dynamic action packs and custom D&D dynamic-action triggers including phrase and regex patterns.
   - **Actions**: Compile saved triggers, run parity transcripts for existing modes, run production mode IDs such as `team-meet` and `technical-interview`, run D&D trigger transcripts, and run invalid regex/oversized pattern cases.
   - **Expected outcome**: Saved triggers produce the same user-visible action types as legacy packs for covered modes; production hyphenated mode IDs no longer miss underscore legacy packs; invalid regex or oversized patterns are skipped with safe warnings and no crash.
   - **Artifacts to preserve**: Dynamic-action parity matrix JSON and warning log.
   - **Interactions**: `DynamicActionPatternCompiler`, `DynamicActionDetector`, `DynamicActionEngine`, `IntelligenceEngine` binding.

13. **Active settings changes take effect without app restart or mode switch**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Production IPC harness and saved-mode service harness.
   - **Preconditions**: Active D&D mode with initial prompt, transcript policy, trigger config, dynamic actions, and fake live intelligence manager hooks.
   - **Actions**: Save updated prompt, trigger windows, cooldown, dynamic action, reset section, import mode settings, delete active mode, and change active mode.
   - **Expected outcome**: Active-mode saves call cache invalidation, reload trigger config, rebind dynamic actions, refresh routing/prompt snapshot, and notify renderer. Active deletion clears mode-specific session and dynamic-action context instead of rebinding stale settings.
   - **Artifacts to preserve**: Refresh coordinator call log and renderer event log.
   - **Interactions**: IPC, `ModesManager`, refresh coordinator, `IntelligenceEngine`, renderer notifications.

14. **D&D DM Helper routing uses DM advice contract and excludes candidate/profile context**
   - **Type**: integration
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Active D&D mode with DM saved prompt, campaign custom context containing secret instructions, reference documents, live transcript, and available resume/JD/profile fixtures.
   - **Actions**: Run answer planning, context routing, stream context policy selection, PromptAssemblerV2 assembly, manual chat route, and legacy `generateSuggestion` route.
   - **Expected outcome**: `dm_advice_answer` routes to a DM-facing contract that requires live transcript, custom context, reference files, and active mode; forbids resume, JD, negotiation, and profile context; and never falls into interview/candidate templates.
   - **Artifacts to preserve**: Route decision JSON, prompt assembly packet with sensitive source text minimized/redacted, context-layer inclusion/exclusion log.
   - **Interactions**: `AnswerPlanner`, `ContextRouter`, `PromptAssemblerV2`, `LiveMomentRouter`, `streamContextPolicy`, `LLMHelper`, `WhatToAnswerLLM`.

15. **DM advice prompt assembly includes saved prompt, campaign docs, and bounded transcript exactly once**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: D&D mode named for a campaign, edited system prompt, edited real-time prompt, uploaded campaign notes with sentinel facts, unrelated mode docs with different sentinels, and live transcript fixture.
   - **Actions**: Build manual and auto advice requests without calling a paid model, capturing the provider packet or request snapshot before network dispatch.
   - **Expected outcome**: Packet contains DM system prompt, campaign real-time prompt, the relevant D&D reference facts, and only the transcript turns inside the configured answer window. It excludes unrelated mode documents and does not duplicate custom context as both pinned prompt and reference snippet.
   - **Artifacts to preserve**: `.trycycle-artifacts/prompt/dm-advice-request-snapshot.json` with secrets redacted if needed.
   - **Interactions**: Prompt assembly, mode reference retrieval, custom context classifier, transcript policy, provider request shaping.

16. **Mode retrieval remains isolated and D&D campaign facts do not bleed between modes**
   - **Type**: regression
   - **Disposition**: extend
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Existing mode retrieval fixtures plus new D&D campaign fixture, with overlapping terms across D&D, Sales, Recruiting, and custom modes.
   - **Actions**: Run `ModeContextRetriever`, `ModeRetrievalIsolation`, `ModeBleeding`, `ModeBleedingMatrix`, hybrid retriever, upload indexing, and D&D-specific retrieval tests.
   - **Expected outcome**: D&D advice retrieves campaign facts for D&D mode only, excludes unrelated mode facts, honors per-mode reference-file privacy, and existing mode isolation regressions continue to pass.
   - **Artifacts to preserve**: Retrieval result JSON for D&D and non-D&D modes, test transcript.
   - **Interactions**: Reference file upload/indexing, lexical/vector retrieval, mode scoping, hybrid retrieval timeout budgets.

17. **Settings UI uses saved presets and settings instead of renderer hard-coded template maps**
   - **Type**: integration
   - **Disposition**: extend
   - **Harness**: Renderer interaction harness and production IPC harness.
   - **Preconditions**: Fake or real preload API returning preset library, selected D&D mode settings, and existing reference/note data.
   - **Actions**: Load Modes settings, create a mode from D&D preset and name it, edit system prompt and real-time prompt, change transcript windows, edit jump-in criteria/cooldown, edit dynamic action, reset a section, export, import, and respond to `mode-settings-changed`.
   - **Expected outcome**: UI actions call saved-settings IPC methods with typed payloads. D&D preset appears from IPC data, not renderer constants. Reload events refresh visible prompt, trigger, transcript-window, and dynamic-action state without stale values.
   - **Artifacts to preserve**: Renderer test transcript or TypeScript transcript plus IPC call log.
   - **Interactions**: `ModesSettings.tsx`, decomposed settings panels, preload bridge, IPC, saved mode services.

18. **UI controls enforce safe bounds for transcript windows, cooldown, regex, priority, and prompt sizes**
   - **Type**: boundary
   - **Disposition**: new
   - **Harness**: Renderer interaction harness and production IPC harness.
   - **Preconditions**: Modes settings loaded with editable D&D mode and validation-capable fake IPC.
   - **Actions**: Enter below-minimum and above-maximum transcript windows, invalid regex, too many patterns, oversized prompt, negative cooldown, and duplicate trigger label.
   - **Expected outcome**: UI prevents or clamps unsafe values before save where possible; server-side IPC normalization rejects or clamps again; invalid regex is visible inline and is not persisted.
   - **Artifacts to preserve**: Validation screenshot or DOM snapshot plus IPC validation transcript.
   - **Interactions**: Renderer validation, `ModeSettings` normalizer, IPC validation, dynamic action compiler.

19. **Playwright Electron journey proves D&D DM Helper is discoverable, editable, and persistent**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Playwright Electron evidence harness.
   - **Preconditions**: Windows checkout pulled to implementation commit, app built or dev-launched with isolated user-data path, no real user profile, and optional controlled fixture file for campaign notes.
   - **Actions**: Open app, open Settings, open Modes, select D&D DM Helper, create a campaign mode from it, rename it, edit prompt, set "Advice considers last N minutes", set jump-in controls, upload or fixture-inject campaign document, close/reopen settings or reload app, and inspect persisted values.
   - **Expected outcome**: The real UI shows D&D DM Helper and saved-settings controls; changes persist after reload; no visible crashes or stale settings; screenshots show D&D mode, transcript window controls, and jump-in criteria.
   - **Artifacts to preserve**: Playwright trace/video if available, screenshots under `.trycycle-artifacts/screenshots/`, isolated user-data path summary.
   - **Interactions**: Renderer, preload, main IPC, SQLite, file upload/indexing, app startup.

20. **Optional real AI-output smoke grounds DM advice in prompt and campaign fixture**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Playwright Electron evidence harness or saved-mode service harness with configured local/cloud provider.
   - **Preconditions**: A local model or already-configured provider credentials are available in the test environment; no new paid spend is required; D&D mode has a tiny campaign fixture.
   - **Actions**: Trigger one DM advice request from a short transcript and preserve request/response transcript.
   - **Expected outcome**: Response is DM-facing, uses the campaign fixture, follows the saved prompt, and avoids unrelated candidate/profile framing. If no model is configured, skip this test explicitly and do not claim full AI-output confidence from it.
   - **Artifacts to preserve**: Redacted request/response transcript or explicit skip log stating no configured model.
   - **Interactions**: Provider routing, prompt assembly, optional local/cloud model, D&D answer contract.

21. **Windows build, reinstall, and isolated smoke complete after implementation**
   - **Type**: scenario
   - **Disposition**: new
   - **Harness**: Playwright Electron evidence harness and acceptance artifact harness.
   - **Preconditions**: Implementation is committed in WSL and pulled into `C:\src\natively-cluely-ai-assistant`; user approval covers rebuild/reinstall when needed.
   - **Actions**: In Windows PowerShell, run `git pull`, `npm run dist`, install `release\Natively-Setup-<ver>.exe /S`, and start `%LOCALAPPDATA%\Programs\Natively\Natively.exe` against a safe test profile when possible.
   - **Expected outcome**: Build succeeds, installer succeeds, app launches, and D&D Modes journey smoke can run. The user's existing settings/recordings are not intentionally modified by tests.
   - **Artifacts to preserve**: Windows command transcript, installer path/version, launch log, smoke screenshots.
   - **Interactions**: Windows checkout, Node/Rust/native module build, Electron Builder, per-user installer, installed app.

22. **Final search proves hard-coded mode settings are no longer runtime sources**
   - **Type**: invariant
   - **Disposition**: new
   - **Harness**: Acceptance artifact harness.
   - **Preconditions**: Implementation complete and focused tests passing.
   - **Actions**: Run `rg -n "TEMPLATE_SYSTEM_PROMPTS|TEMPLATE_NOTE_SECTIONS|MODE_CONTEXT_PROFILES|MODE_TRIGGERS|triggerConfigs|isModeScopedAnswer|getContext\\(180\\)|getFormattedContext\\(180\\)" electron src tests` and inspect every hit.
   - **Expected outcome**: Hits are limited to factory preset definitions, compatibility exports/tests, migration/backfill tests, and intentionally retained non-advice windows. No runtime prompt, routing, trigger, dynamic-action, or UI path reads the old hard-coded settings directly.
   - **Artifacts to preserve**: Search output plus short audited-hit notes.
   - **Interactions**: Whole changed codebase, test files, compatibility code.

23. **Performance stays within generous local regression limits**
   - **Type**: boundary
   - **Disposition**: new
   - **Harness**: Saved-mode service harness.
   - **Preconditions**: Temp DB with small realistic profile: built-ins, one custom D&D mode, reference metadata, notes, and trigger settings.
   - **Actions**: Measure preset library load, active runtime snapshot build, trigger config resolution, dynamic-action compile for a normal trigger list, and small DB migration/backfill.
   - **Expected outcome**: Preset load and snapshot/trigger resolution are effectively instant for local UI use; migration/backfill of a small existing DB completes under 1 second; trigger evaluation remains a few milliseconds per transcript segment; retrieval keeps existing timeout budgets.
   - **Artifacts to preserve**: Timing JSON and command transcript.
   - **Interactions**: SQLite, mode services, dynamic action compiler, retrieval budget logic.

24. **Type checks and full focused verification pass without reducing coverage**
   - **Type**: invariant
   - **Disposition**: existing
   - **Harness**: Acceptance artifact harness.
   - **Preconditions**: All feature tasks completed.
   - **Actions**: Run `npm run typecheck:electron`, `npx tsc --noEmit`, the focused mode/trigger/DM routing suite, `npm run test:modes` in native-compatible environment, and Playwright/Windows checks described above.
   - **Expected outcome**: Checks pass for legitimate reasons. No valid tests are skipped, weakened, deleted, or replaced with tautological source-string checks to get green.
   - **Artifacts to preserve**: Command transcripts for each verification command.
   - **Interactions**: TypeScript, Node test runner, native SQLite module, Playwright, Windows build/install.

## Acceptance artifact review

The implementation subagent must write durable artifacts under `/home/dan/code/natively/.worktrees/saved-mode-presets-dnd/.trycycle-artifacts/` whenever practical. Required artifacts:

1. **Verification logs**
   - Demonstrates: the automated checks protecting saved presets, D&D DM Helper, trigger/transcript behavior, IPC, UI, routing, and data safety ran and passed or produced explicit skips for known environment constraints.
   - Location: `.trycycle-artifacts/test-logs/`.
   - Provenance: exact shell or PowerShell command transcripts.

2. **Data-safety snapshots**
   - Demonstrates: existing settings, modes, meetings, transcripts, interactions, reference files/chunks, note sections, recordings, and active mode survive migration/backfill.
   - Location: `.trycycle-artifacts/db/`.
   - Provenance: temp DB fixture tests and migration/backfill harness.

3. **IPC and runtime refresh snapshots**
   - Demonstrates: saved mode writes go through production handlers/services and refresh active trigger, prompt, transcript, dynamic-action, and renderer state without restart.
   - Location: `.trycycle-artifacts/ipc/`.
   - Provenance: fake IPC registry using real handler registration.

4. **Prompt/context assembly artifact**
   - Demonstrates: DM advice includes the saved DM prompt, campaign real-time prompt, relevant campaign document snippets, and bounded recent transcript while excluding candidate/profile/JD context and unrelated mode docs.
   - Location: `.trycycle-artifacts/prompt/dm-advice-request-snapshot.json`.
   - Provenance: pre-provider request snapshot from service tests or a controlled smoke run. Redact campaign secrets if the fixture is not synthetic.

5. **UI screenshots and traces**
   - Demonstrates: the user can discover D&D DM Helper, create/name a mode, edit prompt/settings, configure transcript windows and jump-in rules, and see persistence after reload.
   - Location: `.trycycle-artifacts/screenshots/` and `.trycycle-artifacts/playwright/`.
   - Provenance: Playwright Electron run in Windows/native-compatible environment.

6. **Windows build/install evidence**
   - Demonstrates: the app builds, installs, and launches in the intended Windows checkout and installed-app workflow.
   - Location: `.trycycle-artifacts/windows/`.
   - Provenance: PowerShell transcripts for `git pull`, `npm run dist`, installer execution, and launch smoke.

7. **Optional AI-output smoke**
   - Demonstrates: when a local/cloud model is already configured without new spend, one real DM advice response is grounded in the campaign fixture.
   - Location: `.trycycle-artifacts/ai-smoke/`.
   - Provenance: redacted request/response transcript. If no model is configured, preserve a skip artifact instead of fabricating confidence.

Areas that may remain hard to judge from artifacts alone: subjective quality of the DM advice phrasing, exact usefulness at a live table, and long-term user preference for the D&D defaults. The artifacts should still prove that the requested controls, persistence, data safety, grounding inputs, and runtime plumbing exist and work.

## Coverage summary

Covered action space:

- First-run seeding and existing-profile backfill for saved presets/modes.
- Legacy mode identity, renamed/duplicate built-ins, corrupt settings, unknown templates, and old DB fixture shapes.
- Saved prompt, real-time prompt, note sections, trigger config, transcript policy, dynamic actions, routing profile, import/export, reset, active mode, and stale save revision behavior.
- Production IPC channels for existing and new mode/preset/settings/trigger actions.
- Runtime refresh after mode switch, save, reset, import, active deletion, dynamic-action edit, and trigger edit.
- D&D DM Helper preset, routing, prompt assembly, context layer policy, campaign document retrieval, custom prompt sensitivity, and no candidate/profile context bleed.
- UI creation/editing journey through saved presets and settings.
- Windows build/reinstall/launch workflow required by this repository.

Explicit exclusions per agreed strategy:

- Exporting uploaded document contents inside mode JSON is excluded for privacy. The risk is that users must re-upload campaign documents after import; the UI/export metadata should make that clear.
- Production deploys, live-host mutations, and paid external validation are excluded. The risk is that cloud-provider-specific AI output quality is not proven unless already configured local/cloud credentials allow the optional smoke.
- Full subjective DM advice quality evaluation is excluded. The risk is mitigated by prompt/context artifacts, one optional smoke, and focused user testing after install.
- Building/running Electron in WSL is excluded by repo instructions. Native DB-backed and packaged-app confidence comes from Windows/native-compatible runs.

## Validation approval scope

The user approved the broader local fixture/temp validation scope and instructed not to stop for confirmation again, including rebuild/reinstall when needed. The following validation actions are approved for the duration of this Trycycle run when they stay within the listed bounds.

1. **Local source and test changes**
   - **Environment**: WSL implementation worktree `/home/dan/code/natively/.worktrees/saved-mode-presets-dnd`.
   - **Permitted actions**: edit implementation files needed by the approved plan, add/modify tests, create generated acceptance artifacts under `.trycycle-artifacts/`, run TypeScript builds, run Node test suites, run searches, create temp fixture files, and clean up only artifacts created by this run.
   - **Cost and risk bounds**: no paid spend; local CPU/disk only; no production data.
   - **Exclusions**: do not discard unrelated work, mutate the main checkout's unrelated files, delete user data, commit secrets, or reduce tests just to pass.

2. **Local temp database, fixture, and profile validation**
   - **Environment**: temp SQLite DBs, isolated user-data directories, test fixtures, and local generated files under the implementation worktree or OS temp directories.
   - **Permitted actions**: create old/new DB fixtures, run migrations/backfills, insert synthetic meetings/transcripts/reference files/recordings, snapshot before/after state, and delete only test-created temp data after artifacts are preserved.
   - **Cost and risk bounds**: no paid spend; synthetic or copied test fixtures only.
   - **Exclusions**: do not run migration tests against the user's real app profile, real recordings, real campaign notes, or production databases.

3. **Local service and renderer validation**
   - **Environment**: WSL test process, local browser or Playwright where supported, fake IPC registries, fake managers, and local dev servers if needed for artifact capture.
   - **Permitted actions**: launch local test servers, run Playwright/component tests, capture screenshots/videos/traces, and close processes started by this run.
   - **Cost and risk bounds**: localhost only unless an existing dependency requires package metadata already installed; no paid spend.
   - **Exclusions**: no production services, no live-host mutations, no credential changes.

4. **Windows checkout build, reinstall, and smoke validation**
   - **Environment**: Windows checkout `C:\src\natively-cluely-ai-assistant` accessed from WSL as `/mnt/c/src/natively-cluely-ai-assistant`, and installed per-user Natively app under `%LOCALAPPDATA%\Programs\Natively`.
   - **Permitted actions**: pull committed implementation changes into the Windows checkout, run `npm install` only if dependencies require it, run `npm run dist`, run the generated installer silently with `/S`, start the installed app, and run smoke/Playwright validation against an isolated test profile when possible.
   - **Cost and risk bounds**: local machine only; no paid spend; per-user install only.
   - **Exclusions**: no production deploys, no system-wide install requiring UAC, no destructive cleanup of the user's real `%APPDATA%`/`%LOCALAPPDATA%` profile, no force-push/rebase/reset unless separately requested.

5. **Network and provider validation**
   - **Environment**: local provider configuration already present in the test environment, local Ollama or equivalent local model if configured, and existing package/test network behavior only when already required by the repo.
   - **Permitted actions**: run one optional DM advice smoke through already-configured local/cloud provider credentials if it causes no new paid spend, and preserve a redacted request/response artifact.
   - **Cost and risk bounds**: no new paid spend; if provider usage could incur cost or credentials are absent, skip and preserve a skip artifact.
   - **Exclusions**: do not create new accounts, change credentials, increase quotas, call paid APIs beyond existing free/local configuration, or send real user secrets/campaign notes.

6. **Acceptance-artifact production and review support**
   - **Environment**: `.trycycle-artifacts/` in the implementation worktree and temp files referenced by implementation reports.
   - **Permitted actions**: save command transcripts, logs, JSON snapshots, screenshots, Playwright traces, build/install logs, and redacted request/response packets for later blank-slate review.
   - **Cost and risk bounds**: local disk only; redact sensitive prompt/document/transcript content unless it is synthetic fixture text.
   - **Exclusions**: no artifact should contain secrets, real private campaign documents, API keys, real transcripts, or unrelated user data.

7. **Git actions**
   - **Environment**: implementation worktree branch `saved-mode-presets-dnd`.
   - **Permitted actions**: create focused commits for the test plan, implementation tasks, fixes, and verification artifacts when appropriate.
   - **Cost and risk bounds**: local git only.
   - **Exclusions**: no push, force-push, destructive reset, branch deletion, stash/discard of unrelated work, or merge into main unless explicitly requested later.
