import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const artifactDir = process.env.TRY_ARTIFACT_DIR ? path.resolve(repoRoot, process.env.TRY_ARTIFACT_DIR, 'ui') : null;

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function writeArtifact(name, value) {
  if (!artifactDir) return;
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, name), JSON.stringify(value, null, 2));
}

test('Modes settings renderer subscribes to mode-settings-changed and reloads selected settings', () => {
  const preload = read('electron/preload.ts');
  const types = read('src/types/electron.d.ts');
  const modesSettings = read('src/components/settings/ModesSettings.tsx');

  assert.match(preload, /onModeSettingsChanged/);
  assert.match(preload, /ipcRenderer\.on\('mode-settings-changed'/);
  assert.match(types, /onModeSettingsChanged: \(callback: \(data: \{ modeId: string; reason\?: string \}\) => void\) => \(\) => void/);
  assert.match(modesSettings, /onModeSettingsChanged\?\.\(\(event\) =>/);
  assert.match(modesSettings, /event\.modeId === selectedModeId/);
  assert.match(modesSettings, /fetchModes\(\)/);

  writeArtifact('mode-settings-renderer-refresh-contract.json', {
    preloadSubscription: 'electron/preload.ts exposes onModeSettingsChanged and listens for mode-settings-changed',
    rendererSubscription: 'src/components/settings/ModesSettings.tsx reloads when the changed mode is the selected mode',
    typedContract: 'src/types/electron.d.ts exposes the renderer callback signature',
  });
});
