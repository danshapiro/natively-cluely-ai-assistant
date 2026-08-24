// electron/services/__tests__/ModeTemplateChangeAtomicity.test.mjs
//
// A mode template change and a preset reset must be ONE atomic write
// end-to-end: the revisioned mode-row mutation (settings blob, kind, preset
// identity) and the wholesale note-section replacement land in ONE SQLite
// transaction or not at all (deleteMode's round-14 atomic discipline;
// createModeWithNoteSections' round-15 composite shape).
//
// Pre-fix commit order (the round-16 finding):
//   ModePresetService.applyLegacyModeUpdate committed
//   `this.db.applyModeSettingsMutation({ ... })` FIRST (its own transaction
//   in DatabaseManager), then ran `this.replaceNoteSections(id, ...)` as
//   separately-autocommitted DELETE + INSERTs. resetToPreset had the same
//   shape. A section-write failure therefore returned {success:false} AFTER
//   the mode kind/settings had already landed — mode_kind said "sales" while
//   the persisted sections still served the old template — and a
//   template-change retry computed `templateChanged === false` against the
//   already-mutated row, skipped the section rewrite, and REPORTED SUCCESS
//   with permanently mismatched sections (the retry wedge).
//
// Fault injection: a BEFORE INSERT trigger on mode_note_sections that
// RAISE(ABORT)s every seed insert. The mode-row mutation does not trip the
// trigger, so pre-fix the row lands while the section rewrite fails — the
// exact partial state the finding describes. Post-fix the composite
// transaction aborts as a whole: row, settings, identity, and sections ALL
// survive untouched, and a retry after the fault clears applies the full
// change (row + sections) because nothing pre-landed.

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
// Precedent: ModePresetIdentityPersistence.test.mjs / ModeDataSafetyMigration.
const electronStub = {
  app: {
    isPackaged: false,
    getPath: () => fs.mkdtempSync(path.join(os.tmpdir(), 'iago-template-atomicity-userdata-')),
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
const factoryPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/factoryModePresets.js');

const { DatabaseManager } = await import(pathToFileURL(dmModulePath).href);
const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
const { getFactoryPreset } = await import(pathToFileURL(factoryPath).href);

// Self-skip under a runner whose ABI cannot load the native module (plain
// node), matching ModePresetIdentityPersistence.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

// Drives the REAL DatabaseManager (writer included) over a real better-sqlite3
// database with the full production migration chain — no fake write path.
// Precedent: ModePresetIdentityPersistence.test.mjs provisionRealDb().
function provisionRealDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-template-atomicity-'));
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

// The injected fault: every note-section INSERT aborts. The mode-row UPDATE
// never trips it, so pre-fix the mutation commits while the section rewrite
// cannot — the partial-state window made observable.
function installSectionInsertFault(db) {
  db.exec(`
    CREATE TRIGGER fail_note_section_insert
    BEFORE INSERT ON mode_note_sections
    BEGIN
      SELECT RAISE(ABORT, 'injected_note_section_insert_failure');
    END;
  `);
}

function dropSectionInsertFault(db) {
  db.exec('DROP TRIGGER IF EXISTS fail_note_section_insert');
}

function readModeRow(db, modeId) {
  return db.prepare('SELECT * FROM modes WHERE id = ?').get(modeId);
}

function sectionTitles(db, modeId) {
  return db.prepare('SELECT title FROM mode_note_sections WHERE mode_id = ? ORDER BY sort_order ASC').all(modeId)
    .map(row => row.title);
}

const DND_SECTION_TITLES = ['Scene state', 'Rulings and consequences', 'NPCs and secrets', 'Pacing and next beats'];

describe('mode template change / preset reset atomicity (real DatabaseManager transaction)', { skip: sqliteAvailable ? false : 'better-sqlite3 needs the Electron-ABI runner' }, () => {

  test('a failed section rewrite rolls the whole template change back — mode row, settings, identity, and sections untouched', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);
      const created = service.createFromPreset({ presetId: 'general', name: 'Atomic Template Victim' });
      assert.equal(created.success, true, 'creation must land (test precondition)');
      const modeId = created.mode.id;
      const generalPreset = getFactoryPreset('general');
      const titlesBefore = sectionTitles(db, modeId);
      assert.deepEqual(titlesBefore, generalPreset.settings.summarySections.map(s => s.title),
        'creation seeds the general preset sections (test precondition)');

      installSectionInsertFault(db);
      const result = service.applyLegacyModeUpdate(modeId, { templateType: 'sales' });

      assert.equal(result?.success, false, 'a failed section rewrite must surface as a structured failure');
      assert.match(String(result?.error ?? ''), /injected_note_section_insert_failure|note_section/i,
        'the failure carries the underlying section-write error');
      const row = readModeRow(db, modeId);
      assert.equal(row.mode_kind, 'general',
        'the mode-row mutation must NOT survive a failed section rewrite (pre-fix: kind said "sales")');
      assert.equal(row.template_type, 'general', 'template_type rolls back with the rest of the row');
      assert.equal(row.preset_id, 'general', 'preset identity rolls back with the rest of the row');
      assert.equal(JSON.parse(row.settings_json).modeKind, 'general', 'the settings blob rolls back with the row');
      assert.deepEqual(sectionTitles(db, modeId), titlesBefore,
        'the persisted sections stay untouched on a failed rewrite');
    } finally {
      db.close();
    }
  });

  test('a template change retried after a failed section rewrite re-applies the FULL change — success AND repaired sections', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);
      const created = service.createFromPreset({ presetId: 'general', name: 'Atomic Retry Victim' });
      assert.equal(created.success, true, 'creation must land (test precondition)');
      const modeId = created.mode.id;
      const dndPreset = getFactoryPreset('dnd-dm-helper');
      const dndTitles = dndPreset.settings.summarySections.map(s => s.title);

      installSectionInsertFault(db);
      const first = service.applyLegacyModeUpdate(modeId, { templateType: 'dnd-dm-helper' });
      assert.equal(first?.success, false, 'the injected section failure surfaces on the first attempt');

      // The fault clears; the SAME template change is retried. Pre-fix the
      // first attempt had already mutated the row, so the retry computed
      // templateChanged === false, skipped the section rewrite entirely, and
      // reported success with the section set permanently stuck (empty: the
      // pre-fix delete had succeeded before the inserts aborted).
      dropSectionInsertFault(db);
      const retry = service.applyLegacyModeUpdate(modeId, { templateType: 'dnd-dm-helper' });

      assert.equal(retry?.success, true, 'the retry succeeds once the fault clears');
      const row = readModeRow(db, modeId);
      assert.equal(row.mode_kind, 'dnd-dm-helper', 'the retry lands the mode-row change');
      assert.equal(row.preset_id, 'dnd-dm-helper', 'the retry lands the preset identity');
      assert.deepEqual(sectionTitles(db, modeId), dndTitles,
        'the retry REDOES the section rewrite — a success ack with pre-change (or empty) sections is the retry wedge');
    } finally {
      db.close();
    }
  });

  test('a failed section rewrite rolls the whole preset reset back — customized settings and sections untouched', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);
      const created = service.createFromPreset({ presetId: 'dnd-dm-helper', name: 'Atomic Reset Victim' });
      assert.equal(created.success, true, 'creation must land (test precondition)');
      const modeId = created.mode.id;
      const customized = service.updateSettings(modeId, { userPrompt: 'SENTINEL keep the vampire a secret' });
      assert.equal(customized.success, true, 'customization must land (test precondition)');
      const settingsBefore = readModeRow(db, modeId).settings_json;
      const titlesBefore = sectionTitles(db, modeId);

      installSectionInsertFault(db);
      const result = service.resetToPreset(modeId);

      assert.equal(result?.success, false, 'a failed section rewrite must surface as a structured failure');
      assert.match(String(result?.error ?? ''), /injected_note_section_insert_failure|note_section/i,
        'the failure carries the underlying section-write error');
      const row = readModeRow(db, modeId);
      assert.equal(row.settings_json, settingsBefore,
        'the settings-reset mutation must NOT survive a failed section rewrite (pre-fix: the factory clone had replaced it)');
      assert.equal(JSON.parse(row.settings_json).userPrompt, 'SENTINEL keep the vampire a secret',
        'user edits survive a failed reset');
      assert.deepEqual(sectionTitles(db, modeId), titlesBefore,
        'the persisted sections stay untouched on a failed reset');

      // Once the fault clears the same reset succeeds atomically.
      dropSectionInsertFault(db);
      const retry = service.resetToPreset(modeId);
      assert.equal(retry?.success, true, 'the retried reset succeeds once the fault clears');
      assert.equal(JSON.parse(readModeRow(db, modeId).settings_json).userPrompt, '',
        'the retried reset restores the factory prompt');
      assert.deepEqual(sectionTitles(db, modeId), DND_SECTION_TITLES,
        'the retried reset restores the factory sections');
    } finally {
      db.close();
    }
  });
});
