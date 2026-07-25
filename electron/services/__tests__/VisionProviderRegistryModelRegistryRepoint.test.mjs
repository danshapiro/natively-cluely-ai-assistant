// electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs
//
// C4: VisionProviderRegistry.ts's five hardcoded vision-provider modelId
// literals (geminiFlashLite :82, geminiFlash :97, claude :112, geminiPro :127,
// groqScout :142) must be sourced from electron/llm/modelRegistry.ts's
// GEMINI_ROLES / GROQ_VISION_MODEL / MODELS exports (the single source of
// truth) instead of duplicating literal model-ID strings. This is a
// structural/source-text test (mirrors the pattern in
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ GEMINI_ROLES, GROQ_VISION_MODEL, MODELS }) from
//      '../../llm/modelRegistry' is present.
//   2. Each of the five modelId fields is assigned from the registry export,
//      not a literal string.
//   3. displayName strings (e.g. 'Groq Llama-4 Scout') are left untouched --
//      they are UI labels, not model IDs, and are not part of this repoint.
//   4. No live literal gemini-3.*, claude-sonnet-4-6, or llama-4-scout
//      model-ID strings remain outside of comments/displayNames.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../screen/VisionProviderRegistry.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

// Strip displayName lines too, since 'Groq Llama-4 Scout' is a UI label the
// spec explicitly says to leave as-is, not a modelId literal.
function stripDisplayNames(text) {
  return text.replace(/^[ \t]*displayName:.*$/gm, '');
}

describe('C4: VisionProviderRegistry.ts vision-provider modelIds repointed to modelRegistry', () => {
  test('imports GEMINI_ROLES, GROQ_VISION_MODEL, MODELS from ../../llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*GEMINI_ROLES,\s*GROQ_VISION_MODEL,\s*MODELS\s*\}\s*from\s*['"]\.\.\/\.\.\/llm\/modelRegistry['"]/,
      'expected an import of { GEMINI_ROLES, GROQ_VISION_MODEL, MODELS } from ../../llm/modelRegistry'
    );
  });

  test('geminiFlashLite modelId references GEMINI_ROLES.flashLite', () => {
    assert.match(src, /modelId:\s*GEMINI_ROLES\.flashLite\b/);
  });

  test('geminiFlash modelId references GEMINI_ROLES.flash', () => {
    assert.match(src, /modelId:\s*GEMINI_ROLES\.flash\b(?!Lite)/);
  });

  test('claude modelId references MODELS.claude.default', () => {
    assert.match(src, /modelId:\s*MODELS\.claude\.default\b/);
  });

  test('geminiPro modelId references GEMINI_ROLES.pro', () => {
    assert.match(src, /modelId:\s*GEMINI_ROLES\.pro\b/);
  });

  test('groqScout modelId references GROQ_VISION_MODEL', () => {
    assert.match(src, /modelId:\s*GROQ_VISION_MODEL\b/);
  });

  test('openai builder modelId references MODELS.openai.default, not a literal', () => {
    assert.match(src, /modelId:\s*MODELS\.openai\.default,/);
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /modelId:\s*['"`]gpt-4o['"`]/);
  });

  test('displayName UI labels are left untouched', () => {
    assert.match(src, /displayName:\s*'Gemini Flash-Lite'/);
    assert.match(src, /displayName:\s*'Gemini Flash'/);
    assert.match(src, /displayName:\s*'Claude'/);
    assert.match(src, /displayName:\s*'Gemini Pro'/);
    assert.match(src, /displayName:\s*'Groq Llama-4 Scout'/);
  });

  test('no live literal gemini-3.*, claude-sonnet-4-6, or llama-4-scout model IDs remain', () => {
    const stripped = stripDisplayNames(stripComments(src));
    assert.doesNotMatch(stripped, /gemini-3\./, 'no quoted gemini-3.* literal should remain');
    assert.doesNotMatch(stripped, /claude-sonnet-4-6/, 'no quoted claude-sonnet-4-6 literal should remain');
    assert.doesNotMatch(stripped, /llama-4-scout/, 'no quoted llama-4-scout literal should remain');
  });
});
