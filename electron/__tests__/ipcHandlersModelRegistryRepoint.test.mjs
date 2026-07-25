// electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs
//
// C7: ipcHandlers.ts's 'test-llm-connection' and 'get-default-model' handler
// literals must be sourced from electron/llm/modelRegistry.ts (the single
// source of truth) instead of duplicating literal model-ID strings -- except
// the Gemini connectivity-probe URL (:3798), which is exempted because the
// model ID is embedded in an API URL path fragment, not a swappable
// selection default (see docs/plans/model-registry-implementation.md Task G1
// allowlist). This is a structural/source-text test (mirrors
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. modelRegistry import ({ MODELS, GEMINI_ROLES }) from
//      './llm/modelRegistry' is present.
//   2. The groq/claude/deepseek 'test-llm-connection' request bodies read
//      MODELS.groq.default / MODELS.claude.default / MODELS.deepseek.default,
//      not literal IDs.
//   3. The 'get-default-model' catch-block fallback reads
//      MODELS.openai.default (the out-of-box default; Gemini is demoted but
//      kept as fallback), not a literal ID.
//   4. The Gemini connectivity-probe URL (:3798) is EXEMPT -- it keeps its
//      literal model ID as a URL path fragment, with a comment explaining
//      the exemption.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../ipcHandlers.ts');
const src = readFileSync(srcPath, 'utf8');

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

describe('C7: ipcHandlers.ts handler literals repointed to modelRegistry (with documented URL exemption)', () => {
  test("imports MODELS, GEMINI_ROLES from './llm/modelRegistry'", () => {
    assert.match(
      src,
      /import\s*\{\s*MODELS\s*,\s*GEMINI_ROLES\s*\}\s*from\s*['"]\.\/llm\/modelRegistry['"]/,
      "expected an import of { MODELS, GEMINI_ROLES } from './llm/modelRegistry'"
    );
  });

  test('groq test-llm-connection body references MODELS.groq.default', () => {
    assert.match(src, /model:\s*MODELS\.groq\.default,/);
  });

  test('claude test-llm-connection body references MODELS.claude.default', () => {
    assert.match(src, /model:\s*MODELS\.claude\.default,/);
  });

  test('deepseek test-llm-connection body references MODELS.deepseek.default', () => {
    assert.match(src, /model:\s*MODELS\.deepseek\.default,/);
  });

  test('get-default-model catch-block fallback references MODELS.openai.default', () => {
    assert.match(
      src,
      /console\.error\('Error getting default model:', error\);\s*return \{ model: MODELS\.openai\.default \};/
    );
  });

  test('Gemini connectivity-probe URL keeps its literal model ID with an exemption comment', () => {
    assert.match(
      src,
      /API URL path fragment for a connectivity\/echo probe/,
      'expected an exemption comment explaining why the URL literal is not repointed'
    );
    assert.match(
      src,
      /models\/gemini-3\.5-flash:generateContent/,
      'expected the exempted URL literal to remain unchanged'
    );
  });

  test("OpenAI key-test probe targets gpt-5.6-luna with reasoning_effort 'none'", () => {
    assert.match(src, /model:\s*'gpt-5\.6-luna',\s*messages:\s*\[\{ role: 'user', content: 'Hello' \}\],\s*reasoning_effort:\s*'none',/);
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /['"`]gpt-4o-mini['"`]/);
  });

  test('no live literal claude/groq/deepseek model-ID strings remain in the repointed handler bodies', () => {
    const noComments = stripComments(src);
    for (const literal of ['claude-sonnet-4-6', 'llama-3.3-70b-versatile', 'deepseek-v4-flash']) {
      const re = new RegExp(`model:\\s*["'\`]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
      assert.doesNotMatch(noComments, re, `no "model: '${literal}'" literal should remain`);
    }
  });
});
