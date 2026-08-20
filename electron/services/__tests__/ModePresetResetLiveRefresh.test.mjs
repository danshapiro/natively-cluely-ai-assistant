// ModePresetResetLiveRefresh — IPC-layer regression: a preset reset or a
// template change rewrites the mode's WHOLE saved settings row (dynamicActions
// included). For the ACTIVE mode during a meeting, the running session's
// dynamic-action detector must reflect the new saved set IMMEDIATELY — without
// a mode switch or a new meeting.
//
// This drives the REAL monolithic `initializeIpcHandlers` (the production
// inline registrations — capture pattern precedent: ModesNoProfileSurface),
// not the modes/ipc seam; a real ModesManager on a temp userData dir
// (precedent: ModeSettingsRendererRefreshContract); and a real
// IntelligenceEngine bound to the active mode via setDynamicActionContext.
// The appState facade forwards the manager's refresh hooks to the live engine
// exactly like production (IntelligenceManager.refreshDynamicActionContextFor
// ActiveMode / reloadTriggerConfig) and records every call.
//
// Pre-fix behavior (red): after `modes:reset-to-preset` succeeds, the running
// detector still holds the pre-reset custom pack — the stale custom sentinel
// keeps firing and the factory patterns never come back until a mode switch.
// Same for `modes:update` template changes.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/services/__tests__/ModePresetResetLiveRefresh.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);

const COMPILED_IPC = path.resolve(repoRoot, 'dist-electron/electron/ipcHandlers.js');

function distUrl(rel) {
  return pathToFileURL(path.resolve(repoRoot, 'dist-electron', rel)).href;
}

// ── Electron stub (union of ModesNoProfileSurface + the refresh-contract stubs).
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-reset-live-refresh-'));
const capturedHandlers = new Map();
const capturedOns = new Map();
class FakeBrowserWindow {
  constructor() { this.webContents = { send: () => {}, isDestroyed: () => false }; }
  isDestroyed() { return false; }
  static getAllWindows() { return []; }
  static getFocusedWindow() { return null; }
}
const electronStub = {
  app: {
    getPath: () => userData,
    getAppPath: () => repoRoot,
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    on: () => {},
    once: () => {},
    setPath: () => {},
    quit: () => {},
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: () => {},
  },
  BrowserWindow: FakeBrowserWindow,
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  ipcMain: {
    handle: (channel, fn) => capturedHandlers.set(channel, fn),
    on: (channel, fn) => capturedOns.set(channel, fn),
    removeHandler: () => {},
    removeAllListeners: () => {},
  },
  shell: { openPath: async () => '', openExternal: async () => {} },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    askForMediaAccess: async () => true,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => Buffer.from(b).toString('utf8'),
    getSelectedStorageBackend: () => 'basic_text',
  },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  nativeTheme: { shouldUseDarkColors: false, on: () => {} },
  contextBridge: { exposeInMainWorld: () => {} },
  ipcRenderer: { invoke: () => Promise.resolve(null), on: () => {}, removeListener: () => {}, send: () => {} },
};

const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'electron') return electronStub;
  return originalLoad.call(this, request, parent, isMain);
};

// The IntelligenceManager stand-in: forwards to the live engine (wired in the
// test) and records every invocation of the two live-refresh hooks.
const refreshCalls = [];
let liveEngine = null;
const intelligenceFacade = {
  reloadTriggerConfig: () => { refreshCalls.push('reloadTriggerConfig'); /* trigger reload is asserted via the spy; the detector behavior below is the strict proof */ },
  refreshDynamicActionContextForActiveMode: () => {
    refreshCalls.push('refreshDynamicActionContextForActiveMode');
    liveEngine?.refreshDynamicActionContextForActiveMode();
  },
};

const appState = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'processingHelper') return { getLLMHelper: () => null };
    if (prop === 'getIntelligenceManager') return () => intelligenceFacade;
    return () => null;
  },
});

before(() => {
  assert.ok(fs.existsSync(COMPILED_IPC), 'dist-electron must be built first (npm run build:electron)');
  delete require.cache[COMPILED_IPC];
  const { initializeIpcHandlers } = require(COMPILED_IPC);
  initializeIpcHandlers(appState);
  // Non-degeneracy: the modes family must actually be registered.
  for (const channel of ['modes:update-settings', 'modes:reset-to-preset', 'modes:update']) {
    assert.ok(capturedHandlers.has(channel), `expected ${channel} to be registered`);
  }
});

after(() => {
  Module._load = originalLoad;
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
});

const sqliteAvailable = (() => {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch { return false; }
})();

class StubLLMHelper {
  getActiveModel() { return { provider: 'gemini', model: 'gemini-3-flash' }; }
  isStreamingSupported() { return true; }
  getGeminiClient() { return null; }
  getOpenAIClient() { return null; }
  getClaudeClient() { return null; }
  getGroqClient() { return null; }
  getOllamaClient() { return null; }
  getModesManager() { return { getActiveMode: () => null, getActiveModeSystemPromptSuffix: () => '' }; }
  getSettingsManager() { return { get: () => null, set: () => {} }; }
}

const CUSTOM_ACTION = {
  id: 'act_reset_probe',
  enabled: true,
  type: 'reset_probe_sentinel',
  label: 'Reset probe',
  priority: 0.7,
  promptInstruction: 'Answer the reset probe.',
  patterns: [{ id: 'pat_probe', kind: 'phrase', value: 'zephyr quorum' }],
};
const DND_FACTORY_PHRASE = 'can I do that with my reaction';
const DND_FACTORY_TYPE = 'dm_rules_question';
const SALES_FACTORY_PHRASE = 'honestly that price is too much for our budget this quarter';
const SALES_FACTORY_TYPE = 'pricing_objection';

test('preset reset for the ACTIVE mode refreshes the running detector immediately, without a mode switch or new meeting', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Reset Live Refresh Harness' });
  mgr.setActiveMode(mode.id);

  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  liveEngine = engine;
  const emitted = [];
  engine.on('dynamic_action_emitted', (action) => emitted.push(action));
  engine.setDynamicActionContext({ sessionId: 'sess-reset-live', modeId: mode.id, modeTemplateType: mode.templateType });
  const count = (type) => emitted.filter((a) => a.type === type).length;
  const feed = (text) => engine.handleTranscript(
    { speaker: 'user', text, timestamp: Date.now(), final: true },
    /* skipRefinementCheck */ true,
  );

  // Baseline: the factory pattern is live for the bound detector.
  feed(`the player asks: ${DND_FACTORY_PHRASE}`);
  assert.equal(count(DND_FACTORY_TYPE), 1, 'factory dm_rules_question fires on initial bind');

  // Customize the saved dynamicActions through the REAL revisioned settings
  // IPC (its live-detector refresh is the existing Task-6 wiring).
  const loaded = mgr.getModeSettings(mode.id);
  const saveResult = await capturedHandlers.get('modes:update-settings')({}, mode.id, { dynamicActions: [CUSTOM_ACTION] }, loaded.revision);
  assert.equal(saveResult.success, true, `settings save failed: ${saveResult.error}`);
  const baselineFactoryCount = count(DND_FACTORY_TYPE);
  feed('a hush falls over the table: zephyr quorum, then silence');
  assert.equal(count('reset_probe_sentinel'), 1, 'the custom pack is live after the settings save');
  feed(`the player asks again: ${DND_FACTORY_PHRASE}`);
  assert.equal(count(DND_FACTORY_TYPE), baselineFactoryCount,
    'a saved pack of one custom action is authoritative — the factory pattern is inert');

  // Reset the preset through the REAL production IPC handler.
  refreshCalls.length = 0;
  const resetResult = await capturedHandlers.get('modes:reset-to-preset')({}, mode.id, 'dnd-dm-helper');
  assert.equal(resetResult.success, true, `reset failed: ${resetResult.error}`);
  assert.ok(refreshCalls.includes('refreshDynamicActionContextForActiveMode'),
    'reset for the active mode must refresh the running session detector immediately');

  // The running session — SAME sessionId, no mode switch, no new meeting —
  // now reflects the factory pack: the stale custom sentinel is inert and the
  // factory pattern is back.
  const customBeforeRefire = count('reset_probe_sentinel');
  feed('once more into the hush: zephyr quorum, spoken softly');
  assert.equal(count('reset_probe_sentinel'), customBeforeRefire,
    'stale pre-reset custom trigger must not fire after the reset refresh');
  const factoryBeforeRefire = count(DND_FACTORY_TYPE);
  feed(`the player asks a third time: ${DND_FACTORY_PHRASE}`);
  assert.equal(count(DND_FACTORY_TYPE), factoryBeforeRefire + 1,
    'factory pattern fires immediately after reset — no mode switch, no new meeting');
});

test('a modes:update template change for the ACTIVE mode refreshes both live subsystems immediately', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Template Live Refresh Harness' });
  mgr.setActiveMode(mode.id);

  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  liveEngine = engine;
  const emitted = [];
  engine.on('dynamic_action_emitted', (action) => emitted.push(action));
  engine.setDynamicActionContext({ sessionId: 'sess-template-live', modeId: mode.id, modeTemplateType: mode.templateType });
  const count = (type) => emitted.filter((a) => a.type === type).length;
  const feed = (text) => engine.handleTranscript(
    { speaker: 'user', text, timestamp: Date.now(), final: true },
    /* skipRefinementCheck */ true,
  );

  // Bind a custom pack via the revisioned settings path so the swap is visible.
  const loaded = mgr.getModeSettings(mode.id);
  const saveResult = await capturedHandlers.get('modes:update-settings')({}, mode.id, { dynamicActions: [CUSTOM_ACTION] }, loaded.revision);
  assert.equal(saveResult.success, true, `settings save failed: ${saveResult.error}`);
  feed('the table pauses: zephyr quorum');
  assert.equal(count('reset_probe_sentinel'), 1, 'custom pack live after the settings save');

  // Change the template through the REAL production modes:update channel —
  // the change replaces the preset-derived settings wholesale (dynamicActions
  // included).
  refreshCalls.length = 0;
  const updateResult = await capturedHandlers.get('modes:update')({}, mode.id, { templateType: 'sales' });
  assert.equal(updateResult.success, true, `template update failed: ${updateResult.error}`);
  assert.ok(refreshCalls.includes('refreshDynamicActionContextForActiveMode'),
    'template change for the active mode must refresh the running session detector immediately');
  assert.ok(refreshCalls.includes('reloadTriggerConfig'),
    'template change for the active mode must reload the live trigger configuration immediately');

  // The running session now reflects the NEW preset's pack.
  const customBefore = count('reset_probe_sentinel');
  feed('softly again: zephyr quorum');
  assert.equal(count('reset_probe_sentinel'), customBefore, 'the replaced pack is inert after the template change');
  const dndBefore = count(DND_FACTORY_TYPE);
  feed(`the player asks: ${DND_FACTORY_PHRASE}`);
  assert.equal(count(DND_FACTORY_TYPE), dndBefore, 'the old preset pack no longer fires');
  feed(`the prospect says: ${SALES_FACTORY_PHRASE}`);
  assert.ok(count(SALES_FACTORY_TYPE) >= 1, 'the new preset pack fires immediately in the same session');
});
