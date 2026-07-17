import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getModelCapabilities, applyCapabilityHint } from '../../../dist-electron/electron/llm/modelCapabilities.js';
import { MODELS } from '../../../dist-electron/electron/llm/modelRegistry.js';

// Task B1: capabilityHint() exact-match short-circuit in modelCapabilities.ts.
//
// These tests cover two things:
//   1. The override mechanism itself (applyCapabilityHint), tested in isolation with
//      synthetic hint objects -- this is independent of whether the registry currently
//      has any real hint entries populated (it doesn't; see Step 1 finding below).
//   2. Regression coverage: every shipped default ID still resolves exactly as it did
//      before this change, proving the short-circuit is a no-op when hints are absent.
//
// Step 1 finding (per task spec: "record findings ... not a new file"): checking each
// shipped default against the existing regex resolver, the pattern path already yields
// correct supportsImages/tier for every MODELS[*].default EXCEPT the Groq vision model
// 'meta-llama/llama-4-scout-17b-16e-instruct' (GROQ_VISION_MODEL in modelRegistry.ts) --
// isLargeGroqModel() and the small-model size regex both miss this ID (no "70b"/"7b"-style
// substring matches), so it falls through to the generic unknown->cloud branch with
// supportsImages:false, even though it is Iago's designated Groq vision model. Adding the
// corresponding hint entry to modelRegistry.ts is out of scope for this task (Files list is
// modelCapabilities.ts only) -- flagging here for a follow-up task to populate
// groq.hints['meta-llama/llama-4-scout-17b-16e-instruct'] = { vision: true }.

test('applyCapabilityHint overrides supportsImages when hint.vision is defined', () => {
  const caps = { tier: 'cloud', maxContextTokens: 1, promptBudgetTokens: 1, outputBudgetTokens: 1, supportsXmlTags: true, supportsImages: false, name: 'x' };
  const result = applyCapabilityHint(caps, { vision: true });
  assert.equal(result.supportsImages, true);
});

test('applyCapabilityHint overrides supportsImages to false when hint.vision is false', () => {
  const caps = { tier: 'cloud', maxContextTokens: 1, promptBudgetTokens: 1, outputBudgetTokens: 1, supportsXmlTags: true, supportsImages: true, name: 'x' };
  const result = applyCapabilityHint(caps, { vision: false });
  assert.equal(result.supportsImages, false);
});

test('applyCapabilityHint leaves caps unchanged when hint is undefined', () => {
  const caps = { tier: 'cloud', maxContextTokens: 1, promptBudgetTokens: 1, outputBudgetTokens: 1, supportsXmlTags: true, supportsImages: false, name: 'x' };
  const result = applyCapabilityHint(caps, undefined);
  assert.equal(result.supportsImages, false);
  assert.deepEqual(result, caps);
});

test('applyCapabilityHint leaves supportsImages unchanged when hint.vision is not set', () => {
  const caps = { tier: 'cloud', maxContextTokens: 1, promptBudgetTokens: 1, outputBudgetTokens: 1, supportsXmlTags: true, supportsImages: false, name: 'x' };
  const result = applyCapabilityHint(caps, {});
  assert.equal(result.supportsImages, false);
});

// Regression: no hints are populated in the registry today, so getModelCapabilities must
// resolve every shipped default exactly as the pattern resolver alone would.
//
// behavioral pin, intentionally literal (Task F1/G1): the non-MODELS.*.default literals
// below (gemini-3.1-flash-lite, gemini-3.1-pro-preview, deepseek-v4-pro, the Groq vision
// scout ID) exercise modelCapabilities.ts's open-world regex/pattern resolver against
// specific model-ID *shapes*, not modelRegistry.ts config defaults -- modelCapabilities.ts
// is itself on the plan's Task G1 exemption allowlist for this reason.
test('shipped default IDs resolve unchanged (no registry hints populated yet)', () => {
  assert.equal(getModelCapabilities(MODELS.openai.default, false).supportsImages, true); // gpt-5.4
  assert.equal(getModelCapabilities(MODELS.claude.default, false).supportsImages, true); // claude-sonnet-4-6
  assert.equal(getModelCapabilities(MODELS.gemini.default, false).supportsImages, true); // gemini-3.5-flash
  assert.equal(getModelCapabilities('gemini-3.1-flash-lite', false).supportsImages, true);
  assert.equal(getModelCapabilities('gemini-3.1-pro-preview', false).supportsImages, true);
  assert.equal(getModelCapabilities(MODELS.groq.default, false).supportsImages, false); // llama-3.3-70b-versatile
  assert.equal(getModelCapabilities(MODELS.groq.default, false).tier, 'cloud');
  assert.equal(getModelCapabilities(MODELS.deepseek.default, false).supportsImages, false); // deepseek-v4-flash
  assert.equal(getModelCapabilities('deepseek-v4-pro', false).supportsImages, false);
  // The known gap documented above -- still false via the pattern path today.
  assert.equal(getModelCapabilities('meta-llama/llama-4-scout-17b-16e-instruct', false).supportsImages, false);
});
