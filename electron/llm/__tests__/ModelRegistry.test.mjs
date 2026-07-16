import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(
  __dirname,
  '../../../dist-electron/electron/llm/modelRegistry.js',
);

if (!fs.existsSync(compiledPath)) {
  throw new Error(
    `Compiled file not found: ${compiledPath}\n` +
      `Run 'npm run build:electron' before this test suite.`,
  );
}

const {
  MODELS,
  GEMINI_ROLES,
  GROQ_VISION_MODEL,
  CODEX,
  EMBEDDINGS,
  capabilityHint,
  defaultModel,
} = await import(pathToFileURL(compiledPath).href);

const PROVIDER_IDS = ['openai', 'claude', 'gemini', 'groq', 'deepseek'];

test('MODELS has an entry for every provider', () => {
  for (const provider of PROVIDER_IDS) {
    assert.ok(MODELS[provider], `missing MODELS.${provider}`);
  }
});

test('every provider default appears in its own dropdown', () => {
  for (const provider of PROVIDER_IDS) {
    const entry = MODELS[provider];
    const ids = entry.dropdown.map((m) => m.id);
    assert.ok(
      ids.includes(entry.default),
      `${provider}.default (${entry.default}) not found in dropdown [${ids.join(', ')}]`,
    );
  }
});

test('every provider fallback list is non-empty and has no duplicates', () => {
  for (const provider of PROVIDER_IDS) {
    const fallback = MODELS[provider].fallback;
    assert.ok(fallback.length > 0, `${provider}.fallback is empty`);
    assert.equal(
      new Set(fallback).size,
      fallback.length,
      `${provider}.fallback has duplicates`,
    );
  }
});

test('openai model data matches shipped literals', () => {
  const openai = MODELS.openai;
  assert.equal(openai.default, 'gpt-5.4');
  assert.deepEqual(openai.dropdown, [{ id: 'gpt-5.4', name: 'GPT 5.4', desc: 'OpenAI' }]);
  assert.deepEqual(openai.fallback, ['gpt-5.4']);
});

test('claude model data matches shipped literals', () => {
  const claude = MODELS.claude;
  assert.equal(claude.default, 'claude-sonnet-4-6');
  assert.deepEqual(claude.dropdown, [
    { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', desc: 'Anthropic' },
  ]);
  assert.deepEqual(claude.fallback, ['claude-sonnet-4-6']);
});

test('gemini model data matches shipped literals', () => {
  const gemini = MODELS.gemini;
  assert.equal(gemini.default, 'gemini-3.5-flash');
  assert.deepEqual(gemini.dropdown, [
    { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', desc: 'Fastest • Multimodal' },
    { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
    { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', desc: 'Reasoning • High Quality' },
  ]);
  assert.deepEqual(gemini.fallback, ['gemini-3.5-flash', 'gemini-3.1-flash-lite']);
});

test('groq model data matches shipped literals', () => {
  const groq = MODELS.groq;
  assert.equal(groq.default, 'llama-3.3-70b-versatile');
  assert.deepEqual(groq.dropdown, [
    { id: 'llama-3.3-70b-versatile', name: 'Groq Llama 3.3', desc: 'Ultra Fast' },
  ]);
  assert.deepEqual(groq.fallback, ['llama-3.3-70b-versatile']);
});

test('deepseek model data matches shipped literals', () => {
  const deepseek = MODELS.deepseek;
  assert.equal(deepseek.default, 'deepseek-v4-flash');
  assert.deepEqual(deepseek.dropdown, [
    { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', desc: 'Fast • Text-only' },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', desc: 'Reasoning • Text-only' },
  ]);
  assert.deepEqual(deepseek.fallback, ['deepseek-v4-flash']);
});

test('GEMINI_ROLES binds named tiers to exact model IDs', () => {
  assert.deepEqual(GEMINI_ROLES, {
    flash: 'gemini-3.5-flash',
    flashLite: 'gemini-3.1-flash-lite',
    pro: 'gemini-3.1-pro-preview',
  });
});

test('GROQ_VISION_MODEL is the shipped vision literal', () => {
  assert.equal(GROQ_VISION_MODEL, 'meta-llama/llama-4-scout-17b-16e-instruct');
});

test('CODEX default and fast both appear in presets', () => {
  assert.equal(CODEX.default, 'gpt-5.4');
  assert.equal(CODEX.fast, 'gpt-5.3-codex');
  const presetIds = CODEX.presets.map((p) => p.id);
  assert.ok(presetIds.includes(CODEX.default), 'CODEX.default missing from presets');
  assert.ok(presetIds.includes(CODEX.fast), 'CODEX.fast missing from presets');
  assert.deepEqual(CODEX.presets, [
    { id: 'gpt-5.5', name: 'ChatGPT 5.5' },
    { id: 'gpt-5.3-codex', name: 'Codex 5.3' },
    { id: 'gpt-5.3-codex-spark', name: 'Codex Spark 5.3' },
    { id: 'gpt-5.4', name: 'ChatGPT 5.4' },
  ]);
});

test('EMBEDDINGS carries the verified model ID per provider', () => {
  assert.deepEqual(EMBEDDINGS, {
    openai: 'text-embedding-3-small',
    ollama: 'nomic-embed-text',
    local: 'Xenova/all-MiniLM-L6-v2',
    gemini: 'gemini-embedding-2',
  });
});

test('defaultModel returns MODELS[provider].default for every provider', () => {
  for (const provider of PROVIDER_IDS) {
    assert.equal(defaultModel(provider), MODELS[provider].default);
  }
});

test('capabilityHint returns undefined for IDs with no hint entry', () => {
  assert.equal(capabilityHint('gpt-5.4'), undefined);
  assert.equal(capabilityHint('totally-unknown-model-id'), undefined);
});

test('capabilityHint returns a hint when a provider defines one for an exact ID', () => {
  // No provider currently ships hints (Task B1 adds them only if needed), so this
  // guards the lookup mechanism itself rather than any specific hinted ID today.
  for (const provider of PROVIDER_IDS) {
    const hints = MODELS[provider].hints;
    if (hints) {
      for (const [id, hint] of Object.entries(hints)) {
        assert.deepEqual(capabilityHint(id), hint);
      }
    }
  }
});
