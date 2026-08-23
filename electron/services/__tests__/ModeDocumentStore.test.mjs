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
const distPath = (rel) => path.resolve(__dirname, '../../../dist-electron/electron', rel);

const { ModeDocumentRepository } = await import(pathToFileURL(distPath('services/modes/ModeDocumentRepository.js')).href);
const { ModeDocumentStore } = await import(pathToFileURL(distPath('services/modes/ModeDocumentStore.js')).href);
const {
  PINNED_DOCUMENT_MAX_CHARS,
  PINNED_DOCUMENT_TOTAL_MAX_CHARS,
} = await import(pathToFileURL(distPath('services/modes/ModeDocumentTypes.js')).href);
const { DatabaseManager } = await import(pathToFileURL(distPath('db/DatabaseManager.js')).href);

// Self-skip under a runner whose ABI cannot load the native module (plain
// node). Precedent: ModeDataSafetyMigration.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

// Temp-DB fixture: the document store/repository boundary is exercised against
// a raw injected better-sqlite3 handle — never DatabaseManager.getInstance().
function newDocumentFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-modedocs-'));
  const dbPath = path.join(dir, 'iago.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // Foreign-key enforcement must be on for every connection, including test DBs.
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE modes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      template_type TEXT NOT NULL DEFAULT 'general',
      custom_context TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const insertMode = db.prepare('INSERT INTO modes (id, name) VALUES (?, ?)');
  const seedModes = (...ids) => ids.forEach((id) => insertMode.run(id, id));
  const repository = new ModeDocumentRepository(db);
  const store = new ModeDocumentStore(repository);
  return { db, dbPath, repository, store, seedModes };
}

const countRows = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

const hasErrorCode = (code) => (err) => Boolean(err) && err.code === code;

test('same content uploaded twice into one mode dedupes bytes and keeps both display names in order', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales');

  const first = store.addDocument({ modeId: 'mode_sales', content: 'SHARED PLAYBOOK BYTES', displayName: 'playbook.md' });
  const second = store.addDocument({ modeId: 'mode_sales', content: 'SHARED PLAYBOOK BYTES', displayName: 'playbook again.md' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  assert.equal(countRows(db, 'documents'), 1);
  assert.equal(countRows(db, 'mode_documents'), 2);
  assert.equal(first.value.documentId, second.value.documentId);
  assert.notEqual(first.value.id, second.value.id);
  const links = db.prepare('SELECT display_name, sort_order FROM mode_documents ORDER BY sort_order ASC').all();
  assert.deepEqual(links.map((l) => l.display_name), ['playbook.md', 'playbook again.md']);
  assert.deepEqual(links.map((l) => l.sort_order), [0, 1]);
  db.close();
});

test('a sha-256 collision row with different content is rejected as document_hash_collision', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, repository, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales');

  const content = 'candidate document content';
  const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  // Mocked collision row: claims the candidate's hash but stores other bytes.
  db.prepare("INSERT INTO documents (id, content_hash, content, byte_size, source_kind) VALUES ('doc_mock', ?, 'mocked different content', 24, 'upload')").run(hash);

  assert.throws(
    () => repository.upsertDocumentByContent({ content }),
    hasErrorCode('document_hash_collision'),
  );
  const viaStore = store.addDocument({ modeId: 'mode_sales', content, displayName: 'candidate.md' });
  assert.equal(viaStore.ok, false);
  assert.equal(viaStore.error.code, 'document_hash_collision');
  assert.equal(countRows(db, 'mode_documents'), 0);
  assert.equal(countRows(db, 'documents'), 1, 'only the mocked row exists');
  db.close();
});

test('the same document can be linked to two modes', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales', 'mode_recruiting');

  const added = store.addDocument({ modeId: 'mode_sales', content: 'SHARED DOC', displayName: 'shared.md' });
  assert.equal(added.ok, true);
  const linked = store.linkDocument({
    modeId: 'mode_recruiting',
    documentId: added.value.documentId,
    displayName: 'shared recruiting copy.md',
  });
  assert.equal(linked.ok, true);

  assert.equal(countRows(db, 'documents'), 1);
  assert.equal(countRows(db, 'mode_documents'), 2);
  const salesDocs = store.getModeDocuments('mode_sales');
  const recruitingDocs = store.getModeDocuments('mode_recruiting');
  assert.equal(salesDocs.length, 1);
  assert.equal(recruitingDocs.length, 1);
  assert.equal(salesDocs[0].documentId, recruitingDocs[0].documentId);
  assert.equal(salesDocs[0].displayName, 'shared.md');
  assert.equal(recruitingDocs[0].displayName, 'shared recruiting copy.md');
  db.close();
});

test('deleting one link keeps the shared document; deleting the last link prunes the document, chunks, and index state', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales', 'mode_recruiting');

  const added = store.addDocument({ modeId: 'mode_sales', content: 'SHARED DOC', displayName: 'shared.md' }).value;
  const linked = store.linkDocument({ modeId: 'mode_recruiting', documentId: added.documentId, displayName: 'shared.md' }).value;
  const now = Date.now();
  db.prepare('INSERT INTO mode_document_chunks (document_id, chunk_index, text, created_at) VALUES (?, 0, ?, ?)').run(added.documentId, 'SHARED DOC', now);
  db.prepare("INSERT INTO mode_document_index_state (document_id, content_hash, indexed_at, chunk_count, status) VALUES (?, ?, ?, 1, 'ready')").run(added.documentId, added.contentHash, now);

  const removedSales = store.removeDocument(added.id);
  assert.equal(removedSales.ok, true);
  assert.equal(removedSales.value.documentId, added.documentId);
  assert.equal(countRows(db, 'documents'), 1, 'document survives while another link exists');
  assert.equal(countRows(db, 'mode_documents'), 1);

  const removedRecruiting = store.removeDocument(linked.id);
  assert.equal(removedRecruiting.ok, true);
  assert.equal(countRows(db, 'mode_documents'), 0);
  assert.equal(countRows(db, 'documents'), 0, 'unlinked document is pruned');
  assert.equal(countRows(db, 'mode_document_chunks'), 0, 'unlinked document chunks are pruned');
  assert.equal(countRows(db, 'mode_document_index_state'), 0, 'unlinked document index state is pruned');
  db.close();
});

test('duplicating mode links copies pinned and sort_order but reuses document_id', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales', 'mode_target');

  const pinnedLink = store.addDocument({ modeId: 'mode_sales', content: 'PINNED PLAYBOOK', displayName: 'pinned.md', pinned: true, sortOrder: 0 }).value;
  const unpinnedLink = store.addDocument({ modeId: 'mode_sales', content: 'REFERENCE NOTES', displayName: 'notes.md', sortOrder: 7 }).value;

  const duplicated = store.duplicateModeDocuments('mode_sales', 'mode_target');
  assert.equal(duplicated.ok, true);
  assert.equal(duplicated.value.length, 2);

  assert.equal(countRows(db, 'documents'), 2, 'no document bytes were duplicated');
  assert.equal(countRows(db, 'mode_documents'), 4);

  const byDoc = new Map(duplicated.value.map((link) => [link.documentId, link]));
  const copiedPinned = byDoc.get(pinnedLink.documentId);
  const copiedUnpinned = byDoc.get(unpinnedLink.documentId);
  assert.ok(copiedPinned && copiedUnpinned);
  assert.equal(copiedPinned.pinned, true);
  assert.equal(copiedPinned.sortOrder, 0);
  assert.equal(copiedPinned.displayName, 'pinned.md');
  assert.equal(copiedUnpinned.pinned, false);
  assert.equal(copiedUnpinned.sortOrder, 7);
  assert.notEqual(copiedPinned.id, pinnedLink.id);
  assert.equal(copiedPinned.documentId, pinnedLink.documentId);
  assert.equal(copiedUnpinned.documentId, unpinnedLink.documentId);
  db.close();
});

test('an oversized single pinned document is refused on every pinned write path and leaves the DB unchanged', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const oversized = 'x'.repeat(PINNED_DOCUMENT_MAX_CHARS + 1);
  assert.ok(PINNED_DOCUMENT_MAX_CHARS < PINNED_DOCUMENT_TOTAL_MAX_CHARS);

  // Repository boundary: linkModeDocument({ pinned: true }).
  {
    const { db, repository, seedModes } = newDocumentFixture();
    seedModes('mode_sales');
    const doc = repository.upsertDocumentByContent({ content: oversized });
    const before = countRows(db, 'documents');
    assert.throws(
      () => repository.linkModeDocument({ modeId: 'mode_sales', documentId: doc.id, displayName: 'big.md', pinned: true }),
      hasErrorCode('pinned_document_too_large'),
    );
    assert.equal(countRows(db, 'mode_documents'), 0);
    assert.equal(countRows(db, 'documents'), before);
    db.close();
  }

  // Store boundary: addDocument({ pinned: true }) must roll back the upsert too.
  {
    const { db, store, seedModes } = newDocumentFixture();
    seedModes('mode_sales');
    const result = store.addDocument({ modeId: 'mode_sales', content: oversized, displayName: 'big.md', pinned: true });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'pinned_document_too_large');
    assert.equal(countRows(db, 'mode_documents'), 0);
    assert.equal(countRows(db, 'documents'), 0, 'failed pinned add must not leak an unlinked document row');
    db.close();
  }
});

test('a pinned set over the total budget is refused by pin toggles, link creation, and duplicate copy', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, repository, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales', 'mode_target', 'mode_target_direct');
  const maxed = (char) => char.repeat(PINNED_DOCUMENT_MAX_CHARS);

  // Boundary success: one max-size pin, then a second landing exactly on the total budget.
  const a = store.addDocument({ modeId: 'mode_sales', content: maxed('a'), displayName: 'a.md', pinned: true });
  const b = store.addDocument({ modeId: 'mode_sales', content: maxed('b'), displayName: 'b.md', pinned: true });
  assert.equal(a.ok, true, 'single document at the per-document limit is allowed');
  assert.equal(b.ok, true, 'total at exactly the budget is allowed');

  const c = store.addDocument({ modeId: 'mode_sales', content: 'c', displayName: 'c.md' });
  assert.equal(c.ok, true);

  // Repository boundary: setModeDocumentPinned(..., true) directly.
  assert.throws(
    () => repository.setModeDocumentPinned(c.value.id, true),
    hasErrorCode('pinned_documents_over_budget'),
  );
  assert.equal(db.prepare('SELECT pinned FROM mode_documents WHERE id = ?').get(c.value.id).pinned, 0);

  // Store boundary: same toggle through the converting service API.
  const toggled = store.setDocumentPinned(c.value.id, true);
  assert.equal(toggled.ok, false);
  assert.equal(toggled.error.code, 'pinned_documents_over_budget');
  assert.equal(db.prepare('SELECT pinned FROM mode_documents WHERE id = ?').get(c.value.id).pinned, 0);

  // Store duplicate path: copying the at-budget pinned set onto an existing pin overflows.
  const targetPin = store.addDocument({ modeId: 'mode_target', content: 't', displayName: 't.md', pinned: true });
  assert.equal(targetPin.ok, true);
  const viaStore = store.duplicateModeDocuments('mode_sales', 'mode_target');
  assert.equal(viaStore.ok, false);
  assert.equal(viaStore.error.code, 'pinned_documents_over_budget');
  assert.equal(countRows(db, 'mode_documents'), 4, 'no partial copy landed (a, b, c, target pin only)');

  // Repository duplicate path called directly (bypassing the store entirely).
  const directPin = store.addDocument({ modeId: 'mode_target_direct', content: 'd', displayName: 'd.md', pinned: true });
  assert.equal(directPin.ok, true);
  assert.throws(
    () => repository.copyModeDocumentLinks('mode_sales', 'mode_target_direct'),
    hasErrorCode('pinned_documents_over_budget'),
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_documents WHERE mode_id = ?').get('mode_target_direct').n, 1);
  db.close();
});

test('DatabaseManager.deleteMode surfaces transaction failures and leaves every row intact', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, dbPath, store, seedModes } = newDocumentFixture();
  seedModes('mode_sales', 'mode_recruiting');

  store.addDocument({ modeId: 'mode_sales', content: 'SALES ONLY DOC', displayName: 'only.md' });

  // Fault injection: unlinked-document pruning blows up mid-transaction. (A bare
  // DROP TABLE self-heals — the repository constructor re-creates it with IF NOT
  // EXISTS — so corrupt the SHAPE instead: the table survives construction but
  // the DELETE's document_id column does not exist.)
  db.exec("DROP TABLE mode_document_index_state; CREATE TABLE mode_document_index_state (bogus TEXT)");

  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.dbPath = dbPath;
  const failed = dm.deleteMode('mode_sales');
  assert.equal(
    failed?.success,
    false,
    'a failed deletion must surface a structured {success:false} so the IPC handler resolves success:false, never a fabricated success',
  );
  assert.match(
    String(failed?.error ?? ''),
    /document_id|no such column|no such table/i,
    'the failure must carry the underlying database error message',
  );
  // Single transaction → full rollback: mode row and its link both survive.
  assert.ok(db.prepare('SELECT 1 FROM modes WHERE id = ?').get('mode_sales'), 'mode row intact after failed delete');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_documents WHERE mode_id = ?').get('mode_sales').n, 1, 'document link intact after failed delete');
  db.close();
});

test('mode deletion removes mode_documents links and prunes unlinked documents even with foreign keys disabled', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { db, dbPath, store, seedModes } = newDocumentFixture();
  // Simulate installs where SQLite foreign-key enforcement is unavailable:
  // deleteMode must clean up document rows explicitly, not rely on cascades.
  db.pragma('foreign_keys = OFF');
  seedModes('mode_sales', 'mode_recruiting');

  const shared = store.addDocument({ modeId: 'mode_sales', content: 'SHARED DOC', displayName: 'shared.md' }).value;
  const salesOnly = store.addDocument({ modeId: 'mode_sales', content: 'SALES ONLY DOC', displayName: 'only.md' }).value;
  store.linkDocument({ modeId: 'mode_recruiting', documentId: shared.documentId, displayName: 'shared.md' });
  const now = Date.now();
  db.prepare('INSERT INTO mode_document_chunks (document_id, chunk_index, text, created_at) VALUES (?, 0, ?, ?)').run(salesOnly.documentId, 'SALES ONLY DOC', now);
  db.prepare("INSERT INTO mode_document_index_state (document_id, content_hash, indexed_at, chunk_count, status) VALUES (?, ?, ?, 1, 'ready')").run(salesOnly.documentId, salesOnly.contentHash, now);

  // Drive the real production deleteMode on the provisioned handle (precedent:
  // ModeDataSafetyMigration.test.mjs newDM harness).
  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.dbPath = dbPath;
  assert.deepEqual(
    dm.deleteMode('mode_sales'),
    { success: true },
    'a successful deletion resolves exactly {success:true} — success means the rows were actually deleted',
  );

  assert.equal(db.prepare('SELECT 1 FROM modes WHERE id = ?').get('mode_sales'), undefined);
  assert.equal(countRows(db, 'mode_documents'), 1, 'only the foreign-mode link survives');
  assert.equal(db.prepare('SELECT 1 FROM documents WHERE id = ?').get(salesOnly.documentId), undefined, 'unlinked document pruned');
  assert.equal(db.prepare('SELECT 1 FROM mode_document_chunks WHERE document_id = ?').get(salesOnly.documentId), undefined, 'unlinked chunks pruned');
  assert.equal(db.prepare('SELECT 1 FROM mode_document_index_state WHERE document_id = ?').get(salesOnly.documentId), undefined, 'unlinked index state pruned');
  assert.ok(db.prepare('SELECT 1 FROM documents WHERE id = ?').get(shared.documentId), 'shared document kept for the surviving link');
  db.close();
});
