// electron/services/__tests__/ModeDocumentDeletePropagation.test.mjs
//
// Individual document deletion must surface failures end-to-end:
// ModeDocumentStore.removeDocument() converts repository failures into a
// structured { ok:false } result instead of throwing, so a ModesManager that
// discards the store result makes `modes:delete-document` report
// { success:true } while the document, its link, and its bytes all survive —
// silent data retention reported as deletion.
//
// Fault injection: corrupting the SHAPE of mode_document_index_state makes the
// unlinked-doc prune throw mid-delete (a plain DROP TABLE self-heals — the
// repository constructor re-creates expected tables on next construction).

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

const electronStub = {
  app: { getPath: () => electronStub.userData, isPackaged: false },
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-docdel-propagate-')),
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch {}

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

test('document deletion surfaces store failures through the manager result; the document survives a failed delete', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();

  const mode = mgr.createModeFromPreset({ presetId: 'sales', name: 'Delete Propagation Victim' });
  const keeper = mgr.addTextDocument({ modeId: mode.id, displayName: 'keeper.md', content: 'keeper content here', pinned: false });

  // Success path first: the structured result confirms the delete and the
  // document is gone.
  const okResult = mgr.deleteDocument(keeper.id);
  assert.equal(okResult && okResult.success, true, 'a successful delete must report success explicitly');
  assert.equal(mgr.getDocuments(mode.id).length, 0, 'keeper.md deleted');

  // Failure path: corrupt the prune path so every mid-delete failure rolls
  // back transactionally.
  const victim = mgr.addTextDocument({ modeId: mode.id, displayName: 'victim.md', content: 'victim content here', pinned: false });
  const { DatabaseManager } = await import(distUrl('electron/db/DatabaseManager.js'));
  const dbFile = DatabaseManager.getInstance().getDbPath();
  const Database = cjsRequire('better-sqlite3');
  const probe = new Database(dbFile);
  probe.exec('DROP TABLE IF EXISTS mode_document_index_state; CREATE TABLE mode_document_index_state (bogus TEXT)');
  probe.close();

  const badResult = mgr.deleteDocument(victim.id);
  assert.equal(badResult && badResult.success, false, 'a failed delete must report success:false — the IPC contract depends on it');
  assert.ok(badResult && typeof badResult.error === 'string' && badResult.error.length > 0, 'structured error code present');

  // Nothing was lost: the link AND the shared byte row survived the rollback.
  const remaining = mgr.getDocuments(mode.id);
  assert.equal(remaining.length, 1, 'a failed delete must not strip the document');
  assert.equal(remaining[0].id, victim.id);
});
