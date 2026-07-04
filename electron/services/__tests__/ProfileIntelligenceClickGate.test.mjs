// electron/services/__tests__/ProfileIntelligenceClickGate.test.mjs
//
// Profile Intelligence is unlocked in this fork. The renderer must not re-grow
// modal gates, Pro badges, or license-copy around resume / JD upload controls.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.resolve(__dirname, '../../../src/components/ProfileIntelligenceSettings.tsx');

describe('Profile Intelligence renderer: unlocked upload controls', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');

  test('resume and job-description upload call sites remain present', () => {
    assert.ok(source.includes('profileUploadResume'), 'resume upload call site missing');
    assert.ok(source.includes('profileUploadJD'), 'job-description upload call site missing');
    assert.ok(source.includes('profileSelectFile'), 'file picker helper missing');
  });

  test('profile upload UI contains no sales gates or Pro badges', () => {
    assert.doesNotMatch(source, /PremiumUpgradeModal|setIsPremiumModalOpen/);
    assert.doesNotMatch(source, /pi-upload-pill__pro-badge/);
    assert.doesNotMatch(source, /Requires[^\n]{0,24}Pro|Free[ -]Tier|non-Pro|\bnot\s+Pro\b/i);
  });
});
