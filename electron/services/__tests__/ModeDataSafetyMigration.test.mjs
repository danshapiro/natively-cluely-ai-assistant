import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import Module from 'node:module';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Stub `electron` in the CJS cache BEFORE importing any dist bundle below so
// the DatabaseManager constructor (lazily run in the Task 6
// IAGO_E2E_USER_DATA test) lands on a throwaway temp userData dir — and so
// appIdentity's userData setPath can be observed. Precedent:
// ModesManager.test.mjs.
const electronSetPaths = new Map();
const electronDefaults = {
  appData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-task6-appdata-')),
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-task6-userdata-')),
};
const electronStub = {
  app: {
    isPackaged: false,
    getPath: (name) => electronSetPaths.get(name) ?? electronDefaults[name] ?? os.tmpdir(),
    setPath: (name, value) => { electronSetPaths.set(name, value); },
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

const { DatabaseManager } = await import(pathToFileURL(dmModulePath).href);
const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
const { classifyLegacyModeRow } = await import(pathToFileURL(modeKindPath).href);

// Task 3: runtime retrieval over the migrated document tables.
const docRepoMod = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeDocumentRepository.js')).href);
const docStoreMod = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeDocumentStore.js')).href);
const retrieverMod = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/services/ModeContextRetriever.js')).href);

const artifactDir = process.env.TRY_ARTIFACT_DIR
  ? path.resolve(process.env.TRY_ARTIFACT_DIR, 'db')
  : null;

// Self-skip under a runner whose ABI cannot load the native module (plain
// node): keeps the npm-test failing-name baseline unchanged. Precedent:
// electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

const LEGACY_TRIGGER_CONFIG = {
  enabled: true,
  criteria: [
    { id: 'legacy-silence', type: 'silence', threshold: 12, enabled: true },
    { id: 'legacy-question', type: 'questionSignal', threshold: 0, enabled: true },
  ],
  fastModelGate: {
    enabled: true,
    model: 'legacy-fast-model',
    gatePrompt: 'LEGACY_GATE_PROMPT',
    transcriptWindow: 77,
  },
  bigModel: {
    transcriptWindow: 333,
    cooldown: 12345,
  },
  debounceMs: 987,
};

function hash(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

function stableRows(db, table, orderBy = 'id') {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return [];
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all();
}

function safetySnapshot(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const modeRows = stableRows(db, 'modes').map((row) => ({
      id: row.id,
      name: row.name,
      template_type: row.template_type,
      mode_kind: row.mode_kind ?? null,
      custom_context_hash: hash(row.custom_context),
      user_prompt_hash: hash(row.user_prompt),
      is_active: row.is_active,
      has_settings_json: typeof row.settings_json === 'string' && row.settings_json.length > 0,
      is_builtin: row.is_builtin ?? null,
    }));
    return {
      userVersion: db.pragma('user_version', { simple: true }),
      meetings: stableRows(db, 'meetings').map((row) => ({
        id: row.id,
        title: row.title,
        summary_json_hash: hash(row.summary_json),
        is_processed: row.is_processed,
        summary_status: row.summary_status,
      })),
      transcripts: stableRows(db, 'transcripts', 'id').map((row) => ({
        id: row.id,
        meeting_id: row.meeting_id,
        speaker: row.speaker,
        content_hash: hash(row.content),
        timestamp_ms: row.timestamp_ms,
      })),
      ai_interactions: stableRows(db, 'ai_interactions', 'id').map((row) => ({
        id: row.id,
        meeting_id: row.meeting_id,
        type: row.type,
        user_query_hash: hash(row.user_query),
        ai_response_hash: hash(row.ai_response),
        metadata_json_hash: hash(row.metadata_json),
      })),
      modes: modeRows,
      referenceFiles: stableRows(db, 'mode_reference_files').map((row) => ({
        id: row.id,
        mode_id: row.mode_id,
        file_name: row.file_name,
        content_hash: hash(row.content),
      })),
      referenceChunks: stableRows(db, 'mode_reference_chunks', 'file_id, chunk_index').map((row) => ({
        file_id: row.file_id,
        chunk_index: row.chunk_index,
        text_hash: hash(row.text),
        embedding_space: row.embedding_space,
      })),
      noteSections: stableRows(db, 'mode_note_sections').map((row) => ({
        id: row.id,
        mode_id: row.mode_id,
        title: row.title,
        description: row.description,
        sort_order: row.sort_order,
        compiled_prompt_hash: hash(row.compiled_prompt),
      })),
      recordings: stableRows(db, 'recordings').map((row) => ({
        id: row.id,
        meeting_id: row.meeting_id,
        path_hash: hash(row.path),
        byte_size: row.byte_size,
      })),
      presetCount: db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'mode_presets'").get().n
        ? db.prepare('SELECT count(*) AS n FROM mode_presets').get().n
        : 0,
    };
  } finally {
    db.close();
  }
}

function writeArtifact(name, value) {
  if (!artifactDir) return;
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, name), JSON.stringify(value, null, 2));
}

function seedLegacyDb(dbPath, legacyVersion = 18) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT,
        start_time INTEGER,
        duration_ms INTEGER,
        summary_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        calendar_event_id TEXT,
        source TEXT,
        is_processed INTEGER DEFAULT 1,
        embedding_provider TEXT,
        embedding_dimensions INTEGER,
        embedding_space TEXT,
        summary_status TEXT DEFAULT 'completed'
      );
      CREATE TABLE transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT,
        speaker TEXT,
        content TEXT,
        timestamp_ms INTEGER
      );
      CREATE TABLE ai_interactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT,
        type TEXT,
        timestamp INTEGER,
        user_query TEXT,
        ai_response TEXT,
        metadata_json TEXT
      );
      CREATE TABLE modes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        template_type TEXT NOT NULL DEFAULT 'general',
        custom_context TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE mode_reference_files (
        id TEXT PRIMARY KEY,
        mode_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE mode_reference_chunks (
        file_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        embedding BLOB,
        embedding_space TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (file_id, chunk_index)
      );
      CREATE TABLE mode_note_sections (
        id TEXT PRIMARY KEY,
        mode_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        compiled_prompt TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE recordings (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL,
        path TEXT NOT NULL,
        byte_size INTEGER NOT NULL
      );
      INSERT INTO meetings (id, title, start_time, duration_ms, summary_json, source, is_processed, embedding_provider, embedding_dimensions, embedding_space, summary_status)
      VALUES ('meeting_1', 'Synthetic migration safety meeting', 1000, 60000, '{"sentinel":"summary"}', 'manual', 1, 'gemini', 768, 'gemini:test:768', 'completed');
      INSERT INTO transcripts (meeting_id, speaker, content, timestamp_ms)
      VALUES ('meeting_1', 'DM', 'SYNTH_TRANSCRIPT_SENTINEL', 1100);
      INSERT INTO ai_interactions (meeting_id, type, timestamp, user_query, ai_response, metadata_json)
      VALUES ('meeting_1', 'assist', 1200, 'SYNTH_QUERY_SENTINEL', 'SYNTH_RESPONSE_SENTINEL', '{"source":"fixture"}');
      INSERT INTO modes (id, name, template_type, custom_context, is_active)
      VALUES
        ('mode_campaign', 'Renamed Campaign Sales', 'sales', 'SYNTH_CUSTOM_CONTEXT_SENTINEL', 1),
        ('mode_custom', 'Odd Custom', 'custom-table-mode', 'SYNTH_CUSTOM_MODE_SENTINEL', 0);
      INSERT INTO mode_reference_files (id, mode_id, file_name, content)
      VALUES ('file_campaign', 'mode_campaign', 'campaign.md', 'SYNTH_CAMPAIGN_DOC_SENTINEL');
      INSERT INTO mode_reference_chunks (file_id, chunk_index, text, embedding_space)
      VALUES ('file_campaign', 0, 'SYNTH_CAMPAIGN_CHUNK_SENTINEL', 'fixture-space');
      INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order, compiled_prompt)
      VALUES ('note_campaign', 'mode_campaign', 'Secrets', 'Hidden campaign continuity.', 0, 'SYNTH_COMPILED_PROMPT_SENTINEL');
      INSERT INTO recordings (id, meeting_id, path, byte_size)
      VALUES ('recording_1', 'meeting_1', '/tmp/synthetic-recording.wav', 1234);
    `);
    db.pragma(`user_version = ${Number(legacyVersion)}`);
  } finally {
    db.close();
  }
}

function applySavedModeV19Migration(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      ALTER TABLE modes ADD COLUMN settings_json TEXT;
      ALTER TABLE modes ADD COLUMN preset_id TEXT;
      ALTER TABLE modes ADD COLUMN preset_version INTEGER DEFAULT 0;
      ALTER TABLE modes ADD COLUMN is_builtin INTEGER DEFAULT 0;
      ALTER TABLE modes ADD COLUMN mode_kind TEXT;
      ALTER TABLE modes ADD COLUMN description TEXT DEFAULT '';
      ALTER TABLE modes ADD COLUMN icon TEXT DEFAULT '';
      ALTER TABLE modes ADD COLUMN updated_at TEXT;
      ALTER TABLE modes ADD COLUMN settings_revision INTEGER DEFAULT 0;
      CREATE TABLE IF NOT EXISTS mode_presets (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        mode_kind TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        settings_json TEXT NOT NULL,
        is_factory INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_modes_mode_kind ON modes(mode_kind);
      CREATE INDEX IF NOT EXISTS idx_modes_preset_id ON modes(preset_id);
      PRAGMA user_version = 19;
    `);
    db.exec("UPDATE modes SET updated_at = COALESCE(created_at, datetime('now')) WHERE updated_at IS NULL");
  } finally {
    db.close();
  }
}

function writeLegacySettingsJson(userDataDir, settingsJson) {
  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify(settingsJson));
}

function readModeSettings(dbPath, modeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT settings_json FROM modes WHERE id = ?').get(modeId);
    return JSON.parse(row.settings_json);
  } finally {
    db.close();
  }
}

// Drives the REAL DatabaseManager.runMigrations on a provisioned handle,
// without touching the electron app singleton. Precedent:
// electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs.
function newDM(db, dbPath) {
  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.dbPath = dbPath;
  dm.ensuredDims = new Set();
  return dm;
}

const V19_MODE_COLUMNS = `settings_json TEXT, preset_id TEXT, preset_version INTEGER DEFAULT 0,
  is_builtin INTEGER DEFAULT 0, mode_kind TEXT, description TEXT DEFAULT '',
  icon TEXT DEFAULT '', updated_at TEXT, settings_revision INTEGER DEFAULT 0`;

// migrateLegacyModeDb: seed a legacy modes-only DB at the given user_version,
// then run the real migration chain (settings_json legacy trigger configs come
// from the app settings.json next to the DB path, mirroring production).
function migrateLegacyModeDb({ schemaVersion = 20, modes = [], settingsJson } = {}) {
  assert.ok(Number.isInteger(schemaVersion) && schemaVersion >= 11 && schemaVersion <= 20,
    `migrateLegacyModeDb supports schemaVersion 11..20, got ${schemaVersion}`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-mode-migration-'));
  const dbPath = path.join(userDataDir, 'iago.db');
  if (settingsJson !== undefined) writeLegacySettingsJson(userDataDir, settingsJson);

  const hasV19Columns = schemaVersion >= 19;
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE transcripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id TEXT,
      speaker TEXT,
      content TEXT,
      timestamp_ms INTEGER,
      end_timestamp_ms INTEGER
    );
    CREATE TABLE modes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_type TEXT NOT NULL DEFAULT 'general',
      custom_context TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      ${hasV19Columns ? `, ${V19_MODE_COLUMNS}` : ''}
    );
    CREATE TABLE mode_note_sections (
      id TEXT PRIMARY KEY,
      mode_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      compiled_prompt TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  for (const mode of modes) {
    const row = {
      name: mode.id,
      template_type: 'general',
      custom_context: '',
      is_active: 0,
      ...mode,
    };
    const baseKeys = ['id', 'name', 'template_type', 'custom_context', 'is_active'];
    const extraKeys = hasV19Columns
      ? ['settings_json', 'preset_id', 'preset_version', 'is_builtin', 'mode_kind'].filter(k => k in row)
      : [];
    const keys = [...baseKeys, ...extraKeys];
    db.prepare(`INSERT INTO modes (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .run(...keys.map(k => row[k] ?? null));
  }
  db.pragma(`user_version = ${schemaVersion}`);
  newDM(db, dbPath).runMigrations();
  return { db, dbPath, userDataDir };
}

class FixtureModeDb {
  constructor(dbPath) {
    this.db = new Database(dbPath);
  }

  close() {
    this.db.close();
  }

  getModes() {
    return this.db.prepare('SELECT * FROM modes ORDER BY created_at ASC').all();
  }

  getModePresets() {
    return this.db.prepare('SELECT * FROM mode_presets ORDER BY is_factory DESC, category ASC, label ASC').all();
  }

  upsertModePreset(preset) {
    this.db.prepare(`
      INSERT INTO mode_presets (id, version, mode_kind, label, description, icon, category, settings_json, is_factory, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        mode_kind = excluded.mode_kind,
        label = excluded.label,
        description = excluded.description,
        icon = excluded.icon,
        category = excluded.category,
        settings_json = excluded.settings_json,
        is_factory = excluded.is_factory,
        updated_at = excluded.updated_at
    `).run(preset.id, preset.version, preset.modeKind, preset.label, preset.description, preset.icon, preset.category, preset.settingsJson, preset.isFactory ? 1 : 0);
  }

  // Mirrors DatabaseManager.applyModeSettingsMutation EXACTLY, including its
  // three-state preset identity: undefined omits the preset_id assignment
  // (durable column untouched), explicit null clears, a value sets. Fidelity
  // is proven against the real writer by
  // ModePresetIdentityPersistence.test.mjs.
  applyModeSettingsMutation(params) {
    const existing = this.db.prepare('SELECT settings_revision FROM modes WHERE id = ?').get(params.modeId);
    if (!existing) return { success: false, error: 'mode_not_found' };
    const nextRevision = Number(existing.settings_revision ?? 0) + 1;
    const presetIdSpecified = params.presetId !== undefined;
    this.db.prepare(`
      UPDATE modes
      SET
        settings_json = ?,
        user_prompt = COALESCE(?, user_prompt),
        template_type = COALESCE(?, template_type),
        mode_kind = COALESCE(?, mode_kind),
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        icon = COALESCE(?, icon),
        ${presetIdSpecified ? 'preset_id = ?,' : ''}
        preset_version = COALESCE(?, preset_version),
        updated_at = datetime('now'),
        settings_revision = ?
      WHERE id = ?
    `).run(
      params.settingsJson,
      params.userPrompt ?? null,
      params.templateType ?? null,
      params.modeKind ?? null,
      params.name ?? null,
      params.description ?? null,
      params.icon ?? null,
      ...(presetIdSpecified ? [params.presetId ?? null] : []),
      params.presetVersion ?? null,
      nextRevision,
      params.modeId,
    );
    return { success: true, revision: nextRevision };
  }

  createMode(mode) {
    this.db.prepare(`
      INSERT INTO modes (
        id, name, template_type, user_prompt, is_active,
        settings_json, preset_id, preset_version, is_builtin, mode_kind,
        description, icon, updated_at, settings_revision
      )
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 0)
    `).run(
      mode.id,
      mode.name,
      mode.templateType,
      mode.userPrompt ?? '',
      mode.settingsJson ?? null,
      mode.presetId ?? null,
      mode.presetVersion ?? 0,
      mode.isBuiltin ? 1 : 0,
      mode.modeKind ?? mode.templateType,
      mode.description ?? '',
      mode.icon ?? '',
    );
  }

  addNoteSection(section) {
    this.db.prepare(`
      INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `).run(section.id, section.modeId, section.title, section.description, section.sortOrder);
  }

  getNoteSections(modeId) {
    return this.db.prepare('SELECT * FROM mode_note_sections WHERE mode_id = ? ORDER BY sort_order ASC, created_at ASC').all(modeId);
  }
}

// Runs the full upgrade path the way production does: schema migrations first
// (which port legacy custom_context/user prompts and legacy triggerConfigs),
// then the idempotent preset/mode seeding.
function migrateAndSeed(dbPath) {
  applySavedModeV19Migration(dbPath);
  const db = new Database(dbPath);
  try {
    newDM(db, dbPath).runMigrations();
  } finally {
    db.close();
  }
  const fixtureDb = new FixtureModeDb(dbPath);
  try {
    const seedResult = new ModePresetService(fixtureDb).ensureSeeded();
    assert.equal(seedResult.complete, true);
  } finally {
    fixtureDb.close();
  }
}

test('mode migration/backfill preserves synthetic user data and ports legacy triggers', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-mode-safety-'));
  const dbPath = path.join(userDataDir, 'iago.db');
  seedLegacyDb(dbPath, 18);
  writeLegacySettingsJson(userDataDir, { triggerConfigs: { mode_campaign: LEGACY_TRIGGER_CONFIG } });
  const before = safetySnapshot(dbPath);
  writeArtifact('data-safety-before.json', before);

  migrateAndSeed(dbPath);

  const after = safetySnapshot(dbPath);
  const settings = readModeSettings(dbPath, 'mode_campaign');
  writeArtifact('data-safety-after.json', after);

  assert.equal(after.userVersion, 24);
  assert.deepEqual(after.meetings, before.meetings);
  assert.deepEqual(after.transcripts, before.transcripts);
  assert.deepEqual(after.ai_interactions, before.ai_interactions);
  // Task 6: the legacy reference tables are DROPPED by the v23 migration —
  // their content now lives only in the shared document tables (asserted
  // below by content hash).
  assert.equal(before.referenceFiles.length, 1, 'fixture seeded a legacy reference file');
  assert.equal(before.referenceChunks.length, 1, 'fixture seeded a legacy reference chunk');
  assert.equal(after.referenceFiles.length, 0, 'mode_reference_files is gone after v23');
  assert.equal(after.referenceChunks.length, 0, 'mode_reference_chunks is gone after v23');
  {
    const db = new Database(dbPath, { readonly: true });
    try {
      const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
      assert.equal(tableExists('mode_reference_files'), false);
      assert.equal(tableExists('mode_reference_chunks'), false);
      assert.equal(tableExists('mode_reference_index_state'), false);
      assert.equal(tableExists('documents'), true);
      assert.equal(tableExists('mode_documents'), true);
      const migratedDocs = db.prepare('SELECT content FROM documents').all();
      assert.ok(migratedDocs.some((doc) => hash(doc.content) === hash('SYNTH_CAMPAIGN_DOC_SENTINEL')),
        'legacy reference content survives the drop inside the documents table');
      const migratedLinks = db.prepare('SELECT * FROM mode_documents').all();
      assert.ok(migratedLinks.some((link) => link.mode_id === 'mode_campaign'),
        'the campaign mode keeps its document link');
    } finally {
      db.close();
    }
  }
  assert.deepEqual(
    after.noteSections.filter((row) => row.id === 'note_campaign'),
    before.noteSections,
  );
  assert.deepEqual(after.recordings, before.recordings);
  for (const modeId of ['mode_campaign', 'mode_custom']) {
    const beforeRow = before.modes.find((row) => row.id === modeId);
    const afterRow = after.modes.find((row) => row.id === modeId);
    assert.equal(afterRow.name, beforeRow.name, `${modeId} name preserved`);
    assert.equal(afterRow.custom_context_hash, beforeRow.custom_context_hash, `${modeId} legacy column untouched`);
    assert.equal(afterRow.user_prompt_hash, afterRow.custom_context_hash, `${modeId} user_prompt carries the legacy prompt`);
    assert.equal(afterRow.has_settings_json, true, `${modeId} gains complete settings_json`);
  }
  assert.equal(after.modes.find((row) => row.id === 'mode_campaign')?.is_active, 1);
  assert.equal(settings.userPrompt, 'SYNTH_CUSTOM_CONTEXT_SENTINEL');
  assert.equal(settings.triggerConfig.fastModelGate.model, LEGACY_TRIGGER_CONFIG.fastModelGate.model);
  assert.equal(settings.triggerConfig.fastModelGate.transcriptWindow, LEGACY_TRIGGER_CONFIG.fastModelGate.transcriptWindow);
  assert.equal(settings.triggerConfig.bigModel.cooldown, LEGACY_TRIGGER_CONFIG.bigModel.cooldown);
  assert.equal(settings.triggerConfig.debounceMs, LEGACY_TRIGGER_CONFIG.debounceMs);
  assert.equal(settings.transcriptPolicy.fastGateWindowSeconds, LEGACY_TRIGGER_CONFIG.fastModelGate.transcriptWindow);
  assert.equal(settings.transcriptPolicy.answerContextWindowSeconds, LEGACY_TRIGGER_CONFIG.bigModel.transcriptWindow);
  assert.ok(after.modes.some((row) => row.id === 'mode_builtin_dnd_dm_helper'));
  assert.ok(after.presetCount >= 8);
});

test('mode migration/backfill preserves v10-v18 fixtures across the full upgrade ladder', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const matrix = [];

  for (const legacyVersion of [10, 11, 12, 13, 14, 15, 16, 17, 18]) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `iago-mode-safety-v${legacyVersion}-`));
    const dbPath = path.join(userDataDir, 'iago.db');
    seedLegacyDb(dbPath, legacyVersion);
    writeLegacySettingsJson(userDataDir, {
      triggerConfigs: {
        mode_campaign: LEGACY_TRIGGER_CONFIG,
        sales: { ...LEGACY_TRIGGER_CONFIG, debounceMs: 222 },
      },
    });
    const before = safetySnapshot(dbPath);
    migrateAndSeed(dbPath);

    const after = safetySnapshot(dbPath);
    const settings = readModeSettings(dbPath, 'mode_campaign');

    assert.equal(after.userVersion, 24, `v${legacyVersion} user_version migrated`);
    assert.deepEqual(after.meetings, before.meetings, `v${legacyVersion} meetings preserved`);
    assert.deepEqual(after.transcripts, before.transcripts, `v${legacyVersion} transcripts preserved`);
    assert.deepEqual(after.ai_interactions, before.ai_interactions, `v${legacyVersion} interactions preserved`);
    // Task 6: legacy reference tables are dropped at v23; their content lives
    // on in the shared document tables.
    assert.equal(after.referenceFiles.length, 0, `v${legacyVersion} mode_reference_files dropped`);
    assert.equal(after.referenceChunks.length, 0, `v${legacyVersion} mode_reference_chunks dropped`);
    {
      const docDb = new Database(dbPath, { readonly: true });
      try {
        const docs = docDb.prepare('SELECT content FROM documents').all();
        assert.ok(docs.some((doc) => hash(doc.content) === hash('SYNTH_CAMPAIGN_DOC_SENTINEL')),
          `v${legacyVersion} legacy reference content preserved inside documents`);
        const chunks = docDb.prepare('SELECT text FROM mode_document_chunks').all();
        assert.ok(chunks.some((chunk) => hash(chunk.text) === hash('SYNTH_CAMPAIGN_CHUNK_SENTINEL')),
          `v${legacyVersion} legacy reference chunks preserved inside mode_document_chunks`);
      } finally {
        docDb.close();
      }
    }
    assert.deepEqual(
      after.noteSections.filter((row) => row.id === 'note_campaign'),
      before.noteSections,
      `v${legacyVersion} existing note sections preserved`,
    );
    assert.deepEqual(after.recordings, before.recordings, `v${legacyVersion} recordings preserved`);
    const campaign = after.modes.find((row) => row.id === 'mode_campaign');
    const custom = after.modes.find((row) => row.id === 'mode_custom');
    assert.equal(campaign.name, 'Renamed Campaign Sales', `v${legacyVersion} mode name preserved`);
    assert.equal(campaign.custom_context_hash, before.modes.find((row) => row.id === 'mode_campaign').custom_context_hash, `v${legacyVersion} legacy prompt column preserved`);
    assert.equal(custom.template_type, 'general', `v${legacyVersion} unknown legacy template normalizes to general`);
    assert.equal(custom.mode_kind, 'custom', `v${legacyVersion} unknown legacy kind normalizes to custom`);
    assert.equal(settings.userPrompt, 'SYNTH_CUSTOM_CONTEXT_SENTINEL');
    assert.equal(settings.triggerConfig.fastModelGate.gatePrompt, LEGACY_TRIGGER_CONFIG.fastModelGate.gatePrompt);
    assert.equal(settings.triggerConfig.bigModel.transcriptWindow, LEGACY_TRIGGER_CONFIG.bigModel.transcriptWindow);
    assert.equal(settings.triggerConfig.bigModel.cooldown, LEGACY_TRIGGER_CONFIG.bigModel.cooldown);
    assert.equal(settings.triggerConfig.debounceMs, LEGACY_TRIGGER_CONFIG.debounceMs);

    matrix.push({
      legacyVersion,
      migratedUserVersion: after.userVersion,
      preserved: {
        meetings: after.meetings.length,
        transcripts: after.transcripts.length,
        aiInteractions: after.ai_interactions.length,
        referenceFiles: after.referenceFiles.length,
        referenceChunks: after.referenceChunks.length,
        noteSections: after.noteSections.filter((row) => row.id === 'note_campaign').length,
        recordings: after.recordings.length,
        legacyModes: ['mode_campaign', 'mode_custom'].filter((id) => after.modes.some((row) => row.id === id)).length,
      },
      copiedLegacyTriggerConfig: {
        criterionIds: settings.triggerConfig.criteria.map((criterion) => criterion.id),
        fastModelGateModel: settings.triggerConfig.fastModelGate.model,
        fastModelGateWindow: settings.triggerConfig.fastModelGate.transcriptWindow,
        answerWindow: settings.triggerConfig.bigModel.transcriptWindow,
        cooldown: settings.triggerConfig.bigModel.cooldown,
        debounceMs: settings.triggerConfig.debounceMs,
      },
      seededDndMode: after.modes.some((row) => row.id === 'mode_builtin_dnd_dm_helper'),
      presetCount: after.presetCount,
    });
  }

  writeArtifact('data-safety-matrix.json', {
    generatedAt: new Date().toISOString(),
    fixtures: matrix,
  });
});

test('legacy custom_context is preserved when user_prompt column is introduced', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 18,
    modes: [{
      id: 'mode_v18',
      name: 'Legacy',
      template_type: 'general',
      custom_context: 'legacy prompt that must survive',
      settings_json: null,
    }],
  });

  const row = db.prepare('SELECT user_prompt, settings_json FROM modes WHERE id = ?').get('mode_v18');
  assert.equal(row.user_prompt, 'legacy prompt that must survive');
  assert.equal(JSON.parse(row.settings_json).userPrompt, 'legacy prompt that must survive');
  db.close();
});

test('explicitly cleared saved userPrompt is not resurrected from legacy columns', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_cleared',
      name: 'Cleared',
      template_type: 'general',
      custom_context: 'legacy stale value',
      settings_json: JSON.stringify({ schemaVersion: 2, modeKind: 'custom', templateType: 'general', userPrompt: '' }),
    }],
  });

  const row = db.prepare('SELECT user_prompt, settings_json FROM modes WHERE id = ?').get('mode_cleared');
  assert.equal(row.user_prompt, '', 'an intentionally empty saved userPrompt must stay empty');
  assert.equal(JSON.parse(row.settings_json).userPrompt, '');
  db.close();
});

test('mode migration backfills userPrompt, retires negotiation kinds, and runtime CRUD never touches custom_context again', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, dbPath } = migrateLegacyModeDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_legacy',
      custom_context: 'legacy prompt',
      mode_kind: 'negotiation',
      template_type: 'negotiation',
      settings_json: JSON.stringify({ customContext: 'legacy prompt', modeKind: 'negotiation' }),
    }],
  });

  const row = db.prepare('SELECT user_prompt, custom_context, mode_kind, template_type, settings_json, is_builtin, preset_id, preset_version FROM modes WHERE id = ?').get('mode_legacy');
  assert.equal(row.user_prompt, 'legacy prompt');
  assert.equal(row.custom_context, 'legacy prompt', 'legacy column data is preserved (inert), never dropped');
  const saved = JSON.parse(row.settings_json);
  assert.equal(saved.userPrompt, 'legacy prompt');
  assert.equal(saved.customContext, undefined);
  assert.notEqual(row.mode_kind, 'negotiation');
  assert.notEqual(row.template_type, 'negotiation');
  assert.notEqual(saved.modeKind, 'negotiation');
  assert.notEqual(saved.templateType, 'negotiation');
  assert.equal(row.is_builtin, 0);
  assert.equal(row.preset_id, null);
  assert.equal(row.preset_version, 0);

  const dm = newDM(db, dbPath);
  dm.createMode({ id: 'mode_new', name: 'New', templateType: 'general', userPrompt: 'new prompt' });
  dm.updateMode('mode_new', { userPrompt: 'updated prompt' });
  dm.applyModeSettingsMutation({ modeId: 'mode_new', settingsJson: JSON.stringify(saved), userPrompt: 'mutation prompt' });

  assert.equal(db.prepare('SELECT user_prompt FROM modes WHERE id = ?').get('mode_new').user_prompt, 'mutation prompt');
  assert.equal(db.prepare('SELECT custom_context FROM modes WHERE id = ?').get('mode_new').custom_context, '');
  const createdRow = dm.getModes().find((m) => m.id === 'mode_new');
  assert.equal(createdRow.user_prompt, 'mutation prompt');
  assert.equal('customContext' in createdRow, false);
  assert.ok(dm.getModes().every((m) => m.user_prompt !== null && m.user_prompt !== undefined),
    'no migrated or created row may have user_prompt IS NULL');
  db.close();
});

test('legacy builtin negotiation rows become editable ordinary modes', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_builtin_negotiation',
      name: 'Negotiation',
      mode_kind: 'negotiation',
      template_type: 'negotiation',
      preset_id: 'negotiation',
      preset_version: 7,
      is_builtin: 1,
      custom_context: 'salary prep',
      settings_json: JSON.stringify({ modeKind: 'negotiation', templateType: 'negotiation', customContext: 'salary prep' }),
    }],
  });

  const row = db.prepare('SELECT id, mode_kind, template_type, preset_id, preset_version, is_builtin, user_prompt, settings_json FROM modes WHERE id = ?').get('mode_builtin_negotiation');
  assert.equal(row.mode_kind, 'custom');
  assert.equal(row.template_type, 'general');
  assert.equal(row.preset_id, null);
  assert.equal(row.preset_version, 0);
  assert.equal(row.is_builtin, 0);
  assert.equal(row.user_prompt, 'salary prep');
  assert.equal(JSON.parse(row.settings_json).userPrompt, 'salary prep');

  const classification = classifyLegacyModeRow(row);
  assert.equal(classification.ownership, 'user');
  assert.notEqual(classification.reason, 'stable_builtin_id');
  db.close();
});

test('mode migration writes complete normalized settings for every legacy row', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_partial_dnd',
      name: 'Table DM',
      mode_kind: 'dnd-dm-helper',
      template_type: 'dnd-dm-helper',
      custom_context: 'advise like a DM',
      settings_json: JSON.stringify({ userPrompt: 'advise like a DM' }),
    }],
  });

  const saved = JSON.parse(db.prepare('SELECT settings_json FROM modes WHERE id = ?').get('mode_partial_dnd').settings_json);
  for (const key of ['systemPrompt', 'userPrompt', 'triggerConfig', 'transcriptPolicy', 'dynamicActions', 'routingProfile', 'summarySections']) {
    assert.ok(Object.prototype.hasOwnProperty.call(saved, key), `${key} must be persisted`);
  }
  assert.equal(saved.userPrompt, 'advise like a DM');
  assert.ok(Array.isArray(saved.dynamicActions));
  assert.ok(saved.dynamicActions.some((action) => action.type === 'dm_rules_question'),
    'D&D jump-in behavior must be saved mode data from the factory fallback, not runtime hard-coding');
  assert.ok(saved.transcriptPolicy.answerContextWindowSeconds > 0);
  assert.ok(saved.routingProfile);
  const layered = [
    ...(saved.routingProfile.requiredContextLayers ?? []),
    ...(saved.routingProfile.forbiddenContextLayers ?? []),
  ];
  assert.equal(layered.some((layer) => /custom_context|reference_files|resume|jd|negotiation/.test(layer)), false,
    'migrated routing must use neutral mode and document layers only');
  assert.ok(saved.routingProfile.requiredContextLayers.includes('documents'));
  db.close();
});

test('mode migration preserves legacy trigger configs while completing settings_json', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 18,
    modes: [{
      id: 'mode_campaign',
      name: 'Campaign',
      mode_kind: 'dnd-dm-helper',
      template_type: 'dnd-dm-helper',
      custom_context: '',
    }],
    settingsJson: {
      triggerConfigs: {
        mode_campaign: LEGACY_TRIGGER_CONFIG,
      },
    },
  });

  const saved = JSON.parse(db.prepare('SELECT settings_json FROM modes WHERE id = ?').get('mode_campaign').settings_json);
  assert.equal(saved.triggerConfig.fastModelGate.gatePrompt, LEGACY_TRIGGER_CONFIG.fastModelGate.gatePrompt);
  assert.equal(saved.triggerConfig.bigModel.transcriptWindow, LEGACY_TRIGGER_CONFIG.bigModel.transcriptWindow);
  assert.equal(saved.triggerConfig.bigModel.cooldown, LEGACY_TRIGGER_CONFIG.bigModel.cooldown);
  assert.equal(saved.transcriptPolicy.fastGateWindowSeconds, LEGACY_TRIGGER_CONFIG.fastModelGate.transcriptWindow);
  assert.equal(saved.transcriptPolicy.answerContextWindowSeconds, LEGACY_TRIGGER_CONFIG.bigModel.transcriptWindow);
  assert.equal(saved.schemaVersion, 2);
  db.close();
});

test('a real saved v2 triggerConfig wins over legacy settings.json values', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyModeDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_campaign',
      name: 'Campaign',
      mode_kind: 'dnd-dm-helper',
      template_type: 'dnd-dm-helper',
      custom_context: '',
      settings_json: JSON.stringify({
        schemaVersion: 2,
        modeKind: 'dnd-dm-helper',
        templateType: 'dnd-dm-helper',
        userPrompt: '',
        triggerConfig: {
          enabled: true,
          criteria: [],
          fastModelGate: { enabled: true, model: 'saved/model', gatePrompt: 'SAVED_GATE_PROMPT', transcriptWindow: 60 },
          bigModel: { transcriptWindow: 420, cooldown: 5000 },
          debounceMs: 500,
        },
      }),
    }],
    settingsJson: {
      triggerConfigs: {
        mode_campaign: LEGACY_TRIGGER_CONFIG,
      },
    },
  });

  const saved = JSON.parse(db.prepare('SELECT settings_json FROM modes WHERE id = ?').get('mode_campaign').settings_json);
  assert.equal(saved.triggerConfig.fastModelGate.gatePrompt, 'SAVED_GATE_PROMPT');
  assert.equal(saved.triggerConfig.bigModel.transcriptWindow, 420);
  assert.equal(saved.triggerConfig.fastModelGate.model, 'saved/model');
  db.close();
});

// ── Task 2: shared mode documents schema (v21 → v22) ──────────────────────

// migrateLegacyDocumentDb: seed a legacy modes + mode_reference_files DB at
// the given user_version, then run the REAL migration chain through the v22
// document backfill. The legacy chunk/index tables are optional because they
// were created lazily by ModeHybridRetriever and may be absent on real DBs.
function migrateLegacyDocumentDb({
  schemaVersion = 21,
  modes = [],
  referenceFiles = [],
  referenceChunks = [],
  referenceIndexStates = [],
  withChunkTable = true,
  withIndexStateTable = false,
} = {}) {
  assert.ok(Number.isInteger(schemaVersion) && schemaVersion >= 20 && schemaVersion <= 21,
    `migrateLegacyDocumentDb supports schemaVersion 20..21, got ${schemaVersion}`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-modedoc-migration-'));
  const dbPath = path.join(userDataDir, 'iago.db');
  const hasUserPromptColumn = schemaVersion >= 21;
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE transcripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id TEXT,
      speaker TEXT,
      content TEXT,
      timestamp_ms INTEGER,
      end_timestamp_ms INTEGER
    );
    CREATE TABLE modes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_type TEXT NOT NULL DEFAULT 'general',
      custom_context TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ${V19_MODE_COLUMNS}
      ${hasUserPromptColumn ? ", user_prompt TEXT NOT NULL DEFAULT ''" : ''}
    );
    CREATE TABLE mode_note_sections (
      id TEXT PRIMARY KEY,
      mode_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      compiled_prompt TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE mode_reference_files (
      id TEXT PRIMARY KEY,
      mode_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  if (withChunkTable) {
    db.exec(`
      CREATE TABLE mode_reference_chunks (
        file_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        embedding BLOB,
        embedding_space TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (file_id, chunk_index)
      );
    `);
  }
  if (withIndexStateTable) {
    db.exec(`
      CREATE TABLE mode_reference_index_state (
        file_id TEXT PRIMARY KEY,
        file_hash TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        embedding_space TEXT
      );
    `);
  }
  const insertMode = db.prepare(`
    INSERT INTO modes (id, name, template_type, custom_context, is_active, settings_json, mode_kind)
    VALUES (?, ?, ?, ?, 0, ?, ?)
  `);
  for (const mode of modes) {
    insertMode.run(
      mode.id,
      mode.name ?? mode.id,
      mode.template_type ?? 'general',
      mode.custom_context ?? '',
      mode.settings_json ?? null,
      mode.mode_kind ?? (mode.template_type ?? 'general'),
    );
  }
  const insertFile = db.prepare('INSERT INTO mode_reference_files (id, mode_id, file_name, content) VALUES (?, ?, ?, ?)');
  for (const file of referenceFiles) {
    insertFile.run(file.id, file.mode_id, file.file_name, file.content ?? '');
  }
  if (withChunkTable) {
    const insertChunk = db.prepare('INSERT INTO mode_reference_chunks (file_id, chunk_index, text, embedding, embedding_space) VALUES (?, ?, ?, ?, ?)');
    for (const chunk of referenceChunks) {
      insertChunk.run(chunk.file_id, chunk.chunk_index, chunk.text, chunk.embedding ?? null, chunk.embedding_space ?? null);
    }
  }
  if (withIndexStateTable) {
    const insertState = db.prepare('INSERT INTO mode_reference_index_state (file_id, file_hash, indexed_at, chunk_count, status, embedding_space) VALUES (?, ?, ?, ?, ?, ?)');
    for (const state of referenceIndexStates) {
      insertState.run(state.file_id, state.file_hash ?? 'legacy', state.indexed_at ?? 1, state.chunk_count ?? 0, state.status ?? 'pending', state.embedding_space ?? null);
    }
  }
  db.pragma(`user_version = ${schemaVersion}`);
  newDM(db, dbPath).runMigrations();
  return { db, dbPath, userDataDir };
}

test('legacy mode_reference_files backfill into deduped documents as unpinned links, with chunks migrated', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-mode-doc-safety-'));
  const dbPath = path.join(userDataDir, 'iago.db');
  seedLegacyDb(dbPath, 18);
  writeLegacySettingsJson(userDataDir, { triggerConfigs: { mode_campaign: LEGACY_TRIGGER_CONFIG } });

  migrateAndSeed(dbPath);

  const db = new Database(dbPath, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 24);
    const docs = db.prepare('SELECT * FROM documents').all();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].content, 'SYNTH_CAMPAIGN_DOC_SENTINEL');
    assert.equal(docs[0].source_kind, 'legacy-mode-reference');
    assert.equal(docs[0].original_name, 'campaign.md');
    assert.equal(docs[0].content_hash, hash('SYNTH_CAMPAIGN_DOC_SENTINEL'));
    const links = db.prepare('SELECT * FROM mode_documents').all();
    assert.equal(links.length, 1);
    assert.equal(links[0].id, 'mdoc_file_campaign');
    assert.equal(links[0].mode_id, 'mode_campaign');
    assert.equal(links[0].document_id, docs[0].id);
    assert.equal(links[0].pinned, 0, 'legacy reference files land as unpinned retrieval documents');
    const chunks = db.prepare('SELECT * FROM mode_document_chunks WHERE document_id = ?').all(docs[0].id);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].chunk_index, 0);
    assert.equal(chunks[0].text, 'SYNTH_CAMPAIGN_CHUNK_SENTINEL');
    assert.equal(chunks[0].embedding_space, 'fixture-space');
    const indexState = db.prepare('SELECT * FROM mode_document_index_state WHERE document_id = ?').get(docs[0].id);
    assert.ok(indexState, 'migrated document gets an index state row');
    assert.equal(indexState.chunk_count, 1);
    assert.equal(indexState.content_hash, docs[0].content_hash);
    // Task 1 outcomes are preserved by the v22 arm: user_prompt intact, no legacy key.
    const modeRow = db.prepare('SELECT user_prompt, settings_json FROM modes WHERE id = ?').get('mode_campaign');
    assert.equal(modeRow.user_prompt, 'SYNTH_CUSTOM_CONTEXT_SENTINEL');
    assert.equal(JSON.parse(modeRow.settings_json).customContext, undefined);
    // Task 6: the legacy tables served their purpose as v22 migration sources
    // and are dropped by the v23 arm in the same runMigrations pass.
    const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    assert.equal(tableExists('mode_reference_files'), false, 'mode_reference_files dropped after the backfill');
    assert.equal(tableExists('mode_reference_chunks'), false, 'mode_reference_chunks dropped after the backfill');
    assert.equal(tableExists('mode_reference_index_state'), false, 'mode_reference_index_state dropped after the backfill');
    assert.equal(tableExists('documents'), true);
    assert.equal(tableExists('mode_documents'), true);
  } finally {
    db.close();
  }
});

test('document migration prunes orphaned legacy reference files before linking, without chunk/index tables present', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyDocumentDb({
    schemaVersion: 21,
    modes: [{ id: 'mode_a', name: 'Mode A' }],
    referenceFiles: [
      { id: 'rf_ok', mode_id: 'mode_a', file_name: 'keep.md', content: 'KEEP ME' },
      { id: 'rf_blank', mode_id: 'mode_a', file_name: 'blank.md', content: '' },
      { id: 'rf_orphan', mode_id: 'mode_deleted', file_name: 'orphan.md', content: 'ORPHAN' },
    ],
    withChunkTable: false,
    withIndexStateTable: false,
  });

  assert.equal(db.pragma('user_version', { simple: true }), 24,
    'foreign-key enforcement cannot abort the migration once orphans are pruned');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_documents').get().n, 1);
  // The orphaned legacy file was pruned before any mode_documents insert
  // proved here by exclusion: only rf_ok's content made it into documents —
  // and the legacy table itself is dropped by the v23 arm.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM documents WHERE content = ?').get('ORPHAN').n, 0,
    'orphaned legacy file content never lands in documents');
  const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  assert.equal(tableExists('mode_reference_files'), false);
  assert.equal(tableExists('mode_reference_chunks'), false);
  assert.equal(tableExists('mode_reference_index_state'), false);
  const link = db.prepare('SELECT * FROM mode_documents').get();
  assert.equal(link.id, 'mdoc_rf_ok');
  assert.equal(link.mode_id, 'mode_a');
  assert.equal(link.pinned, 0);
  const doc = db.prepare('SELECT * FROM documents').get();
  assert.equal(doc.content, 'KEEP ME', 'blank legacy files are skipped, not migrated');
  db.close();
});

test('duplicate legacy index rows collapse onto one shared document without unique-key conflicts', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyDocumentDb({
    schemaVersion: 21,
    modes: [{ id: 'mode_a' }, { id: 'mode_b' }],
    referenceFiles: [
      { id: 'rf_a', mode_id: 'mode_a', file_name: 'one.md', content: 'same content' },
      { id: 'rf_b', mode_id: 'mode_b', file_name: 'copy.md', content: 'same content' },
    ],
    referenceChunks: [
      { file_id: 'rf_a', chunk_index: 0, text: 'same content chunk from A' },
      { file_id: 'rf_b', chunk_index: 0, text: 'same content chunk from B' },
    ],
    withChunkTable: true,
  });

  const docs = db.prepare('SELECT * FROM documents').all();
  assert.equal(docs.length, 1, 'same-content legacy files dedupe onto one byte row');
  const links = db.prepare('SELECT * FROM mode_documents ORDER BY id').all();
  assert.equal(links.length, 2);
  assert.equal(links[0].document_id, links[1].document_id);
  assert.deepEqual(links.map((l) => l.id).sort(), ['mdoc_rf_a', 'mdoc_rf_b']);
  // The duplicate chunk sets disagree, so no partial copy may land and the
  // document must be marked pending for Task 3 reindex — no unique-key abort.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get(docs[0].id).n, 0);
  const state = db.prepare('SELECT * FROM mode_document_index_state WHERE document_id = ?').get(docs[0].id);
  assert.equal(state.status, 'pending');
  assert.equal(state.chunk_count, 0);
  assert.equal(db.pragma('user_version', { simple: true }), 24);
  db.close();
});

test('identical legacy chunk sets migrate exactly one verified chunk set per deduped document', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyDocumentDb({
    schemaVersion: 21,
    modes: [{ id: 'mode_a' }, { id: 'mode_b' }],
    referenceFiles: [
      { id: 'rf_a', mode_id: 'mode_a', file_name: 'one.md', content: 'same content' },
      { id: 'rf_b', mode_id: 'mode_b', file_name: 'copy.md', content: 'same content' },
    ],
    referenceChunks: [
      { file_id: 'rf_a', chunk_index: 0, text: 'identical chunk text', embedding_space: 'fixture-space' },
      { file_id: 'rf_a', chunk_index: 1, text: 'second identical chunk', embedding_space: 'fixture-space' },
      { file_id: 'rf_b', chunk_index: 0, text: 'identical chunk text', embedding_space: 'fixture-space' },
      { file_id: 'rf_b', chunk_index: 1, text: 'second identical chunk', embedding_space: 'fixture-space' },
    ],
    referenceIndexStates: [
      { file_id: 'rf_a', status: 'ready', chunk_count: 2, indexed_at: 42, embedding_space: 'fixture-space' },
      { file_id: 'rf_b', status: 'ready', chunk_count: 2, indexed_at: 43, embedding_space: 'fixture-space' },
    ],
    withChunkTable: true,
    withIndexStateTable: true,
  });

  const docs = db.prepare('SELECT * FROM documents').all();
  assert.equal(docs.length, 1);
  const chunks = db.prepare('SELECT * FROM mode_document_chunks WHERE document_id = ? ORDER BY chunk_index').all(docs[0].id);
  assert.equal(chunks.length, 2, 'exactly one chunk set copied — no (document_id, chunk_index) duplicates');
  assert.deepEqual(chunks.map((c) => c.text), ['identical chunk text', 'second identical chunk']);
  assert.deepEqual(chunks.map((c) => c.embedding_space), ['fixture-space', 'fixture-space']);
  const state = db.prepare('SELECT * FROM mode_document_index_state WHERE document_id = ?').get(docs[0].id);
  assert.equal(state.status, 'ready', 'a verified-compatible copy keeps its ready index state');
  assert.equal(state.chunk_count, 2);
  assert.equal(state.embedding_space, 'fixture-space');
  assert.equal(state.content_hash, docs[0].content_hash);
  db.close();
});

test('v22 chunk backfill is retry-safe when user_version fails to advance', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, dbPath } = migrateLegacyDocumentDb({
    schemaVersion: 21,
    modes: [{ id: 'mode_a' }],
    referenceFiles: [
      { id: 'rf_a', mode_id: 'mode_a', file_name: 'retry.md', content: 'retry-safe content' },
    ],
    referenceChunks: [
      { file_id: 'rf_a', chunk_index: 0, text: 'retry chunk zero', embedding: Buffer.from([1, 2, 3, 4]), embedding_space: 'retry-space' },
      { file_id: 'rf_a', chunk_index: 1, text: 'retry chunk one', embedding: Buffer.from([5, 6, 7, 8]), embedding_space: 'retry-space' },
    ],
    referenceIndexStates: [
      { file_id: 'rf_a', status: 'ready', chunk_count: 2, indexed_at: 42, embedding_space: 'retry-space' },
    ],
    withChunkTable: true,
    withIndexStateTable: true,
  });

  const snapshot = () => ({
    documents: db.prepare('SELECT content_hash, content, byte_size, source_kind, original_name FROM documents ORDER BY id').all(),
    links: db.prepare('SELECT id, mode_id, document_id, display_name, pinned, sort_order FROM mode_documents ORDER BY id').all(),
    chunks: db.prepare('SELECT document_id, chunk_index, text, hex(embedding) AS embedding_hex, embedding_space, created_at FROM mode_document_chunks ORDER BY document_id, chunk_index').all(),
    indexState: db.prepare('SELECT document_id, content_hash, indexed_at, chunk_count, status, embedding_space FROM mode_document_index_state ORDER BY document_id').all(),
  });
  const first = snapshot();
  assert.equal(first.chunks.length, 2, 'first migration copied the verified chunk set');

  // The v22 backfill transaction commits BEFORE the user_version pragma bump,
  // so a crash in that window leaves user_version at 21 and the next startup
  // re-enters the arm over already-migrated chunks. Plain INSERT would abort
  // on UNIQUE(document_id, chunk_index) and wedge the migration runner forever.
  db.pragma('user_version = 21');
  newDM(db, dbPath).runMigrations();

  assert.equal(db.pragma('user_version', { simple: true }), 24, 'retry completes and re-advances the version');
  assert.deepEqual(snapshot(), first, 'retry re-encountering migrated chunks leaves identical rows');
  db.close();
});

test('migrated legacy reference data serves runtime retrieval from the new document tables (Task 3)', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyDocumentDb({
    schemaVersion: 21,
    modes: [{ id: 'mode_a' }, { id: 'mode_b' }],
    referenceFiles: [
      { id: 'rf_a1', mode_id: 'mode_a', file_name: 'shared.md', content: 'shared security review checklist content' },
      { id: 'rf_b1', mode_id: 'mode_b', file_name: 'shared-copy.md', content: 'shared security review checklist content' },
      { id: 'rf_b2', mode_id: 'mode_b', file_name: 'beta.md', content: 'BETA_MIGRATED_SENTINEL hiring forecast details' },
    ],
    referenceChunks: [
      { file_id: 'rf_a1', chunk_index: 0, text: 'shared security review checklist content', embedding_space: 'task3-space' },
      { file_id: 'rf_b1', chunk_index: 0, text: 'shared security review checklist content', embedding_space: 'task3-space' },
      { file_id: 'rf_b2', chunk_index: 0, text: 'BETA_MIGRATED_SENTINEL hiring forecast details', embedding_space: 'task3-space' },
    ],
    referenceIndexStates: [
      { file_id: 'rf_a1', status: 'ready', chunk_count: 1, indexed_at: 42, embedding_space: 'task3-space' },
      { file_id: 'rf_b1', status: 'ready', chunk_count: 1, indexed_at: 43, embedding_space: 'task3-space' },
      { file_id: 'rf_b2', status: 'ready', chunk_count: 1, indexed_at: 44, embedding_space: 'task3-space' },
    ],
    withChunkTable: true,
    withIndexStateTable: true,
  });

  // All runtime retrieval/indexing state is copied to the new document tables...
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 2,
    'same-content legacy files dedupe onto shared document rows');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_documents').get().n, 3,
    'each legacy file becomes one link (two links share one document)');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks').get().n > 0, true,
    'legacy chunks land in mode_document_chunks');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_index_state').get().n, 2,
    'legacy index state lands in mode_document_index_state');

  // ...and the production retrieval surface (Task 3) answers from those
  // migrated tables alone, scoped by modeId.
  const { ModeDocumentRepository } = docRepoMod;
  const { ModeDocumentStore } = docStoreMod;
  const { ModeContextRetriever } = retrieverMod;
  const store = new ModeDocumentStore(new ModeDocumentRepository(db));
  const retriever = new ModeContextRetriever({ documentStore: store });

  const beta = await retriever.retrieveForMode({ modeId: 'mode_b', query: 'hiring forecast' });
  assert.match(beta.formattedContext, /BETA_MIGRATED_SENTINEL/, 'mode_b retrieves its migrated document');
  assert.match(beta.formattedContext, /beta\.md/, 'citations use displayName');

  const shared = await retriever.retrieveForMode({ modeId: 'mode_a', query: 'security review checklist' });
  assert.match(shared.formattedContext, /shared security review checklist/, 'mode_a retrieves the deduped shared document');
  assert.doesNotMatch(shared.formattedContext, /BETA_MIGRATED_SENTINEL/, 'mode_a never sees mode_b-only documents');
  db.close();
});

test('document migration preserves Task 1 prompt outcomes when the fixture starts at v20', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db } = migrateLegacyDocumentDb({
    schemaVersion: 20,
    modes: [{
      id: 'mode_v20',
      name: 'V20 Mode',
      custom_context: 'v20 legacy prompt',
      settings_json: JSON.stringify({ customContext: 'v20 legacy prompt', modeKind: 'general' }),
    }],
    referenceFiles: [
      { id: 'rf_v20', mode_id: 'mode_v20', file_name: 'notes.md', content: 'V20 DOC' },
    ],
    withChunkTable: false,
  });

  assert.equal(db.pragma('user_version', { simple: true }), 24);
  const row = db.prepare('SELECT user_prompt, settings_json FROM modes WHERE id = ?').get('mode_v20');
  assert.equal(row.user_prompt, 'v20 legacy prompt');
  const saved = JSON.parse(row.settings_json);
  assert.equal(saved.userPrompt, 'v20 legacy prompt');
  assert.equal(saved.customContext, undefined);
  const link = db.prepare('SELECT * FROM mode_documents WHERE id = ?').get('mdoc_rf_v20');
  assert.ok(link);
  assert.equal(link.pinned, 0);
  db.close();
});

// ── Task 6: E2E user-data override + final legacy-table drop ───────────────

test('IAGO_E2E_USER_DATA redirects the app DB into the E2E temp user-data dir; a fresh DB ends at v24 with only document tables', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const defaultUserData = electronSetPaths.get('userData') ?? electronDefaults.userData;
  const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-e2e-userdata-'));
  assert.notEqual(path.resolve(e2eDir), path.resolve(defaultUserData),
    'fixture: the E2E temp dir must differ from the normal userData dir');

  process.env.IAGO_E2E_USER_DATA = e2eDir;
  try {
    await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/appIdentity.js')).href);
  } finally {
    delete process.env.IAGO_E2E_USER_DATA;
  }

  assert.equal(electronSetPaths.get('userData'), e2eDir,
    'appIdentity must rebind userData to the IAGO_E2E_USER_DATA override');

  // DatabaseManager reads userData at construction — this is the moment the
  // override proves it ran before any DB initialization.
  const dm = DatabaseManager.getInstance();
  assert.equal(dm.isAvailable(), true, 'DatabaseManager opened a real DB under the override dir');
  const dbPath = path.join(e2eDir, 'iago.db');
  assert.equal(fs.existsSync(dbPath), true, 'iago.db is created under the E2E temp user-data dir');
  assert.equal(fs.existsSync(path.join(defaultUserData, 'iago.db')), false,
    'the normal userData dir was NOT touched');

  const db = new Database(dbPath, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 24);
    const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    assert.equal(tableExists('mode_reference_files'), false);
    assert.equal(tableExists('mode_reference_chunks'), false);
    assert.equal(tableExists('mode_reference_index_state'), false);
    assert.equal(tableExists('documents'), true);
    assert.equal(tableExists('mode_documents'), true);
    // Task 7: legacy profile storage is never created on a fresh install.
    for (const legacy of [
      'user_profile', 'resume_nodes', 'profile_custom_notes', 'profile_persona',
      'knowledge_documents', 'company_dossiers', 'negotiation_scripts', 'knowledge_nodes',
    ]) {
      assert.equal(tableExists(legacy), false, `fresh DB must not create legacy table ${legacy}`);
    }
  } finally {
    db.close();
  }
});

// ── Task 7: v23 → v24 legacy profile-table cleanup ──────────────────────────
// The one-time local port (Task 9, committed audit) already moved useful
// profile material into ordinary mode documents. v24 is pure cleanup: DROP
// TABLE IF EXISTS, no reads, no transforms, no recreation.

const LEGACY_PROFILE_TABLES = [
  'user_profile',
  'resume_nodes',
  'profile_custom_notes',
  'profile_persona',
  'knowledge_documents',
  'company_dossiers',
  'negotiation_scripts',
  'knowledge_nodes',
];

test('v24 cleanup migration drops legacy profile tables (content unported, never recreated) and leaves ordinary data intact', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-profile-table-cleanup-'));
  const dbPath = path.join(userDataDir, 'iago.db');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO meetings (id, title) VALUES ('meeting_keep', 'must survive cleanup');
      CREATE TABLE user_profile (id INTEGER PRIMARY KEY, structured_json TEXT, compact_persona TEXT);
      INSERT INTO user_profile (id, structured_json, compact_persona) VALUES (1, '{"v":1}', 'LEGACY_PERSONA_CONTENT');
      CREATE TABLE resume_nodes (id INTEGER PRIMARY KEY, title TEXT);
      INSERT INTO resume_nodes (id, title) VALUES (1, 'LEGACY_RESUME_NODE');
      CREATE TABLE profile_custom_notes (id INTEGER PRIMARY KEY, content TEXT, updated_at TEXT);
      INSERT INTO profile_custom_notes (id, content) VALUES (1, 'LEGACY_CUSTOM_NOTES');
      CREATE TABLE profile_persona (id INTEGER PRIMARY KEY, content TEXT, updated_at TEXT);
      INSERT INTO profile_persona (id, content) VALUES (1, 'LEGACY_PERSONA_NOTES');
      CREATE TABLE knowledge_documents (id TEXT PRIMARY KEY);
      INSERT INTO knowledge_documents (id) VALUES ('LEGACY_KNOWLEDGE_DOC');
      CREATE TABLE company_dossiers (id TEXT PRIMARY KEY);
      INSERT INTO company_dossiers (id) VALUES ('LEGACY_DOSSIER');
      CREATE TABLE negotiation_scripts (id TEXT PRIMARY KEY);
      INSERT INTO negotiation_scripts (id) VALUES ('LEGACY_NEGOTIATION');
      CREATE TABLE knowledge_nodes (id TEXT PRIMARY KEY);
      INSERT INTO knowledge_nodes (id) VALUES ('LEGACY_KNOWLEDGE_NODE');
      PRAGMA user_version = 23;
    `);

    const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    for (const legacy of LEGACY_PROFILE_TABLES) {
      assert.equal(tableExists(legacy), true, `fixture: ${legacy} present before migration`);
    }

    newDM(db, dbPath).runMigrations();

    assert.equal(db.pragma('user_version', { simple: true }), 24);
    for (const legacy of LEGACY_PROFILE_TABLES) {
      assert.equal(tableExists(legacy), false, `${legacy} must be dropped by the v24 cleanup`);
    }
    // Ordinary product data is untouched by the cleanup.
    assert.deepEqual(db.prepare('SELECT id, title FROM meetings').all(),
      [{ id: 'meeting_keep', title: 'must survive cleanup' }]);
  } finally {
    db.close();
  }
});

test('the v24 cleanup migration is DROP-only — it never reads or transforms profile content', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const source = fs.readFileSync(path.resolve(__dirname, '../../db/DatabaseManager.ts'), 'utf8');
  // Locate the v23 → v24 block and assert its shape.
  const blockStart = source.indexOf('if (version < 24)');
  assert.ok(blockStart >= 0, 'v23 → v24 cleanup migration must exist');
  const blockEnd = source.indexOf('user_version = 24', blockStart);
  assert.ok(blockEnd > blockStart, 'v24 block must advance user_version');
  const block = source.slice(blockStart, blockEnd);
  for (const legacy of LEGACY_PROFILE_TABLES) {
    assert.ok(block.includes(`DROP TABLE IF EXISTS ${legacy}`), `v24 must drop ${legacy}`);
  }
  // It must not read or copy content out of the legacy tables.
  assert.doesNotMatch(block, /SELECT[\s\S]*?(user_profile|resume_nodes|profile_custom_notes|profile_persona|knowledge_documents|company_dossiers|negotiation_scripts|knowledge_nodes)/,
    'v24 cleanup must not SELECT from legacy tables');
  assert.doesNotMatch(block, /INSERT INTO/i, 'v24 cleanup must not copy/transform content — the one-time port already ran');
});
