import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servicePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModePresetService.js');

const { ModePresetService } = await import(pathToFileURL(servicePath).href);

function makeDb() {
  const db = {
    modes: [],
    sections: [],
    presets: [],
    mutations: [],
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

  test('applyLegacyModeUpdate surfaces a note-section replace failure on template change instead of reporting success', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'general', name: 'General-ish' }).mode;
    // The mode-row mutation itself succeeds; the note-section replace fails.
    // Under the swallowed-void contract this returned {success:true}, leaving a
    // half-applied template change that reported success.
    db.deleteAllNoteSections = () => ({ success: false, error: 'section_delete_boom' });

    const result = service.applyLegacyModeUpdate(mode.id, { templateType: 'sales' });

    assert.equal(result?.success, false, 'a failed note-section replace must surface as a structured failure');
    assert.equal(result?.error, 'section_delete_boom');
    assert.equal(db.mutations.length, 1, 'the mode-row mutation legitimately landed — the failure is the section rewrite');
  });

  test('resetToPreset surfaces a note-section add failure instead of reporting success', () => {
    const db = makeDb();
    const service = new ModePresetService(db);
    const mode = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Campaign' }).mode;
    db.addNoteSection = () => ({ success: false, error: 'section_add_boom' });

    const result = service.resetToPreset(mode.id);

    assert.equal(result?.success, false, 'reset with a failed note-section rewrite must be a visible failure');
    assert.equal(result?.error, 'section_add_boom');
    assert.equal(db.mutations.length, 1, 'the mode-row mutation legitimately landed — the failure is the section rewrite');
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
});
