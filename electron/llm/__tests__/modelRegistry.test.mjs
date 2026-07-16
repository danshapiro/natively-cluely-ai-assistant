import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MODELS,
  GEMINI_ROLES,
  GROQ_VISION_MODEL,
  CODEX,
  EMBEDDINGS,
  defaultModel,
} from '../../../dist-electron/electron/llm/modelRegistry.js';

// Registry guard: pins the invariants every provider config in modelRegistry.ts
// must satisfy. If one of these fails, the REGISTRY is inconsistent — fix
// MODELS/CODEX/GEMINI_ROLES, don't relax the assertion.

const MODEL_ID_RE = /^[A-Za-z0-9._/-]+$/;

test('every provider default appears in its dropdown', () => {
  for (const [providerId, cfg] of Object.entries(MODELS)) {
    const ids = cfg.dropdown.map((m) => m.id);
    assert.ok(
      ids.includes(cfg.default),
      `${providerId}.default (${cfg.default}) must appear in ${providerId}.dropdown`
    );
  }
});

test('every fallback list is non-empty and duplicate-free', () => {
  for (const [providerId, cfg] of Object.entries(MODELS)) {
    assert.ok(cfg.fallback.length > 0, `${providerId}.fallback must be non-empty`);
    const unique = new Set(cfg.fallback);
    assert.equal(
      unique.size,
      cfg.fallback.length,
      `${providerId}.fallback must not contain duplicates`
    );
  }
});

test('every hint key is a syntactically valid model ID present in the provider dropdown', () => {
  for (const [providerId, cfg] of Object.entries(MODELS)) {
    if (!cfg.hints) continue; // hints are sparse/optional — tolerate absence entirely
    const ids = cfg.dropdown.map((m) => m.id);
    for (const hintKey of Object.keys(cfg.hints)) {
      assert.match(
        hintKey,
        MODEL_ID_RE,
        `${providerId} hint key "${hintKey}" must be a syntactically valid model ID`
      );
      assert.ok(
        ids.includes(hintKey),
        `${providerId} hint key "${hintKey}" must be present in ${providerId}.dropdown`
      );
    }
  }
});

test('CODEX.default and CODEX.fast both appear in CODEX.presets', () => {
  const ids = CODEX.presets.map((p) => p.id);
  assert.ok(
    ids.includes(CODEX.default),
    `CODEX.default (${CODEX.default}) must appear in CODEX.presets`
  );
  assert.ok(
    ids.includes(CODEX.fast),
    `CODEX.fast (${CODEX.fast}) must appear in CODEX.presets`
  );
});

test('GEMINI_ROLES ids appear in the gemini dropdown', () => {
  const ids = MODELS.gemini.dropdown.map((m) => m.id);
  for (const [role, id] of Object.entries(GEMINI_ROLES)) {
    assert.ok(
      ids.includes(id),
      `GEMINI_ROLES.${role} (${id}) must appear in MODELS.gemini.dropdown`
    );
  }
});

test('sanity: defaultModel, GROQ_VISION_MODEL, EMBEDDINGS shape', () => {
  assert.equal(defaultModel('openai'), MODELS.openai.default);
  assert.match(GROQ_VISION_MODEL, MODEL_ID_RE);
  assert.equal(typeof EMBEDDINGS.openai, 'string');
});
