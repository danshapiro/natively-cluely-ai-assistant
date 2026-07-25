// electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs
//
// C3: modelFetcher.ts's DEEPSEEK_DEFAULT_MODELS static fallback list (:133-136)
// must be sourced from electron/llm/modelRegistry.ts's MODELS export (the
// single source of truth) instead of duplicating literal model-ID strings.
// Only DeepSeek has a hardcoded static fallback list -- OpenAI/Groq/Anthropic/
// Gemini fetchers build lists dynamically from API responses and have no
// static literals to centralize, so this repoint is DeepSeek-only. This is a
// structural/source-text test (mirrors LLMHelperModelRegistryRepoint.test.mjs
// and CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying
// the exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ MODELS }) from '../llm/modelRegistry' is present.
//   2. DEEPSEEK_DEFAULT_MODELS is derived from MODELS.deepseek.dropdown.map(...),
//      preserving the ProviderModel { id, label } shape.
//   3. The deprecation comment at :130-132 (deepseek-chat / deepseek-reasoner
//      deprecation note) is preserved verbatim.
//   4. No inline literal "deepseek-v4-flash" / "deepseek-v4-pro" strings remain
//      outside of comments.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../modelFetcher.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C3: modelFetcher.ts DEEPSEEK_DEFAULT_MODELS repointed to modelRegistry', () => {
  test('imports MODELS from ../llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*MODELS\s*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/,
      'expected an import of MODELS from ../llm/modelRegistry'
    );
  });

  test('DEEPSEEK_DEFAULT_MODELS is derived from MODELS.deepseek.dropdown, not literal IDs', () => {
    assert.match(
      src,
      /const\s+DEEPSEEK_DEFAULT_MODELS:\s*ProviderModel\[\]\s*=\s*MODELS\.deepseek\.dropdown\.map\(/,
      'expected DEEPSEEK_DEFAULT_MODELS to be built from MODELS.deepseek.dropdown.map(...)'
    );
    assert.match(
      src,
      /MODELS\.deepseek\.dropdown\.map\(\s*\(m\)\s*=>\s*\(\{\s*id:\s*m\.id,\s*label:\s*m\.id\s*\}\)\)/,
      'expected the map callback to preserve the ProviderModel { id, label } shape'
    );
  });

  test('deprecation comment about deepseek-chat / deepseek-reasoner is preserved', () => {
    assert.match(
      src,
      /Documented current DeepSeek text models; used as fallback if \/models call fails/
    );
    assert.match(
      src,
      /or returns an unexpected shape\. deepseek-chat \/ deepseek-reasoner are deprecated/
    );
    assert.match(src, /\(2026-07-24\) and intentionally excluded\./);
  });

  test('OpenAI discovery filter allows only gpt-5.x+ (gpt-4o and o1/o3/o4 allowances removed)', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /includes\(\s*['"`]gpt-4o['"`]\s*\)/, 'gpt-4o allowance must be gone');
    assert.doesNotMatch(noComments, /\^o\[134\]/, 'o1/o3/o4 allowance must be gone');
    assert.match(src, /\/gpt-\[5-9\]\/\.test\(id\)/, 'gpt-5..9 allowance must remain');
  });

  test('no live literal deepseek-v4-flash / deepseek-v4-pro strings remain outside comments', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(
      noComments,
      /["'`]deepseek-v4-flash/,
      'no quoted "deepseek-v4-flash" literal should remain in live code'
    );
    assert.doesNotMatch(
      noComments,
      /["'`]deepseek-v4-pro/,
      'no quoted "deepseek-v4-pro" literal should remain in live code'
    );
  });
});
