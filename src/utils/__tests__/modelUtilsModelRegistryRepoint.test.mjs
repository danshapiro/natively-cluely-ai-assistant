// src/utils/__tests__/modelUtilsModelRegistryRepoint.test.mjs
//
// C6: src/utils/modelUtils.ts's STANDARD_CLOUD_MODELS ids/names/descs and
// CODEX_CLI_MODEL_PRESETS must be sourced from electron/llm/modelRegistry.ts
// (the single source of truth) instead of duplicating literal model-ID
// strings, while keeping renderer-only concerns (hasKeyCheck, pmKey,
// prettifyModelId, codexCliSelectorId, getCodexCliModelDisplayName,
// CODEX_CLI_MODEL) local to this module. This is a structural/source-text
// test (mirrors CodexCliServiceModelRegistryRepoint.test.mjs and
// modelFetcherModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values --
// src/utils/modelUtils.ts is a renderer (Vite/ESM extensionless-import)
// module and cannot be executed directly under plain node.
//
// Invariants:
//   1. modelRegistry import ({ MODELS, CODEX, type ProviderId }) from
//      '../../electron/llm/modelRegistry' is present.
//   2. STANDARD_CLOUD_MODELS is built via Object.fromEntries(...) deriving
//      ids/names/descs from MODELS[provider].dropdown, while hasKeyCheck and
//      pmKey come from local KEY_CHECK / PM_KEY maps.
//   3. CODEX_CLI_MODEL_PRESETS is derived from CODEX.presets.map(...),
//      keeping the exported { id, name } shape identical.
//   4. CODEX_CLI_MODEL, codexCliSelectorId, getCodexCliModelDisplayName, and
//      prettifyModelId are preserved verbatim (unchanged renderer-only
//      concerns).
//   5. No inline literal cloud model-ID strings (gemini-3.5-flash, gpt-5.4,
//      claude-sonnet-4-6, llama-3.3-70b-versatile, deepseek-v4-flash/pro)
//      remain outside of comments.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../modelUtils.ts');
const src = readFileSync(srcPath, 'utf8');

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C6: modelUtils.ts STANDARD_CLOUD_MODELS/CODEX_CLI_MODEL_PRESETS repointed to modelRegistry', () => {
  test('imports MODELS, CODEX, type ProviderId from ../../electron/llm/modelRegistry', () => {
    assert.match(
      src,
      /import\s*\{\s*MODELS\s*,\s*CODEX\s*,\s*type\s+ProviderId\s*\}\s*from\s*['"]\.\.\/\.\.\/electron\/llm\/modelRegistry['"]/,
      'expected an import of { MODELS, CODEX, type ProviderId } from ../../electron/llm/modelRegistry'
    );
  });

  test('local KEY_CHECK map covers all five providers', () => {
    assert.match(src, /gemini:\s*\(creds[^)]*\)\s*=>\s*!!creds\?\.hasGeminiKey/);
    assert.match(src, /openai:\s*\(creds[^)]*\)\s*=>\s*!!creds\?\.hasOpenaiKey/);
    assert.match(src, /claude:\s*\(creds[^)]*\)\s*=>\s*!!creds\?\.hasClaudeKey/);
    assert.match(src, /groq:\s*\(creds[^)]*\)\s*=>\s*!!creds\?\.hasGroqKey/);
    assert.match(src, /deepseek:\s*\(creds[^)]*\)\s*=>\s*!!creds\?\.hasDeepseekKey/);
  });

  test('local PM_KEY map covers all five providers', () => {
    assert.match(src, /gemini:\s*['"]geminiPreferredModel['"]/);
    assert.match(src, /openai:\s*['"]openaiPreferredModel['"]/);
    assert.match(src, /claude:\s*['"]claudePreferredModel['"]/);
    assert.match(src, /groq:\s*['"]groqPreferredModel['"]/);
    assert.match(src, /deepseek:\s*['"]deepseekPreferredModel['"]/);
  });

  test('STANDARD_CLOUD_MODELS is built via Object.fromEntries over Object.keys(MODELS)', () => {
    assert.match(
      src,
      /export const STANDARD_CLOUD_MODELS[\s\S]*?=\s*Object\.fromEntries\(\s*Object\.keys\(MODELS\)/,
      'expected STANDARD_CLOUD_MODELS to be derived via Object.fromEntries(Object.keys(MODELS)...)'
    );
  });

  test('STANDARD_CLOUD_MODELS entries derive ids/names/descs from MODELS[provider].dropdown', () => {
    const startIdx = src.indexOf('export const STANDARD_CLOUD_MODELS');
    assert.ok(startIdx !== -1, 'expected to find the STANDARD_CLOUD_MODELS declaration');
    const nextExportIdx = src.indexOf('\nexport const', startIdx + 1);
    const block = src.slice(startIdx, nextExportIdx === -1 ? undefined : nextExportIdx);
    assert.match(block, /dd\.map\(\s*\(?m\)?\s*=>\s*m\.id\)/, 'expected ids: dd.map(m => m.id)');
    assert.match(block, /dd\.map\(\s*\(?m\)?\s*=>\s*m\.name\)/, 'expected names: dd.map(m => m.name)');
    assert.match(block, /dd\.map\(\s*\(?m\)?\s*=>\s*m\.desc\s*\?\?\s*['"]{2}\)/, "expected descs: dd.map(m => m.desc ?? '')");
  });

  test('CODEX_CLI_MODEL_PRESETS is derived from CODEX.presets.map, keeping { id, name } shape', () => {
    assert.match(
      src,
      /export const CODEX_CLI_MODEL_PRESETS\s*=\s*CODEX\.presets\.map\(\s*\(?m\)?\s*=>\s*\(\{\s*id:\s*m\.id\s*,\s*name:\s*m\.name\s*\}\)\)/,
      'expected CODEX_CLI_MODEL_PRESETS = CODEX.presets.map((m) => ({ id: m.id, name: m.name }))'
    );
  });

  test('CODEX_CLI_MODEL is preserved verbatim', () => {
    assert.match(
      src,
      /export const CODEX_CLI_MODEL = \{\s*\n\s*id: 'codex-cli',\s*\n\s*name: 'Codex CLI',\s*\n\s*desc: 'Local CLI transport',\s*\n\s*\};/
    );
  });

  test('codexCliSelectorId is preserved verbatim', () => {
    assert.match(
      src,
      /export const codexCliSelectorId = \(modelId: string\): string => `codex-cli:\$\{modelId\}`;/
    );
  });

  test('getCodexCliModelDisplayName is preserved verbatim', () => {
    assert.match(src, /export const getCodexCliModelDisplayName = \(id: string\): string \| null => \{/);
    assert.match(src, /if \(id === CODEX_CLI_MODEL\.id\) return CODEX_CLI_MODEL\.name;/);
    assert.match(src, /if \(!id\.startsWith\('codex-cli:'\)\) return null;/);
    assert.match(src, /const preset = CODEX_CLI_MODEL_PRESETS\.find\(model => model\.id === modelId\);/);
    assert.match(src, /return preset\?\.name \|\| prettifyModelId\(modelId\);/);
  });

  test('prettifyModelId is preserved verbatim', () => {
    assert.match(
      src,
      /export const prettifyModelId = \(id: string\): string => \{\s*\n\s*if \(!id\) return '';\s*\n\s*return id\.replace\(\/\[-_\]\/g, ' '\)\.replace\(\/\\b\\w\/g, c => c\.toUpperCase\(\)\);\s*\n\s*\};/
    );
  });

  test('getStandardCloudModelDisplayName (C7) looks up names across STANDARD_CLOUD_MODELS, not a literal map', () => {
    assert.match(
      src,
      /export const getStandardCloudModelDisplayName = \(id: string\): string \| null => \{/
    );
    assert.match(src, /for \(const entry of Object\.values\(STANDARD_CLOUD_MODELS\)\)/);
    assert.match(src, /const idx = entry\.ids\.indexOf\(id\);/);
    assert.match(src, /if \(idx !== -1\) return entry\.names\[idx\];/);
  });

  test('no live literal cloud model-ID strings remain outside comments', () => {
    const noComments = stripComments(src);
    for (const literal of [
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite',
      'gemini-3.1-pro-preview',
      'gpt-5.4',
      'claude-sonnet-4-6',
      'llama-3.3-70b-versatile',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ]) {
      const re = new RegExp(`["'\`]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
      assert.doesNotMatch(noComments, re, `no quoted "${literal}" literal should remain in live code`);
    }
  });
});
