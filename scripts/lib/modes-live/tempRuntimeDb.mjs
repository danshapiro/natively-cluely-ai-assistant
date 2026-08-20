// scripts/lib/modes-live/tempRuntimeDb.mjs
//
// Temporary mode runtime on a private better-sqlite3 handle for the modes
// live pipeline verification (modes/profile unification, Task 10).
//
// Hard rule (plan Step 3 item 8): the harness NEVER touches
// DatabaseManager.getInstance() or electron.app. Everything here runs on an
// in-memory DB the caller owns. The document layer uses the REAL
// ModeDocumentRepository / ModeDocumentStore through their public
// dependency-injected constructors, driving the same FK + pinned-budget
// invariants production has (`mode_documents.mode_id REFERENCES modes(id)` —
// so the modes row lands BEFORE any document link).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);

function distEntry(rel) {
  return path.join(repoRoot, 'dist-electron', 'electron', ...rel.split('/'));
}

/**
 * The minimal mode runtime schema the repository + runtime snapshot readers
 * need: `modes` (all columns the runtime/repository SELECT), then
 * `mode_note_sections`, then the shared document schema via the production
 * ensureModeDocumentSchema(). Foreign keys are ON so the FK regression test
 * means something.
 */
export function createModesLivePipelineTempDb() {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.pragma('journal_mode = MEMORY');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS modes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_type TEXT NOT NULL DEFAULT 'general',
      custom_context TEXT NOT NULL DEFAULT '',
      user_prompt TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      settings_json TEXT,
      settings_revision INTEGER NOT NULL DEFAULT 0,
      preset_id TEXT,
      preset_version INTEGER NOT NULL DEFAULT 0,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      mode_kind TEXT,
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS mode_note_sections (
      id TEXT PRIMARY KEY,
      mode_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      compiled_prompt TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(mode_id) REFERENCES modes(id) ON DELETE CASCADE
    );
  `);
  return db;
}

/** The real document store over the injected temp handle (DI'd constructors).
 *  Compiled entries are CJS bundles, so createRequire loads them synchronously. */
export function createModeDocumentStoreForTempDb(db) {
  const { ModeDocumentRepository } = require(distEntry('services/modes/ModeDocumentRepository.js'));
  const { ModeDocumentStore } = require(distEntry('services/modes/ModeDocumentStore.js'));
  const repository = new ModeDocumentRepository(db);
  return new ModeDocumentStore(repository);
}

/**
 * Seed the active D&D-helper mode row BEFORE any documents (FK constraint).
 * Returns { id, settingsJson }.
 */
export function seedLivePipelineMode(db, modeSettings) {
  const id = 'mode_live_verify_dnd_dm_helper';
  const settingsJson = JSON.stringify(modeSettings);
  db.prepare('UPDATE modes SET is_active = 0').run();
  db.prepare(`
    INSERT INTO modes (
      id, name, template_type, custom_context, user_prompt, is_active,
      created_at, updated_at, settings_json, settings_revision,
      preset_id, preset_version, is_builtin, mode_kind, description, icon
    ) VALUES (?, ?, ?, '', ?, 1, datetime('now'), datetime('now'), ?, 0, 'dnd-dm-helper', 0, 0, ?, ?, 'castle')
  `).run(
    id,
    'Live Verify Ravenloft',
    modeSettings.templateType ?? 'dnd-dm-helper',
    modeSettings.userPrompt ?? '',
    settingsJson,
    modeSettings.modeKind ?? 'dnd-dm-helper',
    'Mode used by scripts/verify-modes-live-pipeline.mjs',
  );
  return { id, settingsJson };
}

/**
 * Duck-typed database port consumed by the ModesManager guarded runtime-deps
 * global (__iagoModesLiveRuntimeDeps). Only the read paths the live answer /
 * gate / retrieval legs use are implemented.
 */
export function makeModesRuntimeDeps(db) {
  return {
    database: {
      getModes() {
        return db.prepare('SELECT * FROM modes ORDER BY created_at ASC').all();
      },
      getActiveMode() {
        return db.prepare('SELECT * FROM modes WHERE is_active = 1 LIMIT 1').get() ?? null;
      },
      getNoteSections(modeId) {
        return db.prepare('SELECT * FROM mode_note_sections WHERE mode_id = ? ORDER BY sort_order ASC, created_at ASC').all(modeId);
      },
    },
  };
}
