// src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs
//
// C7: AIProvidersSettings.tsx's codexCliConfig and defaultModel useState
// initializers (:178,183) must be sourced from electron/llm/modelRegistry.ts
// (the single source of truth) instead of duplicating literal model-ID
// strings. This is a structural/source-text test (mirrors
// modelUtilsModelRegistryRepoint.test.mjs) because we're verifying the exact
// source-level repoint, not just the resulting runtime values --
// AIProvidersSettings.tsx is a renderer (Vite/ESM) module and cannot be
// executed directly under plain node.
//
// Invariants:
//   1. modelRegistry import ({ CODEX, MODELS }) from
//      '../../../electron/llm/modelRegistry' is present.
//   2. codexCliConfig useState initializer's model/fastModel come from
//      CODEX.default / CODEX.fastSpark, not literal IDs.
//   3. defaultModel useState initializer comes from MODELS.openai.default
//      (the out-of-box default; Gemini is demoted but kept as fallback),
//      not a literal ID.
//   4. No inline literal "gpt-5.4" / "gpt-5.3-codex-spark" /
//      "gemini-3.5-flash" strings remain in the two useState declarations.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../AIProvidersSettings.tsx');
const src = readFileSync(srcPath, 'utf8');

describe('C7: AIProvidersSettings.tsx useState defaults repointed to modelRegistry', () => {
  test("imports CODEX, MODELS from '../../../electron/llm/modelRegistry'", () => {
    assert.match(
      src,
      /import\s*\{\s*CODEX\s*,\s*MODELS\s*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/electron\/llm\/modelRegistry['"]/,
      "expected an import of { CODEX, MODELS } from '../../../electron/llm/modelRegistry'"
    );
  });

  test('codexCliConfig useState initializer references CODEX.default / CODEX.fastSpark', () => {
    assert.match(src, /model:\s*CODEX\.default,\s*fastModel:\s*CODEX\.fastSpark,/);
  });

  test('defaultModel useState initializer references MODELS.openai.default', () => {
    assert.match(
      src,
      /const \[defaultModel, setDefaultModel\] = useState<string>\(MODELS\.openai\.default\);/
    );
  });

  test('no live literal model-ID strings remain in the repointed useState declarations', () => {
    assert.doesNotMatch(src, /model:\s*['"]gpt-5\.4['"]/);
    assert.doesNotMatch(src, /fastModel:\s*['"]gpt-5\.3-codex-spark['"]/);
    assert.doesNotMatch(src, /useState<string>\(['"]gemini-3\.5-flash['"]\)/);
  });
});
