// electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs
//
// C7: CredentialsManager.ts's getDefaultModel() fallback literal (:314) must
// be sourced from electron/llm/modelRegistry.ts's GEMINI_ROLES export (the
// single source of truth) instead of duplicating a literal model-ID string.
// This is a structural/source-text test (mirrors
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ GEMINI_ROLES }) from '../llm/modelRegistry' is
//      present.
//   2. getDefaultModel() fallback reads
//      this.credentials.defaultModel || GEMINI_ROLES.flashLite.
//   3. The explanatory comment about preferring Flash-Lite for low latency
//      (:309-313) is preserved verbatim.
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
  test("imports GEMINI_ROLES from '../llm/modelRegistry'", () => {
    assert.match(
      src,
      /import\s*\{\s*GEMINI_ROLES\s*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/,
      "expected an import of GEMINI_ROLES from '../llm/modelRegistry'"
    );
  });

  test('getDefaultModel() fallback references GEMINI_ROLES.flashLite, not a literal ID', () => {
    assert.match(
      src,
      /return this\.credentials\.defaultModel \|\| GEMINI_ROLES\.flashLite;/
    );
  });

  test('low-latency Flash-Lite rationale comment is preserved', () => {
    assert.match(src, /Default to Flash-Lite: ~0\.65s first-token vs ~2\.3s for full Flash/);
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
