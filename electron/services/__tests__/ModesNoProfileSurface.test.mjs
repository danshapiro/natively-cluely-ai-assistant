// electron/services/__tests__/ModesNoProfileSurface.test.mjs
//
// Task 7 (modes/profile unification): Profile Intelligence is gone as a
// product concept — no compatibility wrapper. This is the BEHAVIORAL surface
// test that proves it:
//
//   1. It drives the REAL monolithic IPC registration entrypoint
//      (initializeIpcHandlers in the compiled dist-electron bundle) with a
//      mocked `ipcMain`, capturing every `handle`/`on` channel name.
//   2. It drives the REAL compiled preload with a mocked `contextBridge`,
//      capturing every key exposed to the renderer via exposeInMainWorld.
//   3. It asserts NO registered channel and NO exposed bridge key matches a
//      profile/tavily/negotiation/JD/company-research pattern.
//   4. Non-degeneracy: the modes:* channels MUST be present (and the capture
//      must be substantial), so a broken harness that captures nothing fails
//      loudly instead of vacuously passing.
//
// A source scan is intentionally NOT the shipped test here — a string in
// ipcHandlers.ts that never registers is dead text, not product surface, and
// only the registration path proves what the app actually exposes.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron \
//   --test electron/services/__tests__/ModesNoProfileSurface.test.mjs

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);

const COMPILED_IPC = path.resolve(repoRoot, 'dist-electron/electron/ipcHandlers.js');
const COMPILED_PRELOAD = path.resolve(repoRoot, 'dist-electron/electron/preload.js');

// The patterns that must NOT appear in any registered channel or exposed
// bridge key. Kept aligned with the plan's review-time acceptance greps.
const REMOVED_SURFACE = /profile|tavily|negotiation|job.?description|company.?research/i;

const capturedChannels = { handle: [], on: [] };
let exposedBridge = null;

function makeFakeElectronHarness() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-noprofile-ipc-'));
  const fakeWebContents = () => ({ send: () => {}, isDestroyed: () => false });
  class FakeBrowserWindow {
    constructor() { this.webContents = fakeWebContents(); }
    isDestroyed() { return false; }
    static getAllWindows() { return []; }
    static getFocusedWindow() { return null; }
  }
  return {
    userData,
    electron: {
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
        handle: (channel) => capturedChannels.handle.push(channel),
        on: (channel) => capturedChannels.on.push(channel),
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
      contextBridge: {
        exposeInMainWorld: (key, api) => { exposedBridge = { key, api }; },
      },
      ipcRenderer: {
        invoke: () => Promise.resolve(null),
        on: () => {},
        removeListener: () => {},
        send: () => {},
      },
    },
  };
}

const harness = makeFakeElectronHarness();
const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'electron') return harness.electron;
  return originalLoad.call(this, request, parent, isMain);
};

before(() => {
  // 1. IPC registration: drive the real monolithic entrypoint. Every handler
  //    body stays a closure — registration only records channel names.
  assert.ok(fs.existsSync(COMPILED_IPC),
    'dist-electron must be built first (npm run build:electron)');
  delete require.cache[COMPILED_IPC];
  const { initializeIpcHandlers } = require(COMPILED_IPC);
  assert.equal(typeof initializeIpcHandlers, 'function',
    'compiled ipcHandlers must export initializeIpcHandlers');

  // Permissive appState: handler closures never run during registration, so a
  // proxy of null-returning getters suffices; processingHelper is unwrapped
  // once because registration-time code reads through it.
  const appState = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'processingHelper') return { getLLMHelper: () => null };
      return () => null;
    },
  });
  initializeIpcHandlers(appState);

  // 2. Preload: drive the compiled preload; it synchronously calls
  //    contextBridge.exposeInMainWorld('electronAPI', {...}) at module top.
  assert.ok(fs.existsSync(COMPILED_PRELOAD),
    'dist-electron must be built first (npm run build:electron)');
  delete require.cache[COMPILED_PRELOAD];
  require(COMPILED_PRELOAD);
});

after(() => {
  Module._load = originalLoad;
  try { fs.rmSync(harness.userData, { recursive: true, force: true }); } catch {}
});

describe('Modes-only surface: no profile/tavily/negotiation product surface remains', () => {
  test('no profile/tavily/negotiation IPC channels remain registered', () => {
    // Non-degeneracy FIRST: the capture must be substantial and must include
    // the modes:* family, otherwise this test could pass on a broken harness.
    const all = [...capturedChannels.handle, ...capturedChannels.on];
    assert.ok(all.length > 50,
      `expected a substantial registration capture, got ${all.length} channels — harness degenerate?`);
    assert.ok(all.some((c) => c.startsWith('modes:')),
      `modes IPC channels must be registered (captured: ${all.slice(0, 8).join(', ')}…)`);

    for (const name of all) {
      assert.doesNotMatch(name, REMOVED_SURFACE, `IPC surface still exposes channel "${name}"`);
    }
  });

  test('no profile/tavily/negotiation preload bridge keys remain exposed', () => {
    assert.ok(exposedBridge && exposedBridge.key === 'electronAPI',
      'compiled preload must expose electronAPI via contextBridge — harness degenerate?');
    const keys = Object.keys(exposedBridge.api);
    assert.ok(keys.length > 50,
      `expected a substantial bridge capture, got ${keys.length} keys — harness degenerate?`);
    // Non-degeneracy: the modes bridge must survive the cutover.
    for (const required of ['modesGetAll', 'modesGetSettings', 'modesUpdateSettings']) {
      assert.ok(keys.includes(required), `bridge must still expose ${required}`);
    }

    for (const name of keys) {
      assert.doesNotMatch(name, REMOVED_SURFACE, `preload bridge still exposes "${name}"`);
    }
  });
});
