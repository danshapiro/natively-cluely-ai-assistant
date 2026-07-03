import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');

const readSource = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('packaged app environment clamp', () => {
  it('forces packaged builds to production even when the machine exports NODE_ENV=development', () => {
    const appIdentity = readSource('electron/appIdentity.ts');

    assert.match(
      appIdentity,
      /if\s*\(\s*app\.isPackaged\s*\)\s*{\s*process\.env\.NODE_ENV\s*=\s*['"]production['"]\s*;?\s*}/,
      'Packaged Iago must force NODE_ENV=production before other startup modules read dev flags.',
    );
  });

  it('loads appIdentity before startup modules with development branches', () => {
    const main = readSource('electron/main.ts');
    const identityIndex = main.indexOf('import "./appIdentity"');

    assert.notEqual(identityIndex, -1, 'main.ts must import appIdentity during startup.');

    for (const moduleName of [
      './WindowHelper',
      './SettingsWindowHelper',
      './ModelSelectorWindowHelper',
      './CropperWindowHelper',
      './ProcessingHelper',
    ]) {
      const moduleIndex = main.indexOf(`from "${moduleName}"`);
      assert.ok(moduleIndex > identityIndex, `${moduleName} must load after appIdentity clamps packaged env.`);
    }
  });

  it('does not treat packaged ProcessingHelper as development-only', () => {
    const processingHelper = readSource('electron/ProcessingHelper.ts');

    assert.match(
      processingHelper,
      /const\s+isDev\s*=\s*process\.env\.NODE_ENV\s*===\s*["']development["']\s*&&\s*!\s*app\.isPackaged/,
      'ProcessingHelper dev-only behavior must also be gated by !app.isPackaged.',
    );
  });
});
