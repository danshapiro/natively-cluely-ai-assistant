// PHASE 2 BASELINE — mode boundaries + latency budgets.
// Characterizes planAnswer routing so sales/lecture/coding stay on their own
// context vocabulary. Task 8: there is no candidate profile channel to guard —
// the leak invariant is now "coding answers never pull mode documents/prompts".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planAnswer } from '../../../../dist-electron/electron/llm/AnswerPlanner.js';
import { MODE_CONTEXT_PROFILES } from '../../../../dist-electron/electron/llm/modeProfiles.js';

// The mode fallback needs the routing profile (the saved-mode descriptor) — a bare
// id stub is a routing-blind mode, which applyModeFallback must never trust.
const mode = (id) => ({ id, templateType: id, name: id, isCustom: false, routingProfile: MODE_CONTEXT_PROFILES[id] ?? null });

const NEUTRAL_LAYERS = new Set([
  'user_prompt', 'documents', 'live_transcript', 'prior_assistant_responses',
  'active_mode', 'screen_context', 'preferred_language',
]);

describe('PHASE2 baseline — sales mode routes sales questions to sales answers', () => {
  for (const q of ['why is your product expensive?', 'what does your product do?']) {
    test(`"${q}" → sales answer, neutral layers only`, () => {
      const p = planAnswer({ question: q, source: 'manual_input', activeMode: mode('sales') });
      assert.equal(p.answerType, 'sales_answer');
      assert.ok(p.requiredContextLayers.every(l => NEUTRAL_LAYERS.has(l)));
      assert.ok(p.forbiddenContextLayers.every(l => NEUTRAL_LAYERS.has(l)));
      assert.ok(!('profileContextPolicy' in p), 'no profile policy field exists on a plan');
    });
  }
});

describe('PHASE2 baseline — lecture mode uses lecture framing', () => {
  for (const q of ['summarize this lecture', 'create notes from this explanation', 'generate a diagram for TCP handshake']) {
    test(`"${q}" → lecture answer`, () => {
      const p = planAnswer({ question: q, source: 'manual_input', activeMode: mode('lecture') });
      assert.equal(p.answerType, 'lecture_answer');
    });
  }
});

describe('PHASE2 baseline — coding honors format and never pulls mode documents', () => {
  test('"write code only for two sum" → dsa answer', () => {
    const p = planAnswer({ question: 'write code only for two sum', source: 'manual_input', activeMode: mode('technical-interview') });
    assert.equal(p.answerType, 'dsa_question_answer');
  });
  test('coding answers forbid the mode document + user prompt layers', () => {
    for (const q of ['write code for two sum', 'explain BFS', 'reverse a linked list']) {
      const p = planAnswer({ question: q, source: 'manual_input', activeMode: mode('technical-interview') });
      assert.ok(p.forbiddenContextLayers.includes('documents'), `"${q}" must forbid mode documents`);
      assert.ok(p.forbiddenContextLayers.includes('user_prompt'), `"${q}" must forbid the mode user prompt`);
    }
  });
});

describe('PHASE2 baseline — latency budget invariants', () => {
  test('every plan carries a positive first-useful budget', () => {
    for (const q of ['what is your name?', 'what should I answer?', 'write code for two sum']) {
      const p = planAnswer({ question: q, source: 'manual_input' });
      assert.ok(p.maxFirstUsefulTokenMs > 0, `"${q}" must have a latency budget`);
    }
  });
});
