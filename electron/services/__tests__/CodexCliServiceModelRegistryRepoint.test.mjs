// electron/services/__tests__/CodexCliServiceModelRegistryRepoint.test.mjs
//
// C2: CodexCliService.ts's DEFAULT_CODEX_CLI_CONFIG model/fastModel literals
// (:41-42) must be sourced from electron/llm/modelRegistry.ts's CODEX export
// (the single source of truth) instead of duplicating literal model-ID
// strings. This is a structural/source-text test (mirrors the pattern in
// LLMHelperModelRegistryRepoint.test.mjs) because we're verifying the exact
// source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ CODEX }) from '../llm/modelRegistry' is present.
//   2. model and fastModel are assigned from CODEX.default / CODEX.fast, not
//      literal strings.
//   3. The explanatory comment at :36-37 (fast model auth-compatibility note)
//      is preserved verbatim.
//   4. No inline literal "gpt-5..." strings remain outside of comments in the
//      DEFAULT_CODEX_CLI_CONFIG block.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../CodexCliService.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C2: CodexCliService.ts DEFAULT_CODEX_CLI_CONFIG repointed to modelRegistry', () => {
  test('imports CODEX from ../llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*CODEX\s*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/,
      'expected an import of CODEX from ../llm/modelRegistry'
    );
  });

  test('model and fastModel reference CODEX.default / CODEX.fast, not literal IDs', () => {
    assert.match(src, /model:\s*CODEX\.default\b/);
    assert.match(src, /fastModel:\s*CODEX\.fast\b/);
  });

  test('explanatory comment about fast model auth compatibility is preserved', () => {
    assert.match(
      src,
      /Default fast model: gpt-5\.3-codex works with both ChatGPT-account and API-key/
    );
    assert.match(
      src,
      /auth\. The faster gpt-5\.3-codex-spark is API-key-only and 400s on ChatGPT auth\./
    );
  });

  test('no live literal gpt-5 model-ID strings remain in DEFAULT_CODEX_CLI_CONFIG', () => {
    const noComments = stripComments(src);
    const configMatch = noComments.match(
      /export const DEFAULT_CODEX_CLI_CONFIG[\s\S]*?\n};/
    );
    assert.ok(configMatch, 'expected to find DEFAULT_CODEX_CLI_CONFIG block');
    assert.doesNotMatch(
      configMatch[0],
      /["'`]gpt-5/,
      'no quoted "gpt-5..." literal should remain in the live config block'
    );
  });
});
