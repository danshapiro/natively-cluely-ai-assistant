import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Stub `electron` in the CJS cache BEFORE importing any dist bundle below, so
// lazy DatabaseManager construction lands on a throwaway temp userData dir.
// Precedent: ModeDataSafetyMigration.test.mjs / ModesManager.test.mjs.
const electronStub = {
  app: {
    isPackaged: false,
    getPath: () => fs.mkdtempSync(path.join(os.tmpdir(), 'iago-preset-identity-userdata-')),
    getName: () => 'iago-test',
    getVersion: () => '0.0.0-test',
  },
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
require.cache.electron = electronStubModule;
try { require.cache[require.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const dmModulePath = path.resolve(__dirname, '../../../dist-electron/electron/db/DatabaseManager.js');
const presetServicePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModePresetService.js');
const modeKindPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeKind.js');
const factoryPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/factoryModePresets.js');

const { DatabaseManager } = await import(pathToFileURL(dmModulePath).href);
const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
const { classifyLegacyModeRow } = await import(pathToFileURL(modeKindPath).href);
const { getFactoryPreset } = await import(pathToFileURL(factoryPath).href);

// Self-skip under a runner whose ABI cannot load the native module (plain
// node), matching ModeDataSafetyMigration.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

// Drives the REAL DatabaseManager (writer included) over a real better-sqlite3
// database with the full production migration chain — no fake write path.
// Precedent: ModeDataSafetyMigration.test.mjs newDM().
function provisionRealDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-preset-identity-'));
  const dbPath = path.join(dir, 'iago.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.dbPath = dbPath;
  dm.ensuredDims = new Set();
  dm.runMigrations();
  return { db, dm, dbPath };
}

function seedFactorySalesMode(dm) {
  const preset = getFactoryPreset('sales');
  dm.createMode({
    id: 'mode_builtin_sales',
    name: 'Sales',
    templateType: 'sales',
    userPrompt: preset.settings.userPrompt,
    settingsJson: JSON.stringify(preset.settings),
    presetId: 'sales',
    presetVersion: preset.version,
    isBuiltin: true,
    modeKind: 'sales',
    description: preset.description,
    icon: preset.icon,
  });
}

function readModeRow(db, modeId) {
  return db.prepare('SELECT * FROM modes WHERE id = ?').get(modeId);
}

describe('mode preset identity persistence (real DatabaseManager writer)', { skip: sqliteAvailable ? false : 'better-sqlite3 needs the Electron-ABI runner' }, () => {

  test('an ordinary updateSettings mutation on a factory mode leaves preset_id intact', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      const service = new ModePresetService(dm);
      // The ordinary settings-save path (modeSettingsSaveQueue → IPC →
      // ModePresetService.updateSettings) does not carry preset identity at
      // all: the mutation argument omits presetId.
      const result = service.updateSettings('mode_builtin_sales', { userPrompt: 'Be briefly ruthless.' });
      assert.equal(result.success, true);

      const row = readModeRow(db, 'mode_builtin_sales');
      assert.equal(row.preset_id, 'sales',
        'an ordinary settings edit must not erase the factory mode\'s durable preset identity');
      assert.equal(row.preset_version, getFactoryPreset('sales').version);
      assert.equal(row.is_builtin, 1);
      assert.equal(JSON.parse(row.settings_json).userPrompt, 'Be briefly ruthless.');
    } finally {
      db.close();
    }
  });

  test('classifyLegacyModeRow still classifies the edited factory row as builtin-owned', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      const service = new ModePresetService(dm);
      service.updateSettings('mode_builtin_sales', { userPrompt: 'Paint it red.' });

      const row = readModeRow(db, 'mode_builtin_sales');
      const classification = classifyLegacyModeRow(row);
      assert.equal(classification.ownership, 'builtin',
        `edited factory row must stay builtin-owned (got ${classification.ownership} via ${classification.reason})`);
      assert.equal(classification.reason, 'stable_preset_metadata');
    } finally {
      db.close();
    }
  });

  test('writer semantics: undefined presetId is untouched, explicit null clears, a value sets', () => {
    const { db, dm } = provisionRealDb();
    try {
      const preset = getFactoryPreset('general');
      dm.createMode({
        id: 'mode_user_1',
        name: 'User Mode',
        templateType: 'general',
        userPrompt: '',
        settingsJson: JSON.stringify(preset.settings),
        presetId: null,
        presetVersion: 0,
        isBuiltin: false,
        modeKind: 'general',
      });

      // Explicit value SETS the identity.
      let result = dm.applyModeSettingsMutation({
        modeId: 'mode_user_1',
        settingsJson: JSON.stringify(preset.settings),
        presetId: 'lecture',
        presetVersion: getFactoryPreset('lecture').version,
      });
      assert.equal(result.success, true);
      assert.equal(readModeRow(db, 'mode_user_1').preset_id, 'lecture');

      // Undefined leaves the column UNTOUCHED (ordinary edits never carry it).
      result = dm.applyModeSettingsMutation({
        modeId: 'mode_user_1',
        settingsJson: JSON.stringify({ ...preset.settings, userPrompt: 'no preset arg' }),
      });
      assert.equal(result.success, true);
      assert.equal(readModeRow(db, 'mode_user_1').preset_id, 'lecture',
        'omitting presetId must preserve the durable column value');

      // Explicit null CLEARS the identity (deliberate clear).
      result = dm.applyModeSettingsMutation({
        modeId: 'mode_user_1',
        settingsJson: JSON.stringify(preset.settings),
        presetId: null,
        presetVersion: 0,
      });
      assert.equal(result.success, true);
      assert.equal(readModeRow(db, 'mode_user_1').preset_id, null);

      // A subsequent undefined edit does not resurrect the cleared identity.
      result = dm.applyModeSettingsMutation({
        modeId: 'mode_user_1',
        settingsJson: JSON.stringify(preset.settings),
      });
      assert.equal(result.success, true);
      assert.equal(readModeRow(db, 'mode_user_1').preset_id, null,
        'a deliberately cleared identity must stay cleared under ordinary edits');
    } finally {
      db.close();
    }
  });

  test('a rename-only legacy update (authoring seam) preserves preset identity', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      const service = new ModePresetService(dm);
      // applyLegacyModeUpdate passes presetId: undefined when the template did
      // not change — rename/description/prompt-only edits must not touch the
      // durable preset pointer.
      const result = service.applyLegacyModeUpdate('mode_builtin_sales', { name: 'Sales (East)' });
      assert.equal(result.success, true);
      const row = readModeRow(db, 'mode_builtin_sales');
      assert.equal(row.name, 'Sales (East)');
      assert.equal(row.preset_id, 'sales',
        'a rename-only edit must not erase preset identity');
      assert.equal(classifyLegacyModeRow(row).ownership, 'builtin');
    } finally {
      db.close();
    }
  });

  test('a template change re-points preset identity to the new factory preset', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      const service = new ModePresetService(dm);
      const result = service.applyLegacyModeUpdate('mode_builtin_sales', { templateType: 'dnd-dm-helper' });
      assert.equal(result.success, true);
      const row = readModeRow(db, 'mode_builtin_sales');
      assert.equal(row.preset_id, 'dnd-dm-helper');
      assert.equal(row.preset_version, getFactoryPreset('dnd-dm-helper').version);
      assert.equal(classifyLegacyModeRow(row).ownership, 'builtin');
    } finally {
      db.close();
    }
  });

  test('resetToPreset explicitly restores preset identity', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      const service = new ModePresetService(dm);
      // Deliberately clear the identity via the explicit-null writer seam.
      dm.applyModeSettingsMutation({ modeId: 'mode_builtin_sales', settingsJson: '{}', presetId: null, presetVersion: 0 });
      assert.equal(readModeRow(db, 'mode_builtin_sales').preset_id, null, 'test precondition: identity cleared');

      const result = service.resetToPreset('mode_builtin_sales');
      assert.equal(result.success, true);
      const row = readModeRow(db, 'mode_builtin_sales');
      assert.equal(row.preset_id, 'sales');
      assert.equal(classifyLegacyModeRow(row).ownership, 'builtin');
    } finally {
      db.close();
    }
  });

  test('a user-mode created from a preset keeps its provenance pointer under ordinary edits', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);
      const created = service.createFromPreset({ presetId: 'sales', name: 'My Sales Variant' });
      assert.equal(created.success, true, 'creation must land (test precondition)');
      assert.equal(readModeRow(db, created.mode.id).preset_id, 'sales', 'test precondition: provenance pointer set at creation');
      assert.equal(classifyLegacyModeRow(readModeRow(db, created.mode.id)).ownership, 'user',
        'a createFromPreset row is user-owned (is_builtin=0) even with a provenance pointer');

      const result = service.updateSettings(created.mode.id, { userPrompt: 'shorter answers please' });
      assert.equal(result.success, true);
      const row = readModeRow(db, created.mode.id);
      assert.equal(row.preset_id, 'sales',
        'ordinary edits on a user mode must preserve the provenance pointer');
      assert.equal(classifyLegacyModeRow(row).ownership, 'user');
    } finally {
      db.close();
    }
  });

  test('duplicating a factory mode yields a user-owned, preset-unlinked copy (plan copy rules)', () => {
    const { db, dm } = provisionRealDb();
    try {
      seedFactorySalesMode(dm);
      dm.addNoteSection({ id: 'ns_src_1', modeId: 'mode_builtin_sales', title: 'Account context', description: 'd', sortOrder: 0 });
      // Same call the ModesManager.duplicateMode service issues (Task 5): the
      // duplicate copies settings/sections/doc links but is "always inactive,
      // never builtin, never preset-linked".
      dm.duplicateModeWithDocuments({
        sourceModeId: 'mode_builtin_sales',
        targetMode: {
          id: 'mode_copy_1',
          name: 'Sales Copy',
          templateType: 'sales',
          userPrompt: 'copy prompt',
          settingsJson: readModeRow(db, 'mode_builtin_sales').settings_json,
          modeKind: 'sales',
          description: '',
          icon: '',
        },
        noteSections: [{ title: 'Account context', description: 'd', sortOrder: 0 }],
      });
      const copy = readModeRow(db, 'mode_copy_1');
      assert.equal(copy.is_active, 0);
      assert.equal(copy.is_builtin, 0);
      assert.equal(copy.preset_id, null, 'plan copy rules: duplicate carries prompts/sections/documents, never preset identity');
      assert.equal(copy.preset_version, 0);
      assert.deepEqual(classifyLegacyModeRow(copy), { ownership: 'user', modeKind: 'sales', reason: 'legacy_identity_is_mutable' });
      // The source row is untouched.
      assert.equal(readModeRow(db, 'mode_builtin_sales').preset_id, 'sales');
    } finally {
      db.close();
    }
  });

  test('ensureSeeded repair keeps writing explicit preset identity and the seed stays idempotent', () => {
    const { db, dm } = provisionRealDb();
    try {
      // A builtin row with a legacy settings blob (no dynamicActions key) is
      // the ensureSeeded repair/backfill case: the seed writer passes presetId
      // EXPLICITLY (fallback.id for builtin-owned rows).
      const legacyBlob = {
        schemaVersion: 2,
        modeKind: 'sales',
        templateType: 'sales',
        systemPrompt: 'old sales prompt',
        userPrompt: '',
      };
      const preset = getFactoryPreset('sales');
      dm.createMode({
        id: 'mode_builtin_sales',
        name: 'Sales',
        templateType: 'sales',
        userPrompt: '',
        settingsJson: JSON.stringify(legacyBlob),
        presetId: 'sales',
        presetVersion: 0,
        isBuiltin: true,
        modeKind: 'sales',
        description: preset.description,
        icon: preset.icon,
      });
      const service = new ModePresetService(dm);
      const seeded = service.ensureSeeded();
      assert.equal(seeded.complete, true);
      const row = readModeRow(db, 'mode_builtin_sales');
      assert.equal(row.preset_id, 'sales');
      assert.equal(classifyLegacyModeRow(row).ownership, 'builtin');
      assert.ok(JSON.parse(row.settings_json).dynamicActions.length > 0, 'backfill landed (test precondition)');
    } finally {
      db.close();
    }
  });
});
