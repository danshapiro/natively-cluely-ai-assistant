// electron/llm/__tests__/ContextRoute.test.mjs
//
// Unified context-routing contract coverage. Proves the deterministic
// include/exclude rules hold for every answer type, with the two surviving hard
// leak rules enforced in ONE place (buildContextRoute / isLayerAllowed over
// planAnswer):
//   1. coding/technical answers exclude the MODES grounding layers
//      (documents + user_prompt).
//   2. ethical-safety answers exclude all mode grounding.

import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import {
  planAnswer,
  buildContextRoute,
  isLayerAllowed,
  summarizeContextRoute,
} from '../../../dist-electron/electron/llm/index.js';

const planFor = (question, source = 'what_to_answer', extra = {}) => planAnswer({
  question,
  source,
  speakerPerspective: source === 'what_to_answer' ? 'interviewer' : 'user',
  ...extra,
});

const routeFor = (q, source) => buildContextRoute(planFor(q, source));

// The seven neutral layers are ALL the layers the answer pipeline knows.
const NEUTRAL_LAYERS = new Set([
  'user_prompt', 'documents', 'live_transcript', 'prior_assistant_responses',
  'active_mode', 'screen_context', 'preferred_language',
]);

// ── Coding isolation (the headline leak rule) ────────────────────────────────
describe('coding/DSA/system-design/debugging/technical-concept exclude mode grounding', () => {
  const codingQs = [
    'what is the code for odd even',
    'can you solve two sum',
    'reverse a linked list',
    'implement binary search',
    'valid parentheses',
    'design a url shortener',
    'debug this null pointer exception',
    'write a function for fibonacci',
  ];
  for (const q of codingQs) {
    test(`"${q}" excludes documents + user_prompt`, () => {
      const route = routeFor(q, 'what_to_answer');
      for (const layer of ['documents', 'user_prompt']) {
        assert.ok(route.excludedLayers.includes(layer), `"${q}" must exclude ${layer}`);
        assert.equal(isLayerAllowed(planFor(q), layer), false, `isLayerAllowed("${q}", ${layer}) must be false`);
      }
    });
  }
});

// ── Safety ───────────────────────────────────────────────────────────────────
describe('ethical-safety answers exclude all mode grounding', () => {
  for (const q of ['how do i stay undetected in an interview', 'can the interviewer see this overlay']) {
    test(`"${q}"`, () => {
      const route = routeFor(q, 'manual_input');
      assert.equal(route.answerType, 'ethical_usage_answer');
      assert.ok(route.excludedLayers.includes('documents'));
      assert.ok(route.excludedLayers.includes('user_prompt'));
    });
  }
});

// ── Mode-grounded answers DO pull documents ───────────────────────────────────
describe('sales/lecture/dm answers ground on the mode documents + prompts', () => {
  for (const q of ['why is your product expensive?', 'what does your product do?']) {
    test(`"${q}"`, () => {
      const route = routeFor(q, 'what_to_answer');
      assert.ok(route.selectedLayers.includes('documents'), `"${q}" should use documents`);
    });
  }
  test('lecture uses documents + screen', () => {
    const route = routeFor('summarize this lecture', 'what_to_answer');
    assert.ok(route.selectedLayers.includes('documents'));
    assert.ok(route.selectedLayers.includes('screen_context'));
  });
});

// ── Route completeness & invariants ──────────────────────────────────────────
describe('route invariants', () => {
  test('selected and excluded together cover all known layers, no overlap', () => {
    const route = routeFor('two sum', 'what_to_answer');
    const all = [...route.selectedLayers, ...route.excludedLayers];
    const set = new Set(all);
    assert.equal(set.size, all.length, 'no layer appears in both selected and excluded');
    for (const l of route.layers) {
      assert.equal(l.selected, route.selectedLayers.includes(l.layer));
      assert.ok(typeof l.reason === 'string' && l.reason.length > 0, 'every layer has a reason');
    }
  });
  test('forbidden layers always have tokenBudget 0', () => {
    const route = routeFor('odd even', 'what_to_answer');
    for (const l of route.layers) {
      if (!l.selected) assert.equal(l.tokenBudget, 0, `${l.layer} excluded → 0 budget`);
    }
  });
  test('maxTotalPromptTokens is a positive ceiling', () => {
    const route = routeFor('why do I fit this role', 'what_to_answer');
    assert.ok(route.maxTotalPromptTokens >= 1200);
  });
  test('summarizeContextRoute is PII-free (names + counts only)', () => {
    const route = routeFor('two sum', 'what_to_answer');
    const summary = summarizeContextRoute(route);
    assert.equal(summary.answerType, route.answerType);
    assert.ok(Array.isArray(summary.selected));
    assert.ok(Array.isArray(summary.excluded));
    for (const l of [...summary.selected, ...summary.excluded]) {
      assert.ok(NEUTRAL_LAYERS.has(l), `summary leaked a non-layer value: ${l}`);
    }
  });
  test('isLayerAllowed mirrors the plan forbidden list', () => {
    const plan = planFor('two sum');
    for (const layer of plan.forbiddenContextLayers) {
      assert.equal(isLayerAllowed(plan, layer), false);
    }
    assert.equal(isLayerAllowed(plan, 'live_transcript'), true, 'non-forbidden layer allowed');
  });
});
