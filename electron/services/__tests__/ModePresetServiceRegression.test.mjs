import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servicePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModePresetService.js');
const factoryPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/factoryModePresets.js');

const { ModePresetService } = await import(pathToFileURL(servicePath).href);
const { FACTORY_MODE_PRESETS } = await import(pathToFileURL(factoryPath).href);

function makeDb() {
  const db = {
    modes: [],
    sections: [],
    presets: [],
    mutations: [],
    compositeCalls: [],
    getModes() {
      return this.modes;
    },
    getModePresets() {
      return this.presets;
    },
    upsertModePreset(preset) {
      const existing = this.presets.find(row => row.id === preset.id);
      if (existing) Object.assign(existing, preset);
      else this.presets.push({
        id: preset.id,
        version: preset.version,
        mode_kind: preset.modeKind,
        label: preset.label,
        description: preset.description,
        icon: preset.icon,
        category: preset.category,
        settings_json: preset.settingsJson,
      });
    },
    createMode(mode) {
      this.modes.push({
        id: mode.id,
        name: mode.name,
        template_type: mode.templateType,
        mode_kind: mode.modeKind ?? mode.templateType,
        user_prompt: mode.userPrompt ?? '',
        settings_json: mode.settingsJson ?? null,
        settings_revision: 0,
        preset_id: mode.presetId ?? null,
        preset_version: mode.presetVersion ?? 0,
        is_builtin: mode.isBuiltin ? 1 : 0,
        description: mode.description ?? '',
        icon: mode.icon ?? '',
        is_active: 0,
        created_at: '2026-07-03T00:00:00.000Z',
      });
    },
    applyModeSettingsMutation(params) {
      const mode = this.modes.find(row => row.id === params.modeId);
      if (!mode) return { success: false, error: 'mode_not_found' };
      mode.settings_json = params.settingsJson;
      if (params.userPrompt !== undefined) mode.user_prompt = params.userPrompt;
      if (params.templateType !== undefined) mode.template_type = params.templateType;
      if (params.modeKind !== undefined) mode.mode_kind = params.modeKind;
      if (params.name !== undefined) mode.name = params.name;
      if (params.description !== undefined) mode.description = params.description;
      if (params.icon !== undefined) mode.icon = params.icon;
      // Mirrors the production writer's three-state preset identity:
      // undefined leaves the durable column UNTOUCHED, explicit null clears,
      // a value sets. This fake previously promised that semantic while the
      // real writer unconditionally wrote NULL — ModePresetIdentityPersistence
      // .test.mjs now drives the REAL DatabaseManager so a production
      // regression here fails against the real SQL, not just this model.
      if (params.presetId !== undefined) mode.preset_id = params.presetId;
      if (params.presetVersion !== undefined) mode.preset_version = params.presetVersion;
      mode.settings_revision = Number(mode.settings_revision ?? 0) + 1;
      this.mutations.push({ ...params });
      return { success: true, revision: mode.settings_revision };
    },
    addNoteSection(section) {
      this.sections.push(section);
    },
    deleteAllNoteSections(modeId) {
      this.sections = this.sections.filter(section => section.modeId !== modeId);
    },
    // The round-16 composite double mirrors the REAL writer's all-or-nothing
    // transaction: the row mutation and the section rewrite land together or
    // not at all. Snapshot/restore makes a mid-rewrite section failure roll
    // the row mutation back exactly like the SQLite transaction does.
    applyModeSettingsMutationWithNoteSections(params) {
      this.compositeCalls.push({ ...params });
      const mode = this.modes.find(row => row.id === params.modeId);
      if (!mode) return { success: false, error: 'mode_not_found' };
      const snapshot = {
        modes: JSON.parse(JSON.stringify(this.modes)),
        sections: JSON.parse(JSON.stringify(this.sections)),
        mutations: JSON.parse(JSON.stringify(this.mutations)),
      };
      const applied = this.applyModeSettingsMutation(params);
      if (!applied.success) return applied;
      const deleted = this.deleteAllNoteSections(params.modeId);
      if (deleted && deleted.success === false) {
        Object.assign(this, snapshot);
        return { success: false, error: deleted.error ?? 'note_sections_delete_failed' };
      }
      for (const section of params.noteSections ?? []) {
        const added = this.addNoteSection({ ...section, modeId: params.modeId });
        if (added && added.success === false) {
          Object.assign(this, snapshot);
          return { success: false, error: added.error ?? 'note_section_add_failed' };
        }
      }
      return { success: true, revision: applied.revision };
    },
    getNoteSections(modeId) {
      return this.sections.filter(section => section.modeId === modeId);
    },
  };
  return db;
}

function salesRowWithSavedSettings(settings) {
  return {
    id: 'mode_builtin_sales',
    name: 'Sales',
    template_type: 'sales',
    mode_kind: 'sales',
    user_prompt: '',
    settings_json: JSON.stringify(settings),
    settings_revision: 0,
    preset_id: 'sales',
    preset_version: 1,
    is_builtin: 1,
    description: '',
    icon: '',
    is_active: 0,
    created_at: '2026-07-03T00:00:00.000Z',
  };
}

describe('ModePresetService regression coverage', () => {
  test('trigger config updates persist matching transcript policy windows', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Campaign' }).mode;

    const result = service.updateSettings(mode.id, {
      triggerConfig: {
        enabled: true,
        criteria: [],
        fastModelGate: {
          enabled: true,
          model: 'local/test',
          gatePrompt: 'gate',
          transcriptWindow: 123,
        },
        bigModel: {
          transcriptWindow: 456,
          cooldown: 7777,
        },
        debounceMs: 250,
      },
    });

    assert.equal(result.success, true);
    const saved = JSON.parse(db.modes.find(row => row.id === mode.id).settings_json);
    assert.equal(saved.triggerConfig.fastModelGate.transcriptWindow, 123);
    assert.equal(saved.triggerConfig.bigModel.transcriptWindow, 456);
    assert.equal(saved.transcriptPolicy.fastGateWindowSeconds, 123);
    assert.equal(saved.transcriptPolicy.answerContextWindowSeconds, 456);
  });

  test('updateSettings persists userPrompt and never writes customContext', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Campaign' }).mode;

    const result = service.updateSettings(mode.id, { userPrompt: 'keep vampire secret' });
    assert.equal(result.success, true);

    const row = db.modes.find(item => item.id === mode.id);
    const saved = JSON.parse(row.settings_json);
    assert.equal(saved.userPrompt, 'keep vampire secret');
    assert.equal(saved.customContext, undefined);
    assert.equal(row.user_prompt, 'keep vampire secret');
  });

  test('changing template applies the selected preset settings and note sections', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;
    db.sections.push({ id: 'old-section', modeId: mode.id, title: 'Old', description: 'Old notes', sortOrder: 0 });

    const result = service.applyLegacyModeUpdate(mode.id, { templateType: 'dnd-dm-helper' });

    assert.equal(result.success, true);
    const row = db.modes.find(item => item.id === mode.id);
    const saved = JSON.parse(row.settings_json);
    assert.equal(row.template_type, 'dnd-dm-helper');
    assert.equal(row.mode_kind, 'dnd-dm-helper');
    assert.equal(row.preset_id, 'dnd-dm-helper');
    assert.equal(saved.modeKind, 'dnd-dm-helper');
    assert.match(saved.systemPrompt, /Dungeon Master Helper mode/);
    assert.equal(saved.transcriptPolicy.answerContextWindowSeconds, 420);
    assert.ok(saved.dynamicActions.some(action => action.type === 'dm_rules_question'));
    assert.deepEqual(db.sections.map(section => section.title), [
      'Scene state',
      'Rulings and consequences',
      'NPCs and secrets',
      'Pacing and next beats',
    ]);
  });

  test('legacy mode update edits userPrompt, not customContext', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;

    const result = service.applyLegacyModeUpdate(mode.id, { userPrompt: 'keep vampire secret' });

    assert.equal(result.success, true);
    const row = db.modes.find(item => item.id === mode.id);
    const saved = JSON.parse(row.settings_json);
    assert.equal(saved.userPrompt, 'keep vampire secret');
    assert.equal(saved.customContext, undefined);
    assert.equal(row.user_prompt, 'keep vampire secret');
  });

  test('seed syncs saved trigger transcript windows into transcript policy', () => {
    const db = makeDb();
    const service = new ModePresetService(db);

    db.modes.push(salesRowWithSavedSettings({
      schemaVersion: 2,
      modeKind: 'sales',
      templateType: 'sales',
      userPrompt: '',
      triggerConfig: {
        enabled: true,
        criteria: [],
        fastModelGate: {
          enabled: true,
          model: 'legacy/small',
          gatePrompt: 'legacy gate',
          transcriptWindow: 211,
        },
        bigModel: {
          transcriptWindow: 733,
          cooldown: 9000,
        },
        debounceMs: 100,
      },
      transcriptPolicy: {
        fastGateWindowSeconds: 60,
        answerContextWindowSeconds: 180,
        retrievalQueryWindowSeconds: 900,
      },
    }));

    const result = service.ensureSeeded();

    assert.equal(result.complete, true);
    const saved = JSON.parse(db.modes.find(row => row.id === 'mode_builtin_sales').settings_json);
    assert.equal(saved.triggerConfig.fastModelGate.transcriptWindow, 211);
    assert.equal(saved.triggerConfig.bigModel.transcriptWindow, 733);
    assert.equal(saved.transcriptPolicy.fastGateWindowSeconds, 211);
    assert.equal(saved.transcriptPolicy.answerContextWindowSeconds, 733);
  });

  test('runtime snapshots ignore legacy trigger configs after migration', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    // Simulate a settings blob the v21 DB migration already completed: the
    // saved v2 triggerConfig is the only source of truth at runtime.
    db.modes.push(salesRowWithSavedSettings({
      schemaVersion: 2,
      modeKind: 'sales',
      templateType: 'sales',
      userPrompt: 'Ruthlessly concise.',
      triggerConfig: {
        enabled: true,
        criteria: [],
        fastModelGate: {
          enabled: true,
          model: 'migrated/model',
          gatePrompt: 'MIGRATED_GATE_PROMPT',
          transcriptWindow: 60,
        },
        bigModel: {
          transcriptWindow: 420,
          cooldown: 5000,
        },
        debounceMs: 500,
      },
      transcriptPolicy: {
        fastGateWindowSeconds: 60,
        answerContextWindowSeconds: 420,
        retrievalQueryWindowSeconds: 240,
      },
    }));

    const snapshot = service.getRuntimeSnapshot('mode_builtin_sales');

    assert.equal(snapshot.triggerConfig.bigModel.transcriptWindow, 420);
    assert.equal(snapshot.triggerConfig.fastModelGate.gatePrompt, 'MIGRATED_GATE_PROMPT');
    assert.equal(snapshot.prompt.userPrompt, 'Ruthlessly concise.');
    assert.equal('legacyTriggerConfig' in snapshot, false);
  });

  test('seed migration backfills built-in dynamic actions only when the key is ABSENT (legacy blob)', () => {
    const db = makeDb();
    const service = new ModePresetService(db);

    // A legacy saved blob (written before dynamicActions existed) carries no
    // dynamicActions key at all — that is the migration case the backfill exists
    // for.
    const legacy = {
      schemaVersion: 2,
      modeKind: 'sales',
      templateType: 'sales',
      systemPrompt: 'old sales prompt',
      userPrompt: '',
    };
    db.modes.push(salesRowWithSavedSettings(legacy));

    const result = service.ensureSeeded();

    assert.equal(result.complete, true);
    const saved = JSON.parse(db.modes.find(row => row.id === 'mode_builtin_sales').settings_json);
    assert.ok(saved.dynamicActions.some(action => action.type === 'pricing_objection'),
      'absent dynamicActions on a built-in row must backfill from the factory preset');
  });

  test('an explicitly saved EMPTY dynamicActions array on a built-in mode is authoritative and survives restart seeding', () => {
    const db = makeDb();
    const service = new ModePresetService(db);

    // The settings UI lets the user delete every jump-in trigger from a
    // built-in mode; the save path persists `dynamicActions: []`. Startup's
    // ensureSeeded() must not "heal" that back to the factory actions.
    db.modes.push(salesRowWithSavedSettings({
      schemaVersion: 2,
      modeKind: 'sales',
      templateType: 'sales',
      systemPrompt: 'old sales prompt',
      userPrompt: '',
      dynamicActions: [],
    }));

    const result = service.ensureSeeded();

    assert.equal(result.complete, true);
    const saved = JSON.parse(db.modes.find(row => row.id === 'mode_builtin_sales').settings_json);
    assert.deepEqual(saved.dynamicActions, [],
      'explicitly saved empty dynamicActions is user data — never resurrect factory triggers over it');
  });

  test('resetToPreset replaces persisted note-section rows with the preset summary sections', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Campaign' }).mode;
    const presetTitles = ['Scene state', 'Rulings and consequences', 'NPCs and secrets', 'Pacing and next beats'];
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title), presetTitles,
      'createFromPreset seeds the preset sections as rows (test precondition)');

    // The user customized the note section rows post-creation. The runtime
    // adapter prefers nonempty note-section rows over settings.summarySections,
    // so the custom row is what meeting summaries use.
    db.deleteAllNoteSections(mode.id);
    db.addNoteSection({ id: 'custom-1', modeId: mode.id, title: 'My Custom Loot Tracker', description: 'custom', sortOrder: 0 });
    assert.deepEqual(service.getRuntimeSnapshot(mode.id).summarySections.map(s => s.title), ['My Custom Loot Tracker'],
      'customized rows drive the runtime summary sections before reset (test precondition)');

    const result = service.resetToPreset(mode.id);
    assert.equal(result.success, true);

    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title), presetTitles,
      'reset must replace the persisted note-section rows exactly like a template change — otherwise the runtime keeps the customized sections');
    assert.deepEqual(service.getRuntimeSnapshot(mode.id).summarySections.map(s => s.title), presetTitles,
      'the runtime snapshot must re-resolve to the preset sections after reset');
  });

  // ── Round 16: template change / preset reset are ONE atomic transaction ──
  // Pre-fix the mode-row mutation committed BEFORE the separately-autocommitted
  // delete+inserts of replaceNoteSections, so a section failure left the row
  // mutated (new kind/settings) with stale or half-rewritten sections — and a
  // template-change retry saw templateChanged=false and REPORTED SUCCESS while
  // never repairing the sections. These tests flipped from codifying that
  // partial state (`mutations.length === 1` "legitimately landed") to the
  // atomic contract: nothing lands unless everything lands.

  test('a failed note-section rewrite rolls the WHOLE template change back — mode row and sections stay untouched', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;
    const rowBefore = { ...db.modes.find(item => item.id === mode.id) };
    const titlesBefore = db.getNoteSections(mode.id).map(section => section.title);
    assert.ok(titlesBefore.length > 0, 'seeded sections exist (test precondition)');
    db.deleteAllNoteSections = () => ({ success: false, error: 'section_delete_boom' });

    const result = service.applyLegacyModeUpdate(mode.id, { templateType: 'sales' });

    assert.equal(result?.success, false, 'a failed note-section replace must surface as a structured failure');
    assert.equal(result?.error, 'section_delete_boom');
    assert.equal(db.compositeCalls.length, 1, 'the template change rides the single composite transaction');
    assert.equal(db.mutations.length, 0, 'the mode-row mutation must NOT survive a failed section rewrite');
    const row = db.modes.find(item => item.id === mode.id);
    assert.equal(row.mode_kind, rowBefore.mode_kind, 'mode kind rolled back');
    assert.equal(row.template_type, rowBefore.template_type, 'template type rolled back');
    assert.equal(row.settings_json, rowBefore.settings_json, 'settings blob rolled back');
    assert.equal(row.preset_id, rowBefore.preset_id, 'preset identity rolled back');
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title), titlesBefore,
      'the persisted sections stay untouched on a failed rewrite');
  });

  test('a failed note-section rewrite rolls the WHOLE preset reset back — settings row and sections stay untouched', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Campaign' }).mode;
    const settingsBefore = db.modes.find(item => item.id === mode.id).settings_json;
    const titlesBefore = db.getNoteSections(mode.id).map(section => section.title);
    assert.ok(titlesBefore.length > 0, 'seeded sections exist (test precondition)');
    db.addNoteSection = () => ({ success: false, error: 'section_add_boom' });

    const result = service.resetToPreset(mode.id);

    assert.equal(result?.success, false, 'reset with a failed note-section rewrite must be a visible failure');
    assert.equal(result?.error, 'section_add_boom');
    assert.equal(db.compositeCalls.length, 1, 'the preset reset rides the single composite transaction');
    assert.equal(db.mutations.length, 0, 'the settings-reset mutation must NOT survive a failed section rewrite');
    assert.equal(db.modes.find(item => item.id === mode.id).settings_json, settingsBefore,
      'the saved settings blob stays untouched on a failed reset');
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title), titlesBefore,
      'the persisted sections stay untouched on a failed reset');
  });

  test('a template change retried after a failed section rewrite re-applies the FULL change — the retry redoes sections', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;
    // One-shot section-write failure: the first attempt fails mid-rewrite,
    // the second is clean.
    const realAdd = db.addNoteSection.bind(db);
    let failedOnce = false;
    db.addNoteSection = (section) => {
      if (!failedOnce) { failedOnce = true; return { success: false, error: 'section_add_boom' }; }
      return realAdd(section);
    };
    const dndTitles = ['Scene state', 'Rulings and consequences', 'NPCs and secrets', 'Pacing and next beats'];

    const first = service.applyLegacyModeUpdate(mode.id, { templateType: 'dnd-dm-helper' });
    assert.equal(first?.success, false, 'the injected section failure surfaces on the first attempt');

    const retry = service.applyLegacyModeUpdate(mode.id, { templateType: 'dnd-dm-helper' });
    assert.equal(retry?.success, true, 'the retry succeeds once the failure clears');
    assert.equal(db.modes.find(item => item.id === mode.id).mode_kind, 'dnd-dm-helper',
      'the retry lands the mode-row change');
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title), dndTitles,
      'the retry REDOES the section rewrite — a retry reporting success with pre-change (or missing) sections is the retry wedge');
  });

  test('template changes prefer the atomic composite write boundary when the db exposes it (round-14/15 capability check)', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;

    const result = service.applyLegacyModeUpdate(mode.id, { templateType: 'dnd-dm-helper' });

    assert.equal(result.success, true);
    assert.equal(db.compositeCalls.length, 1, 'the composite carries the row mutation + section rewrite in one call');
    const noteSections = db.compositeCalls[0].noteSections;
    assert.ok(Array.isArray(noteSections) && noteSections.length === 4, 'the composite receives the full preset section set');
    assert.ok(noteSections.every(section => typeof section.id === 'string' && section.id.startsWith('ns_')),
      'the service mints section ids at the composite boundary (identity stays out of the db)');
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title),
      ['Scene state', 'Rulings and consequences', 'NPCs and secrets', 'Pacing and next beats']);
  });

  test('legacy doubles without the composite still apply template changes through the capability fallback', () => {
    const db = makeDb();
    delete db.applyModeSettingsMutationWithNoteSections;
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;

    const result = service.applyLegacyModeUpdate(mode.id, { templateType: 'dnd-dm-helper' });

    assert.equal(result.success, true);
    assert.equal(db.modes.find(item => item.id === mode.id).mode_kind, 'dnd-dm-helper');
    assert.deepEqual(db.getNoteSections(mode.id).map(section => section.title),
      ['Scene state', 'Rulings and consequences', 'NPCs and secrets', 'Pacing and next beats'],
      'the legacy fallback still performs the section rewrite after the row mutation');
  });

  // ── Round 15: mode creation/import failures are visible, never fabricated ──
  // Pre-fix these paths called the legacy VOID createMode (silent return when
  // the db is unavailable, swallowed SQL failures), ignored the structured
  // addNoteSection result, and synthesized a successful mode payload — the IPC
  // layer could announce/select a mode row that never landed, or persist a
  // half-seeded mode.

  test('createFromPreset surfaces a create failure instead of synthesizing a successful mode', () => {
    const db = makeDb();
    db.createMode = () => ({ success: false, error: 'database_unavailable' });
    const service = new ModePresetService(db);

    const result = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Ghost' });

    assert.equal(result?.success, false, 'a failed mode create must surface as a structured failure, not a fabricated mode');
    assert.equal(result?.error, 'database_unavailable');
    assert.equal(result?.mode, undefined, 'no mode payload may be synthesized for a row that never landed');
    assert.equal(db.modes.length, 0, 'no mode row landed');
    assert.equal(db.sections.length, 0, 'note-section seeding must be gated on creation success');
  });

  test('createFromPreset propagates a note-section seed failure instead of reporting a silently half-seeded mode', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    // The mode-row create succeeds; the seed fails. Pre-fix this returned the
    // mode payload as success, persisting a mode with missing summary sections.
    db.addNoteSection = () => ({ success: false, error: 'section_add_boom' });

    const result = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Half-Seeded' });

    assert.equal(result?.success, false, 'a failed seed must surface as a structured failure');
    assert.equal(result?.error, 'section_add_boom');
  });

  test('createFromPreset prefers the transactional create+seed boundary when the db exposes it, and propagates its failure', () => {
    const db = makeDb();
    const calls = [];
    db.createModeWithNoteSections = (params) => { calls.push(params); return { success: false, error: 'tx_boom' }; };
    const service = new ModePresetService(db);

    const result = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Transactional Ghost' });

    assert.equal(result?.success, false, 'the transactional creation failure must propagate');
    assert.equal(result?.error, 'tx_boom');
    assert.equal(calls.length, 1, 'the atomic creation write boundary is preferred when available');
    assert.equal(db.modes.length, 0, 'the legacy void create must not run alongside the transactional writer');
    assert.equal(db.sections.length, 0, 'the legacy seed must not run alongside the transactional writer');
  });

  // A realistic v2 export payload: the settings blob carries summarySections
  // (normalizeModeSettings defaults them to [] when absent, so an absent key
  // would skip seeding entirely and make the gating unobservable).
  const importPayload = { format: 'iago.mode.v2', mode: { name: 'Imported', settings: { modeKind: 'sales', summarySections: [{ title: 'Account context', description: 'seeded section' }] } } };

  test('importMode surfaces a create failure instead of announcing an imported mode that never landed', () => {
    const db = makeDb();
    db.createMode = () => ({ success: false, error: 'database_unavailable' });
    const service = new ModePresetService(db);

    const result = service.importMode(importPayload);

    assert.equal(result?.success, false, 'a failed import create must surface as a structured failure');
    assert.equal(result?.error, 'database_unavailable');
    assert.equal(result?.documentContentsIncluded, false, 'failure results keep the neutral documents contract');
    assert.equal(result?.mode, undefined, 'no mode payload may be synthesized for a row that never landed');
    assert.equal(db.modes.length, 0, 'no mode row landed');
    assert.equal(db.sections.length, 0, 'note-section seeding must be gated on creation success');
  });

  test('importMode propagates a note-section seed failure as a structured failure', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    db.addNoteSection = () => ({ success: false, error: 'section_add_boom' });

    const result = service.importMode(importPayload);

    assert.equal(result?.success, false, 'a failed import seed must surface as a structured failure');
    assert.equal(result?.error, 'section_add_boom');
  });

  // ── Round 17: startup factory-mode seeding is atomic and truthful ──
  // Pre-fix ensureSeeded called createMode then looped addNoteSection, IGNORED
  // both structured failure results, and returned complete:true no matter what
  // landed — a mid-seed failure left a half-seeded built-in that every later
  // startup skipped silently. Post-fix the seed rides createModeSeeded (the
  // round-15 boundary: createModeWithNoteSections when the db exposes it), and
  // a failed seed reads complete:false + a mode_seed_failed warning.

  test('ensureSeeded prefers the transactional create+seed boundary for factory modes and reports its failure instead of silently reporting complete', () => {
    const db = makeDb();
    const calls = [];
    let failing = true;
    // The double mirrors the REAL atomic writer: mode row + sections land
    // together or not at all.
    db.createModeWithNoteSections = (params) => {
      calls.push(params);
      if (failing) return { success: false, error: 'tx_boom' };
      db.createMode(params.mode);
      for (const section of params.noteSections) db.addNoteSection({ ...section, modeId: params.mode.id });
      return { success: true };
    };
    const service = new ModePresetService(db);

    const first = service.ensureSeeded();

    assert.equal(first.complete, false,
      'a failed factory-mode seed must not read as complete (pre-fix: always complete:true)');
    assert.ok(first.warnings.some(w => w.code === 'mode_seed_failed'),
      'the failure surfaces as a seed warning');
    assert.ok(calls.length >= 1, 'the atomic creation write boundary is preferred for startup seeding');
    assert.equal(db.modes.length, 0, 'the legacy create must not run alongside the transactional writer');
    assert.equal(db.sections.length, 0, 'the legacy seed must not run alongside the transactional writer');

    // The fault clears; the idempotent creation loop retries every missing
    // built-in and converges to fully seeded.
    failing = false;
    const second = service.ensureSeeded();

    assert.equal(second.complete, true, 'the retry converges once the fault clears');
    assert.equal(second.warnings.length, 0, 'the healed seed carries no leftover warnings');
    assert.equal(db.modes.filter(row => row.is_builtin === 1).length, FACTORY_MODE_PRESETS.length,
      'every factory built-in lands on the retry');
    for (const mode of db.modes.filter(row => row.is_builtin === 1)) {
      const settings = JSON.parse(mode.settings_json);
      const sections = db.sections.filter(section => section.modeId === mode.id);
      assert.deepEqual(sections.map(section => section.title), settings.summarySections.map(section => section.title),
        `built-in ${mode.id} carries its preset's FULL note-section set (no half-seeded seed)`);
    }
  });

  test('ensureSeeded surfaces a legacy note-section seed failure as complete:false — the always-true silence is gone', () => {
    const db = makeDb(); // no createModeWithNoteSections → legacy fallback arm
    db.addNoteSection = () => ({ success: false, error: 'section_add_boom' });
    const service = new ModePresetService(db);

    const result = service.ensureSeeded();

    assert.equal(result.complete, false, 'a failed legacy seed must never silently report complete');
    assert.ok(result.warnings.some(w => w.code === 'mode_seed_failed'),
      'the legacy seed failure surfaces as a seed warning');
  });
});
