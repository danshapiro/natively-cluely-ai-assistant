// src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs
//
// C7: IagoInterface.tsx's inline model display-name chain (:6396-6408), which
// duplicated modelUtils's name table with hardcoded
// `if (m === 'gemini-3.5-flash') return 'Gemini 3.5 Flash'`-style checks,
// must be replaced with a lookup over modelUtils's getStandardCloudModelDisplayName
// (itself derived from STANDARD_CLOUD_MODELS / electron/llm/modelRegistry.ts).
// This is a structural/source-text test (mirrors
// modelUtilsModelRegistryRepoint.test.mjs) because we're verifying the exact
// source-level repoint, not just the resulting runtime values --
// IagoInterface.tsx is a renderer (Vite/ESM) module and cannot be executed
// directly under plain node.
//
// Invariants:
//   1. getStandardCloudModelDisplayName is imported from '../utils/modelUtils'
//      alongside the existing getCodexCliModelDisplayName import.
//   2. The display-name IIFE calls getStandardCloudModelDisplayName(m) and
//      returns its result when non-null, falling back to the raw model ID.
//   3. No inline literal per-model `if (m === '...') return '...'` checks
//      remain for the standard cloud IDs (gemini-3.5-flash, gemini-3.1-flash-lite,
//      gemini-3.1-pro-preview, llama-3.3-70b-versatile, gpt-5.4, claude-sonnet-4-6).
//   4. The codex CLI and ollama-prefix branches (unrelated to this repoint)
//      are preserved verbatim.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../IagoInterface.tsx');
const src = readFileSync(srcPath, 'utf8');

describe('C7: IagoInterface.tsx model display-name map repointed to modelUtils lookup', () => {
  test("imports getStandardCloudModelDisplayName alongside getCodexCliModelDisplayName from '../utils/modelUtils'", () => {
    assert.match(
      src,
      /import\s*\{\s*getCodexCliModelDisplayName\s*,\s*getStandardCloudModelDisplayName\s*\}\s*from\s*['"]\.\.\/utils\/modelUtils['"]/,
      "expected an import of { getCodexCliModelDisplayName, getStandardCloudModelDisplayName } from '../utils/modelUtils'"
    );
  });

  test('display-name IIFE calls getStandardCloudModelDisplayName(m) and falls back to the raw ID', () => {
    assert.match(src, /const standardName = getStandardCloudModelDisplayName\(m\);/);
    assert.match(src, /if \(standardName\) return standardName;/);
  });

  test('the codex CLI and ollama-prefix branches are preserved verbatim', () => {
    assert.match(src, /const codexCliName = getCodexCliModelDisplayName\(m\);/);
    assert.match(src, /if \(codexCliName\) return codexCliName;/);
    assert.match(src, /if \(m\.startsWith\('ollama-'\)\) return m\.replace\('ollama-', ''\);/);
  });

  test('no inline per-model literal display-name checks remain for standard cloud IDs', () => {
    for (const literal of [
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite',
      'gemini-3.1-pro-preview',
      'llama-3.3-70b-versatile',
      'claude-sonnet-4-6',
    ]) {
      const re = new RegExp(`if \\(m === ['"\`]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
      assert.doesNotMatch(src, re, `no "if (m === '${literal}')" branch should remain`);
    }
    assert.doesNotMatch(src, /if \(m === ['"`]gpt-5\.4['"`]\) return ['"`]GPT 5\.4['"`];/);
  });

  test('pre-hydration currentModel state is registry-derived, not a literal', () => {
    assert.match(
      src,
      /const \[currentModel, setCurrentModel\] = useState<string>\(MODELS\.openai\.default\);/
    );
  });

  test('the stale gemini-3-flash-preview literal is gone', () => {
    assert.doesNotMatch(src, /gemini-3-flash-preview/);
  });
});
