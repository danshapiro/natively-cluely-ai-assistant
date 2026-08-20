// Segment end timestamps (2026-08-09): the v19 -> v20 migration adds a
// nullable transcripts.end_timestamp_ms column; saveMeeting persists
// segment.endTimestamp; getMeetingDetails maps it back as endTimestamp and
// omits it for legacy NULL rows. Runs the REAL DatabaseManager methods
// (compiled dist-electron) against a temp file DB -- precedent:
// electron/rag/__tests__/EmbeddingMigrationLive.test.mjs.
// Requires `npm run build:electron` first.
// RUNNER (verified 2026-08-09): the shared better-sqlite3 native binary is
// Electron-ABI (NODE_MODULE_VERSION 130); plain `node` (127) fails at
// `new Database()`. Run this file with
//   ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test <file>
// Under plain node (e.g. the full `npm test` sweep) the suite self-skips
// below instead of adding new failure names to the baseline.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dmPath = path.resolve(__dirname, '../../../dist-electron/electron/db/DatabaseManager.js');
const { DatabaseManager } = await import(pathToFileURL(dmPath).href);

function newDM(db) {
  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.ensuredDims = new Set();
  return dm;
}

function tmpDbFile() {
  return path.join(os.tmpdir(), `endts_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`);
}

function cleanup(file) {
  for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(file + ext); } catch { /* ignore */ } }
}

// Self-skip under a runner whose ABI cannot load the native module (plain
// node): keeps the npm-test failing-name baseline unchanged. The import above
// succeeds either way (the native binding loads lazily at construction).
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

describe('transcripts.end_timestamp_ms migration + round-trip', { skip: sqliteAvailable ? false : 'better-sqlite3 needs the Electron-ABI runner (see header)' }, () => {
  let file, db;
  beforeEach(() => {
    file = tmpDbFile();
    db = new Database(file);
    db.pragma('journal_mode = WAL');
  });
  afterEach(() => { try { db.close(); } catch { /* noop */ } cleanup(file); });

  test('fresh DB migrates to >= 20 with the end_timestamp_ms column present', () => {
    newDM(db).runMigrations();
    assert.ok(db.pragma('user_version', { simple: true }) >= 20,
      'BUG: migration chain must reach v20');
    const cols = db.prepare("PRAGMA table_info(transcripts)").all().map(c => c.name);
    assert.ok(cols.includes('end_timestamp_ms'),
      'BUG: transcripts must gain the nullable end_timestamp_ms column');
  });

  test('a legacy v19 DB migrates in place; existing rows keep NULL end', () => {
    // Minimal v19-shaped slice: transcripts without the end column. The modes
    // table exists in every real v19 install (created by the v11 schema
    // migration), so the fixture mirrors that — v21+ migrates modes.user_prompt
    // over it.
    db.exec(`
      CREATE TABLE meetings ( id TEXT PRIMARY KEY, title TEXT, start_time INTEGER, duration_ms INTEGER,
        summary_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP );
      CREATE TABLE transcripts ( id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT,
        speaker TEXT, content TEXT, timestamp_ms INTEGER );
      CREATE TABLE modes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        template_type TEXT NOT NULL DEFAULT 'general',
        custom_context TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        settings_json TEXT,
        preset_id TEXT,
        preset_version INTEGER DEFAULT 0,
        is_builtin INTEGER DEFAULT 0,
        mode_kind TEXT,
        description TEXT DEFAULT '',
        icon TEXT DEFAULT '',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        settings_revision INTEGER DEFAULT 0
      );
    `);
    db.prepare("INSERT INTO transcripts (meeting_id, speaker, content, timestamp_ms) VALUES (?,?,?,?)")
      .run('m1', 'user', 'legacy row', 1111);
    db.pragma('user_version = 19');
    newDM(db).runMigrations();
    assert.ok(db.pragma('user_version', { simple: true }) >= 20);
    const row = db.prepare('SELECT * FROM transcripts WHERE meeting_id = ?').get('m1');
    assert.equal(row.content, 'legacy row', 'BUG: migration must not touch existing row data');
    assert.equal(row.end_timestamp_ms, null, 'BUG: legacy rows must read back NULL end');
  });

  test('a failed ALTER leaves user_version at 19 so the migration retries next startup', () => {
    // No transcripts table at all -> the ALTER fails for a NON-duplicate
    // reason (the arm's catch swallows it, same as it would a transient
    // SQLITE_BUSY). The arm must then refuse to advance the version: a
    // swallowed failure that advanced anyway would make every subsequent
    // saveMeeting throw (the INSERT names end_timestamp_ms explicitly).
    db.exec(`
      CREATE TABLE meetings ( id TEXT PRIMARY KEY, title TEXT, start_time INTEGER, duration_ms INTEGER,
        summary_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP );
    `);
    db.pragma('user_version = 19');
    assert.throws(() => newDM(db).runMigrations(), /end_timestamp_ms/,
      'BUG: the v20 arm must fail loudly when the column is still missing after the ALTER');
    assert.equal(db.pragma('user_version', { simple: true }), 19,
      'BUG: user_version must NOT advance past a failed ALTER');
  });

  test('saveMeeting/getMeetingDetails round-trips endTimestamp and omits it when absent', () => {
    const dm = newDM(db);
    dm.runMigrations();
    const meeting = {
      id: 'meet_endts_1',
      title: 'End timestamp round trip',
      transcript: [
        { speaker: 'user', text: 'has an end', timestamp: 1000, endTimestamp: 4200 },
        { speaker: 'interviewer', text: 'no end here', timestamp: 5000 },
      ],
    };
    dm.saveMeeting(meeting, 1000, 60000);
    const details = dm.getMeetingDetails('meet_endts_1');
    assert.ok(details, 'meeting must be readable back');
    const rows = details.transcript;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].timestamp, 1000);
    assert.equal(rows[0].endTimestamp, 4200,
      'BUG: a persisted endTimestamp must survive the save/read round trip');
    assert.equal(rows[1].timestamp, 5000);
    assert.equal(rows[1].endTimestamp, undefined,
      'BUG: rows without an end must read back WITHOUT endTimestamp (fallback is the consumer\'s job)');
  });
});
