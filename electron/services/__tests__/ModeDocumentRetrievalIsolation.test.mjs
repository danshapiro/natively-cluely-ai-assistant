import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = (rel) => path.resolve(__dirname, '../../../dist-electron/electron', rel);

const { ModeDocumentRepository } = await import(pathToFileURL(distPath('services/modes/ModeDocumentRepository.js')).href);
const { ModeDocumentStore } = await import(pathToFileURL(distPath('services/modes/ModeDocumentStore.js')).href);
const { ModeContextRetriever } = await import(pathToFileURL(distPath('services/ModeContextRetriever.js')).href);
const { ModeHybridRetriever } = await import(pathToFileURL(distPath('services/modes/ModeHybridRetriever.js')).href);

// Self-skip under a runner whose ABI cannot load the native module (plain
// node). Precedent: ModeDataSafetyMigration.test.mjs.
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

test('unpinned document retrieval is isolated to the requesting mode and never leaks foreign or pinned documents', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-modedoc-isolation-'));
  const db = new Database(path.join(dir, 'iago.db'));
  db.pragma('journal_mode = WAL');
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
    INSERT INTO modes (id, name) VALUES ('mode_sales', 'Sales'), ('mode_recruiting', 'Recruiting');
  `);
  const store = new ModeDocumentStore(new ModeDocumentRepository(db));

  const salesOnly = store.addDocument({ modeId: 'mode_sales', content: 'SALES ONLY DOC', displayName: 'sales.md' }).value;
  const shared = store.addDocument({ modeId: 'mode_sales', content: 'SHARED DOC', displayName: 'shared.md' }).value;
  const sharedRecruitingLink = store.linkDocument({ modeId: 'mode_recruiting', documentId: shared.documentId, displayName: 'shared.md' });
  assert.equal(sharedRecruitingLink.ok, true);
  const recruitingOnly = store.addDocument({ modeId: 'mode_recruiting', content: 'RECRUITING ONLY DOC', displayName: 'recruiting.md' }).value;
  const pinnedSales = store.addDocument({ modeId: 'mode_sales', content: 'PINNED SALES DOC', displayName: 'pinned.md', pinned: true }).value;

  const salesDocs = store.getUnpinnedDocumentsForRetrieval('mode_sales');
  assert.deepEqual(
    salesDocs.map((d) => d.documentId).sort(),
    [salesOnly.documentId, shared.documentId].sort(),
  );
  assert.ok(!salesDocs.some((d) => d.documentId === recruitingOnly.documentId), 'foreign-mode-only document must not leak');
  assert.ok(!salesDocs.some((d) => d.documentId === pinnedSales.documentId), 'pinned document is prompt material, not retrieval material');
  assert.ok(!salesDocs.some((d) => d.pinned), 'pinned docs must not enter retrieval');

  const recruitingDocs = store.getUnpinnedDocumentsForRetrieval('mode_recruiting');
  assert.deepEqual(
    recruitingDocs.map((d) => d.documentId).sort(),
    [recruitingOnly.documentId, shared.documentId].sort(),
  );
  assert.ok(!recruitingDocs.some((d) => d.documentId === salesOnly.documentId), 'foreign-mode-only document must not leak');

  const pinnedRows = store.getPinnedDocuments('mode_sales');
  assert.deepEqual(pinnedRows.map((d) => d.documentId), [pinnedSales.documentId]);
  assert.deepEqual(store.getPinnedDocuments('mode_recruiting'), []);

  assert.deepEqual(store.getUnpinnedDocumentsForRetrieval('mode_unknown'), [], 'unknown mode retrieves nothing');
  db.close();
});

// ── Task 3: production retrieval entry point is mode-scoped ───────────────
//
// Retrieval must be store/retriever-driven off the shared document tables:
// callers pass ONLY a modeId, never a caller-supplied document list, so
// isolation cannot depend on caller discipline.

const notReadyPipeline = {
  isReady: () => false,
  getActiveSpaceKey: () => undefined,
  getEmbeddingForQuery: async () => [1, 0, 0, 0],
  getEmbeddings: async (texts) => texts.map(() => [0, 1, 0, 0]),
  getEmbedding: async () => [0, 1, 0, 0],
};

function makeDocumentDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-modedoc-retrieval-'));
  const db = new Database(path.join(dir, 'iago.db'));
  db.pragma('journal_mode = WAL');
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
    INSERT INTO modes (id, name) VALUES ('mode_sales', 'Sales'), ('mode_recruiting', 'Recruiting');
  `);
  return db;
}

test('retrieveForMode retrieves unpinned documents for the requesting mode only', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const db = makeDocumentDb();
  const store = new ModeDocumentStore(new ModeDocumentRepository(db));

  store.addDocument({
    modeId: 'mode_sales',
    displayName: 'sales-playbook.md',
    content: 'The secret hiring scorecard rubric for enterprise deals lives in SALES_ONLY_SENTINEL material.',
  });
  // A foreign-mode document whose words overlap the query strongly — would
  // score high if the mode boundary were bypassed.
  store.addDocument({
    modeId: 'mode_recruiting',
    displayName: 'scorecard.md',
    content: 'RECRUITING_ONLY_SENTINEL: secret hiring scorecard details for recruiting interviews.',
    pinned: false,
  });
  store.addDocument({
    modeId: 'mode_sales',
    displayName: 'pinned-secret.md',
    content: 'PINNED sales document, excluded from retrieval even though it mentions hiring scorecard.',
    pinned: true,
  });

  const storeRetrievers = [
    ['ModeContextRetriever (lexical)', new ModeContextRetriever({ documentStore: store })],
    ['ModeHybridRetriever (embedder down)', new ModeHybridRetriever(db, {}, notReadyPipeline, store)],
  ];
  for (const [label, retriever] of storeRetrievers) {
    const result = await retriever.retrieveForMode({ modeId: 'mode_sales', query: 'secret hiring scorecard rubric' });
    assert.match(result.formattedContext, /SALES_ONLY_SENTINEL/, `${label} retrieves the mode's own unpinned document`);
    assert.doesNotMatch(result.formattedContext, /RECRUITING_ONLY_SENTINEL/, `${label} never leaks foreign-mode documents`);
    assert.doesNotMatch(result.formattedContext, /pinned-secret\.md/, `${label} never retrieves pinned documents`);

    // Caller-supplied document lists must have NO effect: the entry point is
    // mode-scoped, so foreign material cannot be injected by the caller.
    const injected = await retriever.retrieveForMode({
      modeId: 'mode_sales',
      query: 'secret hiring scorecard rubric',
      documents: [{ documentId: 'doc_recruiting_only', content: 'RECRUITING_ONLY_SENTINEL injected by caller' }],
    });
    assert.doesNotMatch(injected.formattedContext, /RECRUITING_ONLY_SENTINEL/, `${label} ignores caller-supplied documents`);
    assert.deepEqual(injected.formattedContext, result.formattedContext, `${label} result is identical with/without injected documents`);
  }
  db.close();
});

test('Task 3: compiled retriever surface exposes only mode-scoped retrieval', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const modeMethods = Object.getOwnPropertyNames(ModeContextRetriever.prototype).filter((name) => /retrieve/i.test(name));
  const hybridMethods = Object.getOwnPropertyNames(ModeHybridRetriever.prototype).filter((name) => /retrieve/i.test(name));
  assert.deepEqual(modeMethods, ['retrieveForMode'], 'ModeContextRetriever exposes only retrieveForMode');
  assert.deepEqual(hybridMethods, ['retrieveForMode'], 'ModeHybridRetriever exposes only retrieveForMode');
});
