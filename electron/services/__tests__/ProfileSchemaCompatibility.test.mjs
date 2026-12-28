// Run the built DatabaseManager with Electron's native SQLite ABI
// (ELECTRON_RUN_AS_NODE=1 electron --test <this file>).
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DatabaseManager } from '../../../dist-electron/electron/db/DatabaseManager.js';

function migrate(db) {
    const manager = Object.create(DatabaseManager.prototype);
    manager.db = db;
    manager.ensuredDims = new Set();
    manager.runMigrations();
    return manager;
}

// Minimal schema from modes-profile-unification. Include a pinned link and
// indexed document that predate the first launch of this build.
function createSharedSchema(db, version = 24) {
    db.exec(`
        CREATE TABLE modes (id TEXT PRIMARY KEY, user_prompt TEXT);
        CREATE TABLE documents (
            id TEXT PRIMARY KEY, content_hash TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
            byte_size INTEGER NOT NULL, source_kind TEXT NOT NULL, original_name TEXT, mime_type TEXT
        );
        CREATE TABLE mode_documents (
            id TEXT PRIMARY KEY, mode_id TEXT NOT NULL REFERENCES modes(id) ON DELETE CASCADE,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            display_name TEXT NOT NULL, pinned INTEGER NOT NULL, sort_order INTEGER NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE mode_document_chunks (document_id TEXT);
        CREATE TABLE mode_document_index_state (document_id TEXT PRIMARY KEY);
        INSERT INTO modes VALUES ('a', 'preserve me'), ('b', NULL);
        INSERT INTO documents VALUES ('original', 'existing', 'private to mode a', 17, 'upload', 'name', 'text/plain');
        INSERT INTO mode_documents VALUES ('link', 'a', 'original', 'alias', 1, 7, '2026-08-18');
        INSERT INTO mode_document_chunks VALUES ('original');
        INSERT INTO mode_document_index_state VALUES ('original');
        PRAGMA user_version = ${version};
    `);
}

const sqliteAvailable = (() => {
    try { new Database(':memory:').close(); return true; }
    catch (err) {
        if (process.versions.electron) throw err;
        return false;
    }
})();

describe('profile storage across Iago schemas', { skip: sqliteAvailable ? false : 'requires Electron SQLite ABI' }, () => {
    let db, dir, file;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'iago-profile-test-'));
        file = join(dir, 'test.db');
        db = new Database(file);
    });
    afterEach(() => {
        if (db.open) db.close();
        rmSync(dir, { recursive: true, force: true });
    });

    test('repairs v24 and retains profiles and mode-scoped documents across reopens', () => {
        createSharedSchema(db);
        const dm = migrate(db);
        assert.equal(dm.getCustomNotes(), '');
        assert.equal(dm.getPersona(), '');
        assert.deepEqual(dm.getReferenceFiles('b'), []);
        assert.deepEqual(dm.getReferenceFiles('a'), [{
            id: 'link', mode_id: 'a', file_name: 'alias', content: 'private to mode a', created_at: '2026-08-18',
        }]);
        dm.saveCustomNotes('custom');
        dm.savePersona('persona');
        db.exec("INSERT INTO user_profile (id, structured_json, compact_persona) VALUES (1, '{}', 'intact')");
        db.exec("INSERT INTO resume_nodes (text_content) VALUES ('role')");
        db.close();
        db = new Database(file);
        const reopened = migrate(db);
        assert.equal(db.pragma('user_version', { simple: true }), 24);
        assert.equal(db.prepare('SELECT total_changes()').pluck().get(), 0);
        assert.equal(reopened.getCustomNotes(), 'custom');
        assert.equal(reopened.getPersona(), 'persona');
        assert.equal(db.prepare('SELECT compact_persona FROM user_profile').pluck().get(), 'intact');
        assert.equal(db.prepare('SELECT text_content FROM resume_nodes').pluck().get(), 'role');
        assert.equal(db.prepare('SELECT pinned FROM mode_documents').pluck().get(), 1);
        assert.equal(db.prepare("SELECT user_prompt FROM modes WHERE id='a'").pluck().get(), 'preserve me');
        reopened.clearProfilePersona();
        assert.equal(reopened.getPersona(), '');
        assert.equal(reopened.getCustomNotes(), 'custom');
    });

    test('repairs partial profile storage on v20 without replacing rows or switching file formats', () => {
        const dm = migrate(db);
        dm.savePersona('keep');
        dm.addReferenceFile({ id: 'ref', modeId: 'mode_general_default', fileName: 'a', content: 'text' });
        db.exec('DROP TABLE profile_custom_notes');
        const next = migrate(db);
        assert.equal(db.pragma('user_version', { simple: true }), 20);
        assert.equal(next.getPersona(), 'keep');
        next.saveCustomNotes('saved');
        assert.equal(next.getCustomNotes(), 'saved');
        assert.equal(next.getReferenceFiles('mode_general_default')[0].content, 'text');
        next.deleteReferenceFile('ref');
        assert.deepEqual(next.getReferenceFiles('mode_general_default'), []);
    });

    test('repair is atomic on error and retries on the next launch', () => {
        createSharedSchema(db);
        db.exec('CREATE VIEW profile_persona AS SELECT 1 AS id');
        assert.throws(() => migrate(db), /view/i);
        assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('profile_custom_notes','user_profile','resume_nodes')").pluck().get(), 0);
        db.exec('DROP VIEW profile_persona');
        const dm = migrate(db);
        dm.savePersona('saved');
        assert.equal(dm.getPersona(), 'saved');
    });

    test('failed profile writes propagate to the IPC handlers', () => {
        createSharedSchema(db);
        const dm = migrate(db);
        db.pragma('query_only = ON');
        assert.throws(() => dm.saveCustomNotes('test'), /readonly/i);
        assert.throws(() => dm.savePersona('test'), /readonly/i);
        dm.db = null;
        assert.throws(() => dm.saveCustomNotes('test'), /not initialized/);
        assert.throws(() => dm.savePersona('test'), /not initialized/);
    });

    for (const version of [23, 24]) {
        test(`v${version} preserves shared links, deduplicates uploads and prunes only on last unlink`, () => {
            createSharedSchema(db, version);
            const dm = migrate(db);
            const first = { id: 'first', modeId: 'a', fileName: 'one', content: 'café' };
            dm.addReferenceFile(first);
            dm.addReferenceFile({ ...first, id: 'second', modeId: 'b', fileName: 'two' });
            assert.deepEqual(dm.getReferenceFiles('a').map(r => r.file_name), ['alias', 'one']);
            assert.deepEqual(dm.getReferenceFiles('b').map(r => r.file_name), ['two']);
            assert.equal(db.prepare("SELECT byte_size FROM documents WHERE original_name='one'").pluck().get(), 5);
            assert.throws(() => dm.addReferenceFile({ ...first, content: 'rollback' }), /unique/i);
            assert.equal(db.prepare('SELECT count(*) FROM documents').pluck().get(), 2);
            dm.deleteMode('a');
            assert.equal(dm.getReferenceFiles('b')[0].content, 'café');
            assert.equal(db.prepare('SELECT count(*) FROM mode_document_chunks').pluck().get(), 0);
            assert.equal(db.prepare('SELECT count(*) FROM mode_document_index_state').pluck().get(), 0);
            dm.deleteReferenceFile('second');
            assert.equal(db.prepare('SELECT count(*) FROM documents').pluck().get(), 0);
            assert.deepEqual(db.pragma('foreign_key_check'), []);
            assert.equal(db.pragma('user_version', { simple: true }), version);
        });
    }
});
