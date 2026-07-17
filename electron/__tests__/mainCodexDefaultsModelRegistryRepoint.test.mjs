// electron/__tests__/mainCodexDefaultsModelRegistryRepoint.test.mjs
//
// C7: electron/main.ts's setCodexCliConfig() call (:867-876) must source its
// model/fastModel settings fallbacks from electron/llm/modelRegistry.ts's
// CODEX export (the single source of truth) instead of duplicating literal
// model-ID strings. This is a structural/source-text test (mirrors
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ CODEX }) from './llm/modelRegistry' is present.
//   2. model fallback reads settingsManager.get('codexCliModel') || CODEX.default.
//   3. fastModel fallback reads settingsManager.get('codexCliFastModel') ||
//      CODEX.fastSpark -- a named field, NOT CODEX.presets[2].id (index-fragile).
//   4. No inline literal "gpt-5..." strings remain in the setCodexCliConfig
//      call block outside of comments.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../main.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C7: main.ts setCodexCliConfig() defaults repointed to modelRegistry', () => {
  test('imports CODEX from ./llm/modelRegistry', () => {
    // Allow CODEX to be imported alongside other named exports (e.g. EMBEDDINGS)
    // from the same module -- the invariant is that CODEX is present in the
    // named-import list, not that it's the sole import.
    assert.match(
      src,
      /import\s*\{[^}]*\bCODEX\b[^}]*\}\s*from\s*['"]\.\/llm\/modelRegistry['"]/,
      'expected an import of CODEX from ./llm/modelRegistry'
    );
  });

  test('model fallback references CODEX.default, not a literal ID', () => {
    assert.match(
      src,
      /model:\s*settingsManager\.get\('codexCliModel'\)\s*\|\|\s*CODEX\.default,/
    );
  });

  test('fastModel fallback references the named CODEX.fastSpark field, not presets[2].id', () => {
    assert.match(
      src,
      /fastModel:\s*settingsManager\.get\('codexCliFastModel'\)\s*\|\|\s*CODEX\.fastSpark,/
    );
    assert.doesNotMatch(src, /CODEX\.presets\[2\]/, 'expected named field, not index access');
  });

  test('no live literal gpt-5 model-ID strings remain in setCodexCliConfig block', () => {
    const noComments = stripComments(src);
    const startIdx = noComments.indexOf('llmHelper.setCodexCliConfig({');
    assert.ok(startIdx !== -1, 'expected to find the setCodexCliConfig call');
    const endIdx = noComments.indexOf('});', startIdx);
    const block = noComments.slice(startIdx, endIdx === -1 ? undefined : endIdx);
    assert.doesNotMatch(
      block,
      /["'`]gpt-5/,
      'no quoted "gpt-5..." literal should remain in the live setCodexCliConfig block'
    );
  });
});
