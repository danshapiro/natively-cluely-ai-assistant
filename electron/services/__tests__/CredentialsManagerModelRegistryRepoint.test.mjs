// electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs
//
// C7: CredentialsManager.ts's getDefaultModel() fallback must be sourced from
// electron/llm/modelRegistry.ts's MODELS export (the single source of truth)
// instead of duplicating a literal model-ID string. OpenAI (gpt-5.6-sol#low)
// is the out-of-box default; Gemini is demoted from default but kept as the
// cross-provider fallback safety net. This is a structural/source-text test
// (mirrors CodexCliServiceModelRegistryRepoint.test.mjs) because we're
// verifying the exact source-level repoint, not just the resulting runtime
// values.
//
// Invariants:
//   1. A modelRegistry import including MODELS from '../llm/modelRegistry' is
//      present.
//   2. getDefaultModel() fallback reads
//      this.credentials.defaultModel || MODELS.openai.default.
//   3. The explanatory comment about preferring GPT 5.6 Sol (low) for low
//      latency is preserved.
//   4. No inline literal "gemini-3.1-flash-lite" string remains outside of
//      comments.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../CredentialsManager.ts');
const src = readFileSync(srcPath, 'utf8');

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C7: CredentialsManager.ts getDefaultModel() fallback repointed to modelRegistry', () => {
  test("imports MODELS from '../llm/modelRegistry'", () => {
    assert.match(
      src,
      /import\s*\{[^}]*\bMODELS\b[^}]*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/,
      "expected an import of MODELS from '../llm/modelRegistry'"
    );
  });

  test('getDefaultModel() fallback references MODELS.openai.default, not a literal ID', () => {
    assert.match(
      src,
      /return this\.credentials\.defaultModel \|\| MODELS\.openai\.default;/
    );
  });

  test('low-latency OpenAI-default rationale comment is preserved', () => {
    assert.match(src, /Default to GPT 5\.6 Sol \(low\): ~0\.9-1\.2s median first-token/);
  });

  test('no live literal gemini-3.1-flash-lite string remains outside comments', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(
      noComments,
      /["'`]gemini-3\.1-flash-lite/,
      'no quoted "gemini-3.1-flash-lite" literal should remain in live code'
    );
  });
});
