import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');

const readSource = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('local Iago builds do not start boot-time network/update/analytics paths', () => {
  it('does not mount the update banner during renderer boot', () => {
    const app = readSource('src/App.tsx');

    assert.doesNotMatch(app, /import\s+UpdateBanner\s+from/);
    assert.doesNotMatch(app, /<UpdateBanner\s*\/>/);
  });

  it('keeps renderer analytics as a no-op service', () => {
    const analytics = readSource('src/lib/analytics/analytics.service.ts');

    assert.doesNotMatch(analytics, /googletagmanager|gtag\/js|GA4_MEASUREMENT_ID|window\.gtag/);
    assert.match(analytics, /public\s+initAnalytics\s*\(\s*\)\s*:\s*void\s*{\s*}/);
    assert.match(analytics, /public\s+trackAppOpen\s*\(\s*\)\s*:\s*void\s*{\s*}/);
  });

  it('disables automatic updater checks for the local installed build', () => {
    const main = readSource('electron/main.ts');

    assert.match(main, /const\s+AUTO_UPDATES_ENABLED\s*=\s*false/);
    assert.match(main, /Automatic update checks disabled for local Iago build/);
    assert.match(main, /AUTO_UPDATES_ENABLED\s*&&\s*canAutoInstall\(\)/);
  });
});
