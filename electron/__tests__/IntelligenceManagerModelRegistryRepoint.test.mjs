// electron/__tests__/IntelligenceManagerModelRegistryRepoint.test.mjs
//
// C7: IntelligenceManager.ts's GEMINI_FLASH_MODEL / GEMINI_FLASH_LITE_MODEL
// constants (:22-23) must be sourced from electron/llm/modelRegistry.ts's
// GEMINI_ROLES export (the single source of truth) instead of duplicating
// literal model-ID strings. LSP findReferences confirmed both constants are
// re-exported and consumed as model IDs throughout electron/LLMHelper.ts
// (assigned to geminiModel/currentModelId, passed as the `model` param to
// streamWithGeminiModel, compared by equality) -- not used as string keys.
// This is a structural/source-text test (mirrors
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ GEMINI_ROLES }) from './llm/modelRegistry' is
//      present.
//   2. GEMINI_FLASH_MODEL = GEMINI_ROLES.flash and GEMINI_FLASH_LITE_MODEL =
//      GEMINI_ROLES.flashLite, not literal strings.
//   3. Both constants remain exported (backward compatibility for
//      electron/LLMHelper.ts's re-export of these names).
//   4. No inline literal "gemini-3..." strings remain outside of comments.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../IntelligenceManager.ts');
const src = readFileSync(srcPath, 'utf8');

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C7: IntelligenceManager.ts GEMINI_FLASH_MODEL/GEMINI_FLASH_LITE_MODEL repointed to modelRegistry', () => {
  test('imports GEMINI_ROLES from ./llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*GEMINI_ROLES\s*\}\s*from\s*['"]\.\/llm\/modelRegistry['"]/,
      'expected an import of GEMINI_ROLES from ./llm/modelRegistry'
    );
  });

  test('GEMINI_FLASH_MODEL and GEMINI_FLASH_LITE_MODEL reference GEMINI_ROLES, not literal IDs', () => {
    assert.match(src, /export const GEMINI_FLASH_MODEL = GEMINI_ROLES\.flash;/);
    assert.match(src, /export const GEMINI_FLASH_LITE_MODEL = GEMINI_ROLES\.flashLite;/);
  });

  test('no live literal gemini-3 model-ID strings remain outside comments', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(
      noComments,
      /["'`]gemini-3/,
      'no quoted "gemini-3..." literal should remain in live code'
    );
  });
});
