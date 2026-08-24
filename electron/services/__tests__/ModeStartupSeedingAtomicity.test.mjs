// electron/services/__tests__/ModeStartupSeedingAtomicity.test.mjs
//
// Startup factory-mode seeding (ModePresetService.ensureSeeded) must seed each
// missing built-in mode ATOMICALLY and TRUTHFULLY: the mode row and its full
// note-section set land in ONE transaction or not at all (the round-15
// createModeWithNoteSections composite shape; deleteMode's round-14 atomic
// discipline), and a failed seed surfaces as complete:false + a seed warning
// instead of the historical always-true complete flag.
//
// Pre-fix shape (the round-17 finding):
//   ensureSeeded called this.db.createMode(...) (its own autocommitted INSERT)
//   then looped this.db.addNoteSection(...) as separately-autocommitted
//   INSERTs, IGNORING every structured failure result, and returned
//   { complete: true } unconditionally. A crash or transient section-write
//   failure left the built-in mode row behind with a partial note-section set,
//   and every later startup saw the row, skipped the creation loop, and kept
//   serving the half-seeded mode forever — invisibly.
//
// Fault injection: a BEFORE INSERT trigger on mode_note_sections that
// RAISE(ABORT)s every seed insert (same house pattern as
// ModeTemplateChangeAtomicity.test.mjs). Pre-fix the mode-row insert does not
// trip the trigger, so the row lands while every section insert fails — the
// exact permanently-stuck partial state the finding describes. Post-fix the
// composite transaction aborts as a whole: NOTHING lands, the failure reads
// complete:false + mode_seed_failed, and the next ensureSeeded run (fault
// cleared) converges every built-in to fully seeded.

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
// Precedent: ModePresetIdentityPersistence.test.mjs / ModeTemplateChangeAtomicity.
const electronStub = {
  app: {
    isPackaged: false,
    getPath: () => fs.mkdtempSync(path.join(os.tmpdir(), 'iago-startup-seeding-userdata-')),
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
const modeKindPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeKind.js');

const { DatabaseManager } = await import(pathToFileURL(dmModulePath).href);
const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
const { FACTORY_MODE_PRESETS } = await import(pathToFileURL(factoryPath).href);
const { classifyLegacyModeRow } = await import(pathToFileURL(modeKindPath).href);

// Self-skip under a runner whose ABI cannot load the native module (plain
// node), matching ModePresetIdentityPersistence.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

// Drives the REAL DatabaseManager (writer included) over a real better-sqlite3
// database with the full production migration chain — no fake write path.
// Precedent: ModeTemplateChangeAtomicity.test.mjs provisionRealDb().
function provisionRealDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-startup-seeding-'));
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

// The injected fault: every note-section INSERT aborts. Pre-fix the mode-row
// INSERT never trips it, so the row commits while every section insert fails —
// the permanently-stuck half-seeded built-in made observable.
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

function sectionTitles(db, modeId) {
  return db.prepare('SELECT title FROM mode_note_sections WHERE mode_id = ? ORDER BY sort_order ASC').all(modeId)
    .map(row => row.title);
}

function builtinStableId(preset) {
  return `mode_builtin_${preset.id.replace(/[^a-z0-9]+/g, '_')}`;
}

// The production migration chain pre-seeds a legacy General built-in
// (mode_general_default), so `general` is the one factory kind ensureSeeded
// does NOT create a mode_builtin_* row for. Coverage is asserted through the
// same classifier the service uses, legacy rows included; only the rows
// ensureSeeded itself creates get the full-section-set assertion.
function builtinCoveredKinds(db) {
  const kinds = new Set();
  for (const row of db.prepare('SELECT * FROM modes').all()) {
    const classification = classifyLegacyModeRow(row);
    if (classification.ownership === 'builtin') kinds.add(classification.modeKind);
  }
  return kinds;
}

function serviceSeededBuiltinRows(db) {
  return db.prepare("SELECT id, mode_kind FROM modes WHERE id LIKE 'mode_builtin_%' ORDER BY id ASC").all();
}

function assertEveryBuiltinFullySeeded(db, label) {
  const covered = builtinCoveredKinds(db);
  for (const preset of FACTORY_MODE_PRESETS) {
    assert.ok(covered.has(preset.modeKind),
      `${label}: factory kind ${preset.modeKind} is covered by a builtin-classified mode`);
  }
  for (const row of serviceSeededBuiltinRows(db)) {
    const preset = FACTORY_MODE_PRESETS.find(p => p.modeKind === row.mode_kind);
    assert.ok(preset, `${label}: service-seeded ${row.id} maps to a factory preset`);
    assert.deepEqual(sectionTitles(db, row.id), preset.settings.summarySections.map(s => s.title),
      `${label}: ${row.id} carries the preset's FULL note-section set (no half-seeded seed)`);
  }
}

describe('startup factory-mode seeding atomicity (real DatabaseManager transaction)', { skip: sqliteAvailable ? false : 'better-sqlite3 needs the Electron-ABI runner' }, () => {

  test('a fresh startup seeds every factory built-in with its full note-section set, completely and idempotently', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);

      const first = service.ensureSeeded();
      assert.equal(first.complete, true, 'a clean seed reports complete');
      assert.equal(first.warnings.length, 0, 'a clean seed carries no warnings');
      assert.ok(serviceSeededBuiltinRows(db).length >= FACTORY_MODE_PRESETS.length - 1,
        'ensureSeeded creates the stable-id built-ins (the general kind is covered by the migration-seeded legacy row)');
      assertEveryBuiltinFullySeeded(db, 'after first ensureSeeded');

      const rowsSnapshot = db.prepare('SELECT * FROM modes').all();
      const sectionsSnapshot = db.prepare('SELECT * FROM mode_note_sections').all();

      const second = service.ensureSeeded();
      assert.equal(second.complete, true, 'the idempotent re-run stays complete');
      assert.equal(second.warnings.length, 0, 'the idempotent re-run adds no warnings');
      assertEveryBuiltinFullySeeded(db, 'after second ensureSeeded');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM modes').get().n, rowsSnapshot.length,
        'the idempotent re-run creates no duplicate mode rows');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_note_sections').get().n, sectionsSnapshot.length,
        'the idempotent re-run creates no duplicate note sections');
    } finally {
      db.close();
    }
  });

  test('an injected note-section write failure mid-seeding lands NOTHING, reports complete:false, and the next run heals every built-in', () => {
    const { db, dm } = provisionRealDb();
    try {
      const service = new ModePresetService(dm);

      installSectionInsertFault(db);
      const first = service.ensureSeeded();

      assert.equal(first.complete, false,
        'a failed factory-mode seed must never read as complete (pre-fix: always complete:true)');
      assert.ok(first.warnings.some(w => w.code === 'mode_seed_failed'),
        'the failure surfaces as a seed warning, not silence');
      assert.equal(serviceSeededBuiltinRows(db).length, 0,
        'NO service-seeded built-in row may survive a failed seed — pre-fix every row landed with zero sections and stuck forever');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mode_note_sections WHERE mode_id LIKE 'mode_builtin_%'").get().n, 0,
        'no orphan seed section may land without its mode');

      // The fault clears; the next startup's idempotent creation loop retries
      // every missing built-in atomically and converges to fully seeded.
      dropSectionInsertFault(db);
      const second = service.ensureSeeded();

      assert.equal(second.complete, true, 'the retried seed converges once the fault clears');
      assert.equal(second.warnings.length, 0, 'the healed seed carries no leftover warnings');
      assertEveryBuiltinFullySeeded(db, 'after healing ensureSeeded');
    } finally {
      db.close();
    }
  });
});
