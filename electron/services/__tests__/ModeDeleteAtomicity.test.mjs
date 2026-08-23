// electron/services/__tests__/ModeDeleteAtomicity.test.mjs
//
// Mode deletion must be ONE atomic transaction end-to-end and surface failures:
// before the fix, ModesManager.deleteMode removed each document link in a
// SEPARATE store transaction (ignoring returned failures/swallowing throws),
// THEN ran DatabaseManager.deleteMode's own transaction which caught its own
// error — a crash/failure between phases leaves the mode present but stripped
// of some document links while the IPC handler still reports success.
//
// Fault injection: dropping mode_document_index_state makes every unlinked-doc
// prune throw mid-delete. Pre-fix observable state after the "successful"
// delete: mode row intact, one shared-doc link already stripped (silent partial
// data loss). Post-fix: a structured {success:false} result (failure surfaces
// up the manager/IPC seams as the modes:delete ack — never fabricated
// success), and every row left untouched.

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
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-del-atomicity-')),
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

test('mode deletion is atomic end-to-end: a mid-delete failure surfaces as {success:false} and strips nothing', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();

  const mode = mgr.createModeFromPreset({ presetId: 'sales', name: 'Atomic Delete Victim' });
  const other = mgr.createModeFromPreset({ presetId: 'sales', name: 'Atomic Delete Keeper' });

  // Doc A: shared — identical content added to BOTH modes links the same
  // deduped byte row (MODE document store dedupes by content identity), so its
  // prune no-ops while the keeper link survives.
  mgr.addTextDocument({ modeId: mode.id, displayName: 'shared-playbook.md', content: 'shared atomicity doc A', pinned: false });
  const sharedA = mgr.addTextDocument({ modeId: other.id, displayName: 'shared-playbook.md', content: 'shared atomicity doc A', pinned: false });
  // Doc B: exclusive to the victim mode (prune WILL try to drop bytes+state).
  mgr.addTextDocument({ modeId: mode.id, displayName: 'victim-only.md', content: 'exclusive atomicity doc B', pinned: false });

  // Fault: any prune of an UNLINKED document throws. A bare DROP TABLE
  // self-heals (the repository constructor re-creates it with IF NOT EXISTS),
  // so corrupt the SHAPE instead: table survives construction, the DELETE's
  // document_id column does not exist.
  const { DatabaseManager } = await import(distUrl('electron/db/DatabaseManager.js'));
  const dbFile = DatabaseManager.getInstance().getDbPath();
  const Database = cjsRequire('better-sqlite3');
  const probe = new Database(dbFile);
  probe.exec('DROP TABLE IF EXISTS mode_document_index_state; CREATE TABLE mode_document_index_state (bogus TEXT)');
  probe.close();

  const result = mgr.deleteMode(mode.id);
  assert.equal(
    result?.success,
    false,
    'a failing delete must surface a structured failure — IPC resolves success:false, not a fabricated success',
  );
  assert.match(
    String(result?.error ?? ''),
    /document_id|no such column|no such table/i,
    'the failure must carry the underlying database error message',
  );

  // Every row untouched: the mode survived, and no document link was stripped.
  const check = new Database(dbFile, { readonly: true });
  const modeRow = check.prepare('SELECT id, name FROM modes WHERE id = ?').get(mode.id);
  assert.ok(modeRow, 'failed deletion leaves the mode row intact (atomic rollback)');
  const links = check.prepare('SELECT mode_id, document_id FROM mode_documents WHERE mode_id = ?').all(mode.id);
  assert.equal(links.length, 2, 'failed deletion strips NO document links (no partial data loss)');
  check.close();
});
