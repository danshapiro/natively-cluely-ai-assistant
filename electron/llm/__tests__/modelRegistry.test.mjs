import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  splitEffortSelector,
} = await import(pathToFileURL(compiledPath).href);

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

test('CODEX.fastSpark is a named field appearing in CODEX.presets (C7)', () => {
  const ids = CODEX.presets.map((p) => p.id);
  assert.ok(
    ids.includes(CODEX.fastSpark),
    `CODEX.fastSpark (${CODEX.fastSpark}) must appear in CODEX.presets`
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

test('capabilityHint returns undefined for an ID with no hint entry', () => {
  assert.equal(capabilityHint('totally-unknown-model-id'), undefined);
});

test('capabilityHint returns the exact hint a provider defines for an ID', () => {
  // No provider currently ships hints (Task B1 adds them only if needed), so this
  // guards the lookup mechanism itself rather than any specific hinted ID today.
  for (const [providerId, cfg] of Object.entries(MODELS)) {
    if (!cfg.hints) continue;
    for (const [id, hint] of Object.entries(cfg.hints)) {
      assert.deepEqual(
        capabilityHint(id),
        hint,
        `capabilityHint(${id}) must match ${providerId}.hints[${id}]`
      );
    }
  }
});

test("'#'-composite invariants: every shipped OpenAI dropdown effort is Chat-Completions-valid for 5.6", () => {
  const CHAT_56_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'];
  for (const { id } of MODELS.openai.dropdown) {
    const { effort } = splitEffortSelector(id);
    assert.ok(CHAT_56_EFFORTS.includes(effort), `openai dropdown ${id} carries invalid effort '${effort}'`);
  }
});

test("CODEX preset invariants: efforts valid for the Responses API and effort fields mirror id suffixes", () => {
  const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // Codex CLI uses the Responses API: max IS valid
  for (const preset of CODEX.presets) {
    const { effort } = splitEffortSelector(preset.id);
    assert.equal(preset.effort, effort, `CODEX preset ${preset.id}: effort field must mirror the '#' suffix`);
    assert.ok(CODEX_EFFORTS.includes(effort), `CODEX preset ${preset.id} carries invalid effort '${effort}'`);
  }
});
