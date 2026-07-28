// Source-text wiring proof for the debug-recording IPC surface: the
// renderer-facing bridge (preload + d.ts) and the main-side open-folder
// handler. Three type sites must stay in sync (preload interface, preload
// impl, src/types/electron.d.ts) -- an existing repo drift between the
// stt-status decl and impl shows how easily they diverge.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const preloadSource = readFileSync(path.join(root, 'electron/preload.ts'), 'utf8');
const handlersSource = readFileSync(path.join(root, 'electron/ipcHandlers.ts'), 'utf8');
const dtsSource = readFileSync(path.join(root, 'src/types/electron.d.ts'), 'utf8');

describe('recording IPC wiring', () => {
  test('preload subscribes to recording-status and returns an unsubscribe closure', () => {
    assert.ok(
      preloadSource.includes("ipcRenderer.on('recording-status', subscription)"),
      'the indicator listens on the recording-status broadcast channel',
    );
    const implAt = preloadSource.indexOf("ipcRenderer.on('recording-status', subscription)");
    const removeAt = preloadSource.indexOf(
      "ipcRenderer.removeListener('recording-status', subscription)",
      implAt,
    );
    assert.ok(
      removeAt !== -1 && removeAt - implAt < 300,
      'every on* bridge in preload.ts returns an unsubscribe closure -- React effects return it as cleanup',
    );
  });

  test('preload exposes recordingOpenFolder as an invoke', () => {
    assert.ok(
      preloadSource.includes("recordingOpenFolder: () => ipcRenderer.invoke('recording-open-folder')"),
      'invoke (not send) so the renderer could surface failure; matches the dominant preload convention',
    );
  });

  test('preload declares both members in its local ElectronAPI interface', () => {
    // The interface (before exposeInMainWorld) AND the impl must both carry
    // the members: count occurrences.
    const subs = preloadSource.split('onRecordingStatusChanged').length - 1;
    const opens = preloadSource.split('recordingOpenFolder').length - 1;
    assert.ok(subs >= 2, `onRecordingStatusChanged must appear in interface + impl (found ${subs})`);
    assert.ok(opens >= 2, `recordingOpenFolder must appear in interface + impl (found ${opens})`);
  });

  test('main-side handler opens the recording directory via shell.openPath', () => {
    assert.ok(
      handlersSource.includes("safeHandle('recording-open-folder'"),
      'handler must use safeHandle (idempotent registration), the house convention',
    );
    assert.ok(
      handlersSource.includes('appState.getMeetingRecordingDirectory()'),
      'the directory is resolved through AppState -- the recorder owns the path',
    );
    const handlerAt = handlersSource.indexOf("safeHandle('recording-open-folder'");
    const openPathAt = handlersSource.indexOf('await shell.openPath(', handlerAt);
    assert.ok(
      openPathAt !== -1 && openPathAt - handlerAt < 700,
      'the [open] link is spec-mandated to call shell.openPath on the recording directory',
    );
  });

  test('renderer-facing d.ts declares both members', () => {
    assert.ok(
      dtsSource.includes('onRecordingStatusChanged: (callback: (data: { recording: boolean; directory?: string }) => void) => () => void'),
      'src/types/electron.d.ts is what makes window.electronAPI.* compile in src/ -- payload duplicated structurally (renderer never imports from electron/*)',
    );
    assert.ok(
      dtsSource.includes('recordingOpenFolder: () => Promise<{ success: boolean; error?: string }>'),
      'the invoke result shape must be declared for the renderer',
    );
  });

  test('all three sites expose the initial-state pull (recording-get-status)', () => {
    assert.ok(
      preloadSource.includes("recordingGetStatus: () => ipcRenderer.invoke('recording-get-status')"),
      'the overlay pulls initial state on mount -- a one-shot push can fire before its listener exists (same race the Launcher solves with getMeetingActive)',
    );
    const pulls = preloadSource.split('recordingGetStatus').length - 1;
    assert.ok(pulls >= 2, `recordingGetStatus must appear in preload interface + impl (found ${pulls})`);
    assert.ok(
      handlersSource.includes("safeHandle('recording-get-status'"),
      "main-side pull handler must exist, mirroring the safeHandle('get-meeting-active') precedent",
    );
    assert.ok(
      handlersSource.includes('appState.getMeetingRecordingStatus()'),
      'the pulled status must come from AppState -- the authoritative owner of the recording flag + directory',
    );
    assert.ok(
      dtsSource.includes('recordingGetStatus: () => Promise<{ recording: boolean; directory?: string }>'),
      'renderer-facing d.ts must declare the pull with the exact status-object shape main.ts and preload use',
    );
  });
});
