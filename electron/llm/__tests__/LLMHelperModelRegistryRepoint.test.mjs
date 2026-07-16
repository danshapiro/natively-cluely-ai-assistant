// electron/llm/__tests__/LLMHelperModelRegistryRepoint.test.mjs
//
// C1: LLMHelper.ts's Gemini/Groq/OpenAI/Claude/DeepSeek model constants must be
// sourced from electron/llm/modelRegistry.ts (the single source of truth) instead
// of duplicating literal model-ID strings. This is a structural/source-text test
// (mirrors the pattern in GracefulRetry.test.mjs) because the constants under
// test are module-private `const`s in LLMHelper.ts, not exported values — the
// only way to verify the repoint is to inspect the source text itself.
//
// Invariants:
//   1. modelRegistry import (MODELS, GEMINI_ROLES, GROQ_VISION_MODEL) is present.
//   2. Each of the 7 model constants is assigned from a registry reference, not
//      a literal string.
//   3. The hedging comment block (documenting the flash-lite -> flash -> pro
//      cascade) is preserved verbatim.
//   4. No inline literal "meta-llama/llama-4-scout..." vision-model string
//      remains outside of comments -- all live usages must reference the
//      imported GROQ_VISION_MODEL constant.
//   5. Out-of-scope literals (token-ceiling / cache-min logic such as
//      getClaudeCacheMinChars's `startsWith("claude-sonnet-4-6")`) are
//      untouched -- they are not model-ID constants and this task does not
//      touch them.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../../LLMHelper.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C1: LLMHelper.ts model constants repointed to modelRegistry', () => {
  test('imports MODELS, GEMINI_ROLES, GROQ_VISION_MODEL from ./llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*MODELS,\s*GEMINI_ROLES,\s*GROQ_VISION_MODEL\s*\}\s*from\s*['"]\.\/llm\/modelRegistry['"]/,
      'expected an import of MODELS, GEMINI_ROLES, GROQ_VISION_MODEL from ./llm/modelRegistry'
    );
  });

  test('Gemini constants reference GEMINI_ROLES, not literal IDs', () => {
    assert.match(src, /const\s+GEMINI_FLASH_MODEL\s*=\s*GEMINI_ROLES\.flash\b/);
    assert.match(src, /const\s+GEMINI_FLASH_LITE_MODEL\s*=\s*GEMINI_ROLES\.flashLite\b/);
    assert.match(src, /const\s+GEMINI_PRO_MODEL\s*=\s*GEMINI_ROLES\.pro\b/);
  });

  test('provider default constants reference MODELS.<provider>.default, not literal IDs', () => {
    assert.match(src, /const\s+GROQ_MODEL\s*=\s*MODELS\.groq\.default\b/);
    assert.match(src, /const\s+OPENAI_MODEL\s*=\s*MODELS\.openai\.default\b/);
    assert.match(src, /const\s+CLAUDE_MODEL\s*=\s*MODELS\.claude\.default\b/);
    assert.match(src, /const\s+DEEPSEEK_MODEL\s*=\s*MODELS\.deepseek\.default\b/);
  });

  test('hedging comment block between the two constant groups is preserved', () => {
    assert.match(
      src,
      /NOTE: tail-latency hedging \(racing flash against flash-lite\) has been removed/
    );
    assert.match(src, /flash-lite leads, flash and\s*\/\/ pro are pure pre-first-token fallbacks/);
  });

  test('no live literal model-ID strings remain for the repointed constants', () => {
    const noComments = stripComments(src);
    for (const literal of [
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite',
      'gemini-3.1-pro-preview',
      'llama-3.3-70b-versatile',
      'gpt-5.4',
      'deepseek-v4-flash',
    ]) {
      const quoted = new RegExp(`["'\`]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
      assert.doesNotMatch(
        noComments,
        quoted,
        `literal "${literal}" must not remain as a quoted string in live code`
      );
    }
  });

  test('claude-sonnet-4-6 out-of-scope token-ceiling literal is left untouched', () => {
    // getClaudeCacheMinChars uses a startsWith prefix check on the raw model ID
    // for cache-min token budgeting -- explicitly out of scope for this task.
    assert.match(src, /startsWith\("claude-sonnet-4-6"\)/);
  });

  test('meta-llama/llama-4-scout inline literals are replaced with GROQ_VISION_MODEL', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(
      noComments,
      /["'`]meta-llama\/llama-4-scout/,
      'no live quoted literal of the Groq vision model ID should remain'
    );
    // The imported constant must actually be used at the (formerly literal) call sites.
    const usages = noComments.match(/GROQ_VISION_MODEL/g) || [];
    assert.ok(
      usages.length >= 4,
      `expected at least 4 live usages of GROQ_VISION_MODEL, found ${usages.length}`
    );
  });
});
