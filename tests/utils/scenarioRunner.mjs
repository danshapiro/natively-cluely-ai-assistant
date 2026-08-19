// tests/utils/scenarioRunner.mjs
// Drives a single mode scenario through the Task-3 mode-document retrieval
// surface: ModeDocumentStore (real SQLite) + ModeContextRetriever.
//   1. seed BOTH modes' fixture content as mode documents in one real DB
//   2. retrieve for the requesting mode via retrieveForMode({ modeId, ... })
//   3. return everything the test needs to assert on
//
// Callers may pass documents for SEVERAL modes: the point of the harness is to
// prove the store-scoped boundary — a tempting query in mode B must never
// surface mode A's documents. There is intentionally NO way to hand the
// retriever a caller-supplied document list anymore (Task 3 isolation).
//
// Runs under the Electron Node runtime (ELECTRON_RUN_AS_NODE) — better-sqlite3
// is an Electron-ABI native module here.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = (rel) => path.resolve(__dirname, '../../dist-electron/electron', rel);

/** True when the Electron-ABI native sqlite module loads in this runner. */
export function sqliteAvailable() {
  try {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.close();
    return true;
  } catch {
    return false;
  }
}

let _modulesPromise = null;
async function loadModules() {
  if (!_modulesPromise) {
    _modulesPromise = (async () => ({
      ModeDocumentRepository: (await import(pathToFileURL(distPath('services/modes/ModeDocumentRepository.js')).href)).ModeDocumentRepository,
      ModeDocumentStore: (await import(pathToFileURL(distPath('services/modes/ModeDocumentStore.js')).href)).ModeDocumentStore,
      ModeContextRetriever: (await import(pathToFileURL(distPath('services/ModeContextRetriever.js')).href)).ModeContextRetriever,
    }))();
  }
  return _modulesPromise;
}

/**
 * @param {object} params
 * @param {Array<{ id: string, name?: string, templateType?: string }>} params.modes
 *   Every mode present in the shared document store.
 * @param {Array<{ modeId: string, fileName: string, content: string, pinned?: boolean }>} params.documents
 *   The documents to seed, tagged by modeId.
 * @param {string} params.modeId   The mode to retrieve FOR (the "now active" mode).
 * @param {string} params.query
 * @param {string} [params.transcript]
 * @param {number} [params.tokenBudget]
 */
export async function runScenario({ modes, documents, modeId, query, transcript, tokenBudget }) {
  const Database = require('better-sqlite3');
  const { ModeDocumentRepository, ModeDocumentStore, ModeContextRetriever } = await loadModules();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-scenario-'));
  const db = new Database(path.join(dir, 'iago.db'));
  try {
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
    `);
    const insert = db.prepare('INSERT INTO modes (id, name, template_type) VALUES (?, ?, ?)');
    for (const m of modes) insert.run(m.id, m.name ?? m.id, m.templateType ?? 'general');

    const store = new ModeDocumentStore(new ModeDocumentRepository(db));
    for (const d of documents) {
      const res = store.addDocument({
        modeId: d.modeId,
        displayName: d.fileName,
        content: d.content,
        pinned: d.pinned === true,
      });
      if (!res.ok) throw new Error(`addDocument failed for ${d.modeId}/${d.fileName}: ${res.error ?? 'unknown'}`);
    }

    // Injected store, no hybrid retriever => the production lexical fallback
    // path over the store's unpinned documents for the requesting mode only.
    const retriever = new ModeContextRetriever({ documentStore: store });
    return await retriever.retrieveForMode({ modeId, query, transcript, tokenBudget });
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}
