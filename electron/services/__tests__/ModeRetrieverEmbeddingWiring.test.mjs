// electron/services/__tests__/ModeRetrieverEmbeddingWiring.test.mjs
//
// Production-composition lifecycle for mode-document embeddings: the
// ModeContextRetriever built by `new ModeContextRetriever()` (production path,
// no injected deps) must use the RAGManager-owned, ALREADY-INITIALIZED
// embedding pipeline — never a fresh `new EmbeddingPipeline()` whose provider
// stays null forever. Without the shared pipeline every mode-document index op
// records 'lexical_only' and every retrieval bypasses hybrid embeddings.
//
// The main-process wiring performs the sharing at startup:
//   ModesManager.getInstance().setEmbeddingPipeline(ragManager.getEmbeddingPipeline())
// This suite proves the retriever+manager surface that wiring relies on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const cjsRequire = createRequire(import.meta.url);

// Stub `electron` BEFORE importing dist bundles so DatabaseManager lands on a
// throwaway temp userData dir (precedent: ModesManager.test.mjs).
const electronStub = {
  app: { getPath: () => electronStub.userData, isPackaged: false },
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-emb-wiring-')),
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const sqliteAvailable = (() => {
  try {
    const Database = cjsRequire('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch { return false; }
})();

function distUrl(rel) {
  return pathToFileURL(path.resolve(repoRoot, 'dist-electron', rel)).href;
}

function makeReadyPipeline() {
  const calls = { batch: 0, query: 0 };
  return {
    calls,
    isReady: () => true,
    getActiveSpaceKey: () => 'unit:embed-stub:4',
    getEmbeddingForQuery: async () => { calls.query++; return [1, 0, 0, 0]; },
    getEmbeddings: async (texts) => { calls.batch++; return texts.map(() => [0.9, 0.1, 0, 0]); },
    getEmbedding: async () => [0.9, 0.1, 0, 0],
  };
}

test('production composition shares the initialized RAGManager pipeline: documents index to ready, not lexical_only', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModeContextRetriever } = await import(distUrl('electron/services/ModeContextRetriever.js'));
  const { DatabaseManager } = await import(distUrl('electron/db/DatabaseManager.js'));

  const dbm = DatabaseManager.getInstance();
  assert.ok(dbm.getDb(), 'temp production database initialized');
  const docStore = dbm.getModeDocumentStore();
  assert.ok(docStore, 'mode document store available');

  // Migrations seed a default 'mode_general_default' row — a real modes.id to
  // satisfy the document-links foreign key.
  const pipeline = makeReadyPipeline();

  // Production composition: exactly what ModesManager constructs by default.
  const retriever = new ModeContextRetriever();
  // …plus the wiring main.ts performs once RAGManager is initialized.
  retriever.setEmbeddingPipeline(pipeline);

  const added = docStore.addDocument({
    modeId: 'mode_general_default',
    displayName: 'wiring-probe.md',
    content: 'enterprise wiring probe: hybrid embeddings over shared document chunks with SSO pricing guidance',
    pinned: false,
  });
  assert.equal(added.ok, true);

  await retriever.indexDocument(added.value);
  const status = retriever.getDocumentIndexStatus(added.value.documentId);
  assert.equal(status.status, 'ready',
    'with the shared initialized pipeline, the document embeds and persists vectors (never the never-initialized fresh pipeline)');
  assert.equal(status.chunkCount > 0, true, 'chunks persisted');
  assert.equal(pipeline.calls.batch > 0, true, 'chunk embeddings flowed through the injected shared pipeline');

  // Control: the same composition WITHOUT the shared pipeline wired records
  // lexical_only — the pre-fix production state for EVERY mode document.
  const unshared = new ModeContextRetriever();
  const added2 = docStore.addDocument({
    modeId: 'mode_general_default',
    displayName: 'wiring-control.md',
    content: 'unshared control document about enterprise pricing and onboarding playbooks',
    pinned: false,
  });
  assert.equal(added2.ok, true);
  await unshared.indexDocument(added2.value);
  assert.equal(unshared.getDocumentIndexStatus(added2.value.documentId).status, 'lexical_only',
    'control: without wiring, the self-composed pipeline stays uninitialized (documents the pre-fix bug state)');
});

test('ModesManager.setEmbeddingPipeline forwards into the default production retriever', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));

  const mgr = ModesManager.getInstance();
  const pipeline = makeReadyPipeline();
  assert.equal(typeof mgr.setEmbeddingPipeline, 'function',
    'ModesManager exposes the startup wiring surface for sharing the RAGManager pipeline');
  mgr.setEmbeddingPipeline(pipeline);

  // Observable through the manager's public document APIs: after the shared
  // pipeline is set, a document indexed through the manager must embed (status
  // 'ready', chunkCount > 0), proving the default retriever now uses the
  // shared initialized pipeline rather than its own never-initialized one.
  const doc = mgr.addTextDocument({
    modeId: 'mode_general_default',
    displayName: 'manager-wiring-probe.md',
    content: 'manager-level wiring probe: onboarding checklist with enterprise pricing guidance',
    pinned: false,
  });
  await mgr.indexModeDocument(doc);

  const statuses = mgr.getDocumentIndexStatuses('mode_general_default');
  const row = statuses.find((s) => s.documentId === doc.documentId);
  assert.ok(row, 'index status row exists for the uploaded document');
  assert.equal(row.status, 'ready',
    'manager-level indexing reaches the shared pipeline (was: lexical_only for every mode document)');
  assert.equal(pipeline.calls.batch > 0, true, 'the manager path embeds through the injected pipeline');
});
