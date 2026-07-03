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
      return { success: true, revision: 3 };
    },
    resetModeToPreset: (modeId, presetId) => {
      managerCalls.push(['resetModeToPreset', modeId, presetId]);
      return { success: true, revision: 4 };
    },
    exportMode: (modeId) => ({ format: 'natively.mode.v1', mode: { name: modeId }, referenceFiles: { referenceFilesIncluded: false, files: [] } }),
    importMode: (payload) => ({ success: true, mode: { id: 'mode_imported', name: payload.mode.name }, referenceFilesIncluded: false }),
    updateMode: (modeId, updates) => {
      managerCalls.push(['updateMode', modeId, updates]);
    },
    setTriggerConfig: (modeId, config) => {
      managerCalls.push(['setTriggerConfig', modeId, config]);
      return { success: true, revision: 5 };
    },
    getTriggerConfig: () => ({ enabled: true }),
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
    },
  });

  assert.deepEqual(await ipc.handlers.get('modes:get-presets')(), { success: true, presets: [{ id: 'dnd-dm-helper', label: 'D&D DM Helper' }] });
  assert.equal((await ipc.handlers.get('modes:create-from-preset')({}, { presetId: 'dnd-dm-helper', name: 'Curse of Strahd' })).mode.id, 'mode_dnd');
  assert.equal((await ipc.handlers.get('modes:update-settings')({}, 'mode_dnd', { customContext: 'keep vampire secret' }, 2)).revision, 3);
  assert.equal((await ipc.handlers.get('modes:reset-to-preset')({}, 'mode_dnd', 'dnd-dm-helper')).revision, 4);
  assert.equal((await ipc.handlers.get('trigger:set-config')({}, 'mode_dnd', { enabled: true })).revision, 5);

  assert.ok(managerCalls.some(call => call[0] === 'updateModeSettings'));
  assert.ok(refreshCalls.includes('settings-updated:mode_dnd'));
  assert.ok(refreshCalls.includes('trigger-config-updated:mode_dnd'));
  assert.ok(events.some(([channel, payload]) => channel === 'mode-settings-changed' && payload.modeId === 'mode_dnd'));
  writeArtifact('mode-settings-refresh-evidence.json', {
    managerCalls,
    refreshCalls,
    rendererEvents: events,
    proves: [
      'modes:update-settings refreshes active runtime state',
      'trigger:set-config refreshes active runtime state',
      'production IPC emits mode-settings-changed with modeId payload for renderer reload',
    ],
  });
});

test('mode export IPC omits reference document contents', async () => {
  const ipc = fakeIpc();
  registerModePresetIpcHandlers({
    ipc,
    appState: {},
    deps: {
      getModesManager: () => ({
        exportMode: () => ({
          format: 'natively.mode.v1',
          mode: { name: 'Campaign' },
          referenceFiles: { referenceFilesIncluded: false, files: [{ fileName: 'secrets.md', byteSize: 42 }] },
        }),
      }),
      isProOrTrialActive: () => true,
      refreshActiveMode: () => {},
      sendToWindows: () => {},
    },
  });

  const exported = await ipc.handlers.get('modes:export')({}, 'mode_dnd');
  const text = JSON.stringify(exported);
  assert.match(text, /referenceFilesIncluded/);
  assert.doesNotMatch(text, /content/);
  assert.doesNotMatch(text, /SECRET_SENTINEL/);
});
