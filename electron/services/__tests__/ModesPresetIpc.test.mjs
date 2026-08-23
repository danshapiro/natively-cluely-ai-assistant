import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modulePath = path.resolve(__dirname, '../../../dist-electron/electron/ipc/modesIpc.js');
const { registerModePresetIpcHandlers } = await import(pathToFileURL(modulePath).href);
const artifactDir = process.env.TRY_ARTIFACT_DIR ? path.resolve(process.env.TRY_ARTIFACT_DIR, 'ipc') : null;

function writeArtifact(name, value) {
  if (!artifactDir) return;
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, name), JSON.stringify(value, null, 2));
}

function fakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
}

test('production modes IPC seam delegates saved settings and refreshes active runtime state', async () => {
  const ipc = fakeIpc();
  const events = [];
  const refreshCalls = [];
  const managerCalls = [];
  const modesManager = {
    getPresetLibrary: () => [{ id: 'dnd-dm-helper', label: 'D&D DM Helper' }],
    createModeFromPreset: (payload) => {
      managerCalls.push(['createModeFromPreset', payload]);
      return { id: 'mode_dnd', name: payload.name, templateType: 'dnd-dm-helper' };
    },
    getModeSettings: (modeId) => ({ id: modeId, settings: { modeKind: 'dnd-dm-helper' }, revision: 2 }),
    updateModeSettings: (modeId, settings, expectedRevision) => {
      managerCalls.push(['updateModeSettings', modeId, settings, expectedRevision]);
      return { success: true, revision: 3, dynamicActionWarnings: [] };
    },
    resetModeToPreset: (modeId, presetId) => {
      managerCalls.push(['resetModeToPreset', modeId, presetId]);
      return { success: true, revision: 4 };
    },
    exportMode: (modeId) => ({ format: 'iago.mode.v2', mode: { name: modeId }, documents: { documentContentsIncluded: false, files: [] } }),
    importMode: (payload) => ({ success: true, mode: { id: 'mode_imported', name: payload.mode.name }, documentContentsIncluded: false }),
    updateMode: (modeId, updates) => {
      managerCalls.push(['updateMode', modeId, updates]);
    },
    getActiveMode: () => ({ id: 'mode_dnd', name: 'Curse of Strahd' }),
    getModes: () => [{ id: 'mode_dnd', templateType: 'dnd-dm-helper' }],
  };

  registerModePresetIpcHandlers({
    ipc,
    appState: { getIntelligenceManager: () => ({ reloadTriggerConfig: () => refreshCalls.push('reloadTriggerConfig') }) },
    deps: {
      getModesManager: () => modesManager,
      isProOrTrialActive: () => true,
      refreshActiveMode: (reason, modeId) => refreshCalls.push(`${reason}:${modeId}`),
      sendToWindows: (channel, payload) => events.push([channel, payload]),
      refreshDynamicActionContextForActiveMode: (modeId) => refreshCalls.push(`refresh-dynamic-actions:${modeId}`),
    },
  });

  // Task 6: the unrevisioned trigger bypass channels are gone from the seam.
  assert.equal(ipc.handlers.get('trigger:get-config'), undefined, 'trigger:get-config must not be registered');
  assert.equal(ipc.handlers.get('trigger:set-config'), undefined, 'trigger:set-config must not be registered');
  // The Task 5 reference-file bridge channels never existed on the seam and
  // must not reappear.
  assert.equal(ipc.handlers.get('modes:get-reference-files'), undefined, 'modes:get-reference-files must not be registered');
  assert.equal(ipc.handlers.get('modes:upload-reference-file'), undefined, 'modes:upload-reference-file must not be registered');

  assert.deepEqual(await ipc.handlers.get('modes:get-presets')(), { success: true, presets: [{ id: 'dnd-dm-helper', label: 'D&D DM Helper' }] });
  assert.equal((await ipc.handlers.get('modes:create-from-preset')({}, { presetId: 'dnd-dm-helper', name: 'Curse of Strahd' })).mode.id, 'mode_dnd');
  assert.equal((await ipc.handlers.get('modes:update-settings')({}, 'mode_dnd', { userPrompt: 'keep vampire secret' }, 2)).revision, 3);
  assert.equal((await ipc.handlers.get('modes:reset-to-preset')({}, 'mode_dnd', 'dnd-dm-helper')).revision, 4);

  // Task 6: trigger policy + dynamic actions flow through the revisioned
  // settings path. A dynamicActions patch for the ACTIVE mode triggers the
  // runtime detector refresh (the modesUpdateSettings patch replaces the old
  // trigger:set-config → reloadTriggerConfig bypass).
  const triggerPatch = {
    triggerConfig: { enabled: true },
    dynamicActions: [{ id: 'act_1', enabled: true, type: 'dm_rules_question', label: 'Rules', priority: 0.5, promptInstruction: 'Answer.', patterns: [{ id: 'p1', kind: 'phrase', value: 'what is the dc' }] }],
  };
  const triggerResult = await ipc.handlers.get('modes:update-settings')({}, 'mode_dnd', triggerPatch, 3);
  assert.equal(triggerResult.revision, 3);
  assert.ok(refreshCalls.includes('refresh-dynamic-actions:mode_dnd'),
    'a dynamicActions patch for the active mode refreshes the running detector');

  // Same patch for a NON-active mode must not touch the running session.
  refreshCalls.length = 0;
  modesManager.getActiveMode = () => ({ id: 'mode_other', name: 'Other' });
  await ipc.handlers.get('modes:update-settings')({}, 'mode_dnd', triggerPatch, 3);
  assert.ok(!refreshCalls.includes('refresh-dynamic-actions:mode_dnd'),
    'edits to a non-active mode do not disturb the active session detector');
  modesManager.getActiveMode = () => ({ id: 'mode_dnd', name: 'Curse of Strahd' });

  assert.ok(managerCalls.some(call => call[0] === 'updateModeSettings'));
  assert.ok(refreshCalls.includes('settings-updated:mode_dnd'));
  assert.ok(events.some(([channel, payload]) => channel === 'mode-settings-changed' && payload.modeId === 'mode_dnd'));
  writeArtifact('mode-settings-refresh-evidence.json', {
    managerCalls,
    refreshCalls,
    rendererEvents: events,
    proves: [
      'modes:update-settings refreshes active runtime state',
      'a dynamicActions patch for the active mode refreshes the running detector via refreshDynamicActionContextForActiveMode',
      'production IPC emits mode-settings-changed with modeId payload for renderer reload',
      'trigger:get-config / trigger:set-config are no longer registered on the seam',
    ],
  });
});

test('reset-to-preset and template change refresh the running detector for the ACTIVE mode only', async () => {
  const ipc = fakeIpc();
  const refreshCalls = [];
  let activeId = 'mode_dnd';
  const modesManager = {
    resetModeToPreset: () => ({ success: true, revision: 5 }),
    applyLegacyModeUpdate: () => ({ success: true, revision: 6 }),
    getActiveMode: () => ({ id: activeId }),
    getModes: () => [{ id: 'mode_dnd', templateType: 'dnd-dm-helper' }, { id: 'mode_other', templateType: 'general' }],
  };
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => modesManager,
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
      refreshDynamicActionContextForActiveMode: (modeId) => refreshCalls.push(modeId),
    },
  });

  // Reset of the ACTIVE mode refreshes; reset of a non-active mode does not.
  await ipc.handlers.get('modes:reset-to-preset')({}, 'mode_dnd', 'dnd-dm-helper');
  assert.deepEqual(refreshCalls, ['mode_dnd'], 'reset of the active mode refreshes the running detector');
  refreshCalls.length = 0;
  await ipc.handlers.get('modes:reset-to-preset')({}, 'mode_other', 'general');
  assert.deepEqual(refreshCalls, [], 'reset of a non-active mode never touches the running session');

  // Same discipline for template changes through the row-neutral modes:update
  // channel; a name-only update changes no settings and refreshes nothing.
  await ipc.handlers.get('modes:update')({}, 'mode_dnd', { name: 'Renamed' });
  assert.deepEqual(refreshCalls, [], 'a name-only update refreshes nothing');
  await ipc.handlers.get('modes:update')({}, 'mode_dnd', { templateType: 'sales' });
  assert.deepEqual(refreshCalls, ['mode_dnd'], 'template change of the active mode refreshes the running detector');
  refreshCalls.length = 0;
  await ipc.handlers.get('modes:update')({}, 'mode_other', { templateType: 'sales' });
  assert.deepEqual(refreshCalls, [], 'template change of a non-active mode never touches the running session');
});

test('mode export IPC omits document contents and uses documents terminology', async () => {
  const ipc = fakeIpc();
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        exportMode: () => ({
          format: 'iago.mode.v2',
          mode: { name: 'Campaign' },
          documents: { documentContentsIncluded: false, files: [{ modeDocumentId: 'mdoc_1', documentId: 'doc_1', displayName: 'secrets.md', byteSize: 42, pinned: false }] },
        }),
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
    },
  });

  const exported = await ipc.handlers.get('modes:export')({}, 'mode_dnd');
  const text = JSON.stringify(exported);
  assert.match(text, /documentContentsIncluded/);
  assert.doesNotMatch(text, /referenceFiles|referenceFilesIncluded|referenceFileCount/);
  assert.doesNotMatch(text, /content/);
  assert.doesNotMatch(text, /SECRET_SENTINEL/);
});

test('modes document and duplicate channels delegate to the modes manager', async () => {
  const ipc = fakeIpc();
  const events = [];
  const calls = [];
  const doc = {
    id: 'mdoc_1',
    documentId: 'doc_1',
    modeId: 'mode_dnd',
    displayName: 'lore.md',
    content: 'lore body',
    pinned: false,
    sortOrder: 0,
    createdAt: '2026-08-01T00:00:00.000Z',
  };
  const statuses = [{ modeDocumentId: 'mdoc_1', documentId: 'doc_1', status: 'pending', chunkCount: 0 }];
  const modesManager = {
    getDocuments: (modeId) => { calls.push(['getDocuments', modeId]); return [doc]; },
    addDocument: (params) => { calls.push(['addDocument', params]); return doc; },
    addTextDocument: (params) => { calls.push(['addTextDocument', params]); return { ...doc, id: 'mdoc_2', displayName: params.displayName }; },
    getDocumentIndexStatuses: (modeId) => { calls.push(['getDocumentIndexStatuses', modeId]); return statuses; },
    setDocumentPinned: (modeDocumentId, pinned) => {
      calls.push(['setDocumentPinned', modeDocumentId, pinned]);
      return pinned === 'too-large' ? { success: false, error: 'pinned_document_too_large' } : { success: true };
    },
    deleteDocument: (modeDocumentId) => { calls.push(['deleteDocument', modeDocumentId]); return { success: true }; },
    duplicateMode: (modeId, params) => { calls.push(['duplicateMode', modeId, params]); return { id: 'mode_copy', name: params?.name ?? 'copy', isActive: false }; },
    indexModeDocument: async (document) => { calls.push(['indexModeDocument', document.id]); },
  };
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => modesManager,
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: (channel, payload) => events.push([channel, payload]),
      pickAndParseDocument: async (modeId) => { calls.push(['pickAndParseDocument', modeId]); return { success: true, fileName: 'lore.md', content: 'lore body' }; },
    },
  });

  assert.deepEqual(await ipc.handlers.get('modes:get-documents')({}, 'mode_dnd'), [doc]);

  const uploaded = await ipc.handlers.get('modes:upload-document')({}, 'mode_dnd');
  assert.equal(uploaded.success, true);
  assert.equal(uploaded.document.id, 'mdoc_1');
  assert.deepEqual(uploaded.indexStatus, statuses[0], 'upload returns the linked document plus its current index status');
  const addCall = calls.find(call => call[0] === 'addDocument')?.[1];
  assert.equal(addCall.modeId, 'mode_dnd');
  assert.equal(addCall.displayName, 'lore.md');
  assert.equal(addCall.content, 'lore body');
  assert.equal(addCall.pinned, false, 'uploaded documents default to unpinned');

  // Unpinned documents kick fire-and-forget indexing and broadcast the
  // renamed async status event once indexing settles.
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(calls.some(call => call[0] === 'indexModeDocument' && call[1] === 'mdoc_1'));
  assert.ok(events.some(([channel, payload]) =>
    channel === 'mode-document-index-status' &&
    payload.modeId === 'mode_dnd' &&
    payload.modeDocumentId === 'mdoc_1' &&
    payload.documentId === 'doc_1' &&
    typeof payload.status === 'string'));

  const addedText = await ipc.handlers.get('modes:add-text-document')({}, { modeId: 'mode_dnd', displayName: 'typed.md', content: 'typed body' });
  assert.equal(addedText.success, true);
  assert.equal(addedText.document.id, 'mdoc_2');
  assert.deepEqual(calls.find(call => call[0] === 'addTextDocument')?.[1], { modeId: 'mode_dnd', displayName: 'typed.md', content: 'typed body' });

  assert.deepEqual(await ipc.handlers.get('modes:get-document-index-status')({}, 'mode_dnd'), { success: true, statuses });

  assert.deepEqual(await ipc.handlers.get('modes:set-document-pinned')({}, 'mdoc_1', true), { success: true });
  assert.deepEqual(
    await ipc.handlers.get('modes:set-document-pinned')({}, 'mdoc_1', 'too-large'),
    { success: false, error: 'pinned_document_too_large' },
    'pin-budget failures propagate the structured error so the toggle never stays falsely on',
  );

  assert.deepEqual(await ipc.handlers.get('modes:delete-document')({}, 'mdoc_1'), { success: true });
  assert.ok(calls.some(call => call[0] === 'deleteDocument' && call[1] === 'mdoc_1'));

  const duplicated = await ipc.handlers.get('modes:duplicate')({}, 'mode_dnd', 'Campaign Copy');
  assert.equal(duplicated.success, true);
  assert.equal(duplicated.mode.id, 'mode_copy');
  assert.equal(duplicated.mode.name, 'Campaign Copy');
  assert.ok(events.some(([channel, payload]) =>
    channel === 'mode-settings-changed' && payload.modeId === 'mode_copy' && payload.reason === 'mode-duplicated'));

  writeArtifact('mode-document-duplicate-ipc-evidence.json', {
    calls,
    events,
    proves: [
      'modes:get-documents / upload-document / add-text-document / get-document-index-status / set-document-pinned / delete-document / duplicate delegate to the modes manager',
      'unpinned uploads kick indexing and broadcast mode-document-index-status with modeDocumentId/documentId',
      'modes:duplicate emits mode-settings-changed for the new inactive mode',
    ],
  });
});

test('modes document channels require pro for mutations and report picker cancellation', async () => {
  const ipc = fakeIpc();
  const calls = [];
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        addDocument: () => { calls.push('addDocument'); throw new Error('should not run'); },
        addTextDocument: () => { calls.push('addTextDocument'); throw new Error('should not run'); },
        deleteDocument: () => { calls.push('deleteDocument'); throw new Error('should not run'); },
        setDocumentPinned: () => { calls.push('setDocumentPinned'); throw new Error('should not run'); },
        duplicateMode: () => { calls.push('duplicateMode'); throw new Error('should not run'); },
      }),
      isProOrTrialActive: () => false,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
      pickAndParseDocument: async () => ({ success: true, fileName: 'x.md', content: 'x' }),
    },
  });

  for (const channel of ['modes:upload-document', 'modes:add-text-document', 'modes:delete-document', 'modes:set-document-pinned', 'modes:duplicate']) {
    const result = await ipc.handlers.get(channel)({}, 'mode_dnd');
    assert.deepEqual(result, { success: false, error: 'pro_required' }, `${channel} must be pro-gated`);
  }
  assert.equal(calls.length, 0, 'pro gate must run before any manager mutation');

  const ipc2 = fakeIpc();
  registerModePresetIpcHandlers({
    ipc: ipc2,
    appState: {},
    deps: {
      getModesManager: () => ({ addDocument: () => { throw new Error('should not run'); } }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
      pickAndParseDocument: async () => ({ success: false, cancelled: true }),
    },
  });
  assert.deepEqual(await ipc2.handlers.get('modes:upload-document')({}, 'mode_dnd'), { success: false, cancelled: true });
});

test('modes:add-text-document and modes:duplicate never leak raw sqlite error text to the renderer', async () => {
  const ipc = fakeIpc();
  let failure = null;
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        addTextDocument: () => { throw failure; },
        duplicateMode: () => { throw failure; },
        getDocumentIndexStatuses: () => [],
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
    },
  });

  // Uncoded better-sqlite3-style throw: the message embeds SQL text and an
  // absolute path. Neither may cross the IPC boundary (FIX-009 posture,
  // matching the hardened modes:upload-document production catch).
  failure = new Error('SQLITE_CANTOPEN: unable to open database file C:\\Users\\dan\\AppData\\secret\\iago.sqlite while running CREATE TABLE modes (id TEXT PRIMARY KEY)');

  const added = await ipc.handlers.get('modes:add-text-document')({}, { modeId: 'mode_dnd', displayName: 'typed.md', content: 'typed body' });
  assert.equal(added.success, false);
  assert.doesNotMatch(String(added.error), /SQLITE_CANTOPEN|CREATE TABLE|C:\\Users/i,
    'modes:add-text-document must not echo raw sqlite error text to the renderer');
  assert.equal(added.error, 'document_add_failed');

  const duplicated = await ipc.handlers.get('modes:duplicate')({}, 'mode_dnd', 'Campaign Copy');
  assert.equal(duplicated.success, false);
  assert.doesNotMatch(String(duplicated.error), /SQLITE_CANTOPEN|CREATE TABLE|C:\\Users/i,
    'modes:duplicate must not echo raw sqlite error text to the renderer');
  assert.equal(duplicated.error, 'mode_duplicate_failed');

  // Whitelisted structured pin-budget codes still pass through, so the
  // renderer can place the error next to the document row.
  const coded = new Error('pinned set totals 48200 chars');
  coded.code = 'pinned_document_total_too_large';
  failure = coded;
  assert.deepEqual(
    await ipc.handlers.get('modes:add-text-document')({}, { modeId: 'mode_dnd', displayName: 'typed.md', content: 'typed body' }),
    { success: false, error: 'pinned_document_total_too_large' },
  );
  assert.deepEqual(
    await ipc.handlers.get('modes:duplicate')({}, 'mode_dnd', 'Campaign Copy'),
    { success: false, error: 'pinned_document_total_too_large' },
  );
});

test('modes:create-from-preset surfaces a manager-level creation failure as {success:false} with no announcement', async () => {
  const ipc = fakeIpc();
  const events = [];
  const refreshCalls = [];
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        // A failed persistence (database_unavailable / SQL error) reaches the
        // seam as a visible failure from the manager facade — the handler must
        // resolve {success:false} and never broadcast mode-settings-changed
        // for a mode row that never landed.
        createModeFromPreset: () => { throw new Error('database_unavailable'); },
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: (reason, modeId) => refreshCalls.push(`${reason}:${modeId}`),
      sendToWindows: (channel, payload) => events.push([channel, payload]),
    },
  });

  const result = await ipc.handlers.get('modes:create-from-preset')({}, { presetId: 'dnd-dm-helper', name: 'Ghost' });
  assert.deepEqual(result, { success: false, error: 'database_unavailable' },
    'a failed creation must resolve the real failure, never {success:true} on a nonexistent mode');
  assert.deepEqual(events, [], 'no mode-settings-changed broadcast may announce a mode that never landed');
  assert.deepEqual(refreshCalls, [], 'no active-mode refresh may reference a mode that never landed');

  // The happy path keeps the established {success:true, mode} wire shape and
  // announces exactly the landed mode id.
  const ipc2 = fakeIpc();
  const events2 = [];
  registerModePresetIpcHandlers({
    ipc: ipc2,
    appState: {},
    deps: {
      getModesManager: () => ({
        createModeFromPreset: (payload) => ({ id: 'mode_landed', name: payload.name, templateType: 'dnd-dm-helper' }),
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: (channel, payload) => events2.push([channel, payload]),
    },
  });
  const created = await ipc2.handlers.get('modes:create-from-preset')({}, { presetId: 'dnd-dm-helper', name: 'Landed' });
  assert.equal(created.success, true, 'happy path wire shape is unchanged');
  assert.equal(created.mode.id, 'mode_landed');
  assert.ok(events2.some(([channel, payload]) => channel === 'mode-settings-changed' && payload.modeId === 'mode_landed'),
    'a landed creation still announces the new mode');
});

test('modes:delete-document propagates the manager result — structured failure, never unconditional success', async () => {
  const ipc = fakeIpc();
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        deleteDocument: (id) => ({ success: false, error: 'mode_document_error' }),
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
    },
  });

  const failure = await ipc.handlers.get('modes:delete-document')({}, 'mdoc_x');
  assert.deepEqual(failure, { success: false, error: 'mode_document_error' },
    'a store-level delete failure must reach the renderer as success:false');

  const ipc2 = fakeIpc();
  registerModePresetIpcHandlers({
    ipc: ipc2,
    appState: {},
    deps: {
      getModesManager: () => ({
        deleteDocument: () => ({ success: true }),
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
    },
  });
  const ok = await ipc2.handlers.get('modes:delete-document')({}, 'mdoc_y');
  assert.deepEqual(ok, { success: true });
});
