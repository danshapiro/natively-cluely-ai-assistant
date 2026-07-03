import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const presetServicePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModePresetService.js');

const artifactDir = process.env.TRY_ARTIFACT_DIR
  ? path.resolve(process.env.TRY_ARTIFACT_DIR, 'db')
  : null;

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
      custom_context_hash: hash(row.custom_context),
      is_active: row.is_active,
      has_settings_json: typeof row.settings_json === 'string' && row.settings_json.length > 0,
      mode_kind: row.mode_kind ?? null,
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
      legacyModeIdentity: modeRows.map(({ id, name, template_type, custom_context_hash, is_active }) => ({
        id,
        name,
        template_type,
        custom_context_hash,
        is_active,
      })),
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

function readModeSettings(dbPath, modeId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT settings_json FROM modes WHERE id = ?').get(modeId);
    return JSON.parse(row.settings_json);
  } finally {
    db.close();
  }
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

  applyModeSettingsMutation(params) {
    const existing = this.db.prepare('SELECT settings_revision FROM modes WHERE id = ?').get(params.modeId);
    if (!existing) return { success: false, error: 'mode_not_found' };
    const nextRevision = Number(existing.settings_revision ?? 0) + 1;
    this.db.prepare(`
      UPDATE modes
      SET
        settings_json = ?,
        custom_context = COALESCE(?, custom_context),
        template_type = COALESCE(?, template_type),
        mode_kind = COALESCE(?, mode_kind),
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        icon = COALESCE(?, icon),
        preset_id = ?,
        preset_version = COALESCE(?, preset_version),
        updated_at = datetime('now'),
        settings_revision = ?
      WHERE id = ?
    `).run(
      params.settingsJson,
      params.customContext ?? null,
      params.templateType ?? null,
      params.modeKind ?? null,
      params.name ?? null,
      params.description ?? null,
      params.icon ?? null,
      params.presetId ?? null,
      params.presetVersion ?? null,
      nextRevision,
      params.modeId,
    );
    return { success: true, revision: nextRevision };
  }

  createMode(mode) {
    this.db.prepare(`
      INSERT INTO modes (
        id, name, template_type, custom_context, is_active,
        settings_json, preset_id, preset_version, is_builtin, mode_kind,
        description, icon, updated_at, settings_revision
      )
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 0)
    `).run(
      mode.id,
      mode.name,
      mode.templateType,
      mode.customContext,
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

  getReferenceFiles(modeId) {
    return this.db.prepare('SELECT * FROM mode_reference_files WHERE mode_id = ? ORDER BY created_at ASC').all(modeId);
  }
}

test('saved-mode migration/backfill preserves synthetic user data and active mode', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'natively-mode-safety-'));
  const dbPath = path.join(userDataDir, 'natively.db');
  seedLegacyDb(dbPath, 18);
  const before = safetySnapshot(dbPath);
  writeArtifact('data-safety-before.json', before);

  const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
  applySavedModeV19Migration(dbPath);

  const fixtureDb = new FixtureModeDb(dbPath);
  try {
    const seedResult = new ModePresetService(fixtureDb, () => ({
      mode_campaign: LEGACY_TRIGGER_CONFIG,
    })).ensureSeeded();
    assert.equal(seedResult.complete, true);
  } finally {
    fixtureDb.close();
  }

  const after = safetySnapshot(dbPath);
  const settings = readModeSettings(dbPath, 'mode_campaign');
  writeArtifact('data-safety-after.json', after);

  assert.equal(after.userVersion, 19);
  assert.deepEqual(after.meetings, before.meetings);
  assert.deepEqual(after.transcripts, before.transcripts);
  assert.deepEqual(after.ai_interactions, before.ai_interactions);
  assert.deepEqual(after.referenceFiles, before.referenceFiles);
  assert.deepEqual(after.referenceChunks, before.referenceChunks);
  assert.deepEqual(
    after.noteSections.filter((row) => row.id === 'note_campaign'),
    before.noteSections,
  );
  assert.deepEqual(after.recordings, before.recordings);
  assert.deepEqual(
    after.legacyModeIdentity.filter((row) => row.id === 'mode_campaign' || row.id === 'mode_custom'),
    before.legacyModeIdentity,
  );
  assert.equal(after.modes.find((row) => row.id === 'mode_campaign')?.is_active, 1);
  assert.equal(after.modes.find((row) => row.id === 'mode_campaign')?.has_settings_json, true);
  assert.equal(settings.triggerConfig.fastModelGate.model, LEGACY_TRIGGER_CONFIG.fastModelGate.model);
  assert.equal(settings.triggerConfig.fastModelGate.transcriptWindow, LEGACY_TRIGGER_CONFIG.fastModelGate.transcriptWindow);
  assert.equal(settings.triggerConfig.bigModel.cooldown, LEGACY_TRIGGER_CONFIG.bigModel.cooldown);
  assert.equal(settings.triggerConfig.debounceMs, LEGACY_TRIGGER_CONFIG.debounceMs);
  assert.ok(after.modes.some((row) => row.id === 'mode_builtin_dnd_dm_helper'));
  assert.ok(after.presetCount >= 8);
});

test('saved-mode migration/backfill preserves v10-v18 fixtures and copies legacy trigger settings', async () => {
  const { ModePresetService } = await import(pathToFileURL(presetServicePath).href);
  const matrix = [];

  for (const legacyVersion of [10, 11, 12, 13, 14, 15, 16, 17, 18]) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `natively-mode-safety-v${legacyVersion}-`));
    const dbPath = path.join(userDataDir, 'natively.db');
    seedLegacyDb(dbPath, legacyVersion);
    const before = safetySnapshot(dbPath);
    applySavedModeV19Migration(dbPath);

    const fixtureDb = new FixtureModeDb(dbPath);
    try {
      const seedResult = new ModePresetService(fixtureDb, () => ({
        mode_campaign: LEGACY_TRIGGER_CONFIG,
        sales: {
          ...LEGACY_TRIGGER_CONFIG,
          debounceMs: 222,
        },
      })).ensureSeeded();
      assert.equal(seedResult.complete, true);
    } finally {
      fixtureDb.close();
    }

    const after = safetySnapshot(dbPath);
    const settings = readModeSettings(dbPath, 'mode_campaign');

    assert.equal(after.userVersion, 19, `v${legacyVersion} user_version migrated`);
    assert.deepEqual(after.meetings, before.meetings, `v${legacyVersion} meetings preserved`);
    assert.deepEqual(after.transcripts, before.transcripts, `v${legacyVersion} transcripts preserved`);
    assert.deepEqual(after.ai_interactions, before.ai_interactions, `v${legacyVersion} interactions preserved`);
    assert.deepEqual(after.referenceFiles, before.referenceFiles, `v${legacyVersion} reference files preserved`);
    assert.deepEqual(after.referenceChunks, before.referenceChunks, `v${legacyVersion} reference chunks preserved`);
    assert.deepEqual(
      after.noteSections.filter((row) => row.id === 'note_campaign'),
      before.noteSections,
      `v${legacyVersion} existing note sections preserved`,
    );
    assert.deepEqual(after.recordings, before.recordings, `v${legacyVersion} recordings preserved`);
    assert.deepEqual(
      after.legacyModeIdentity.filter((row) => row.id === 'mode_campaign' || row.id === 'mode_custom'),
      before.legacyModeIdentity,
      `v${legacyVersion} mode identity preserved`,
    );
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
        legacyModes: after.legacyModeIdentity.filter((row) => row.id === 'mode_campaign' || row.id === 'mode_custom').length,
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
