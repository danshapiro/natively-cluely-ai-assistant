// electron/llm/__tests__/WhatToAnswerContract.test.mjs
//
// Task 8 (modes/profile unification): the what-to-answer answer CONTRACT no
// longer has profile-grounded answer types, context policies, or a candidate
// profile grounding channel. The live + manual answer pipelines ground on the
// active mode's documents/user prompt, the transcript, the screen, and prior
// assistant responses only.
//
// Runs against compiled dist-electron output (npm run build:electron first).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { planAnswer, buildContextRoute, isLayerAllowed } = await import(
  pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/index.js')).href
);
const { WhatToAnswerLLM } = await import(
  pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/WhatToAnswerLLM.js')).href
);

// The profile/JD/negotiation answer types deleted by Task 8 — none may ever be
// produced again by the planner (they were product surface, not just strings).
const REMOVED_ANSWER_TYPES = new Set([
  'identity_answer', 'profile_fact_answer', 'project_answer', 'skills_answer',
  'skill_experience_answer', 'experience_answer', 'jd_fit_answer',
  'gap_analysis_answer', 'behavioral_interview_answer', 'project_followup_answer',
  'negotiation_answer', 'product_candidate_mix_answer', 'project_about_answer',
  'project_link_answer', 'source_code_evidence_answer',
]);

// The only context layers the answer pipeline knows after the rename.
const NEUTRAL_LAYERS = new Set([
  'user_prompt', 'documents', 'live_transcript', 'prior_assistant_responses',
  'active_mode', 'screen_context', 'preferred_language',
]);

describe('Task 8: profile-tied answer types are gone from the planner', () => {
  // Former profile-grounded asks — they now resolve to neutral types grounded
  // by the active mode's documents/prompts, never to a profile answer type.
  const formerProfileQuestions = [
    'What is your name?', 'Tell me about yourself.', 'What projects have you done?',
    'Rate your Python skills out of 10.', 'What salary are you expecting?',
    'Why should we hire you?', 'Tell me about a time you learned something quickly.',
    'Where did you study?', 'Why do you want to work here?',
    'What gap do you have for this role?', 'walk me through your background',
  ];
  for (const q of formerProfileQuestions) {
    for (const source of ['what_to_answer', 'manual_input']) {
      test(`"${q}" (${source}) → never a removed type`, () => {
        const p = planAnswer({ question: q, source, speakerPerspective: source === 'what_to_answer' ? 'interviewer' : 'user' });
        assert.ok(!REMOVED_ANSWER_TYPES.has(p.answerType), `${q} (${source}) → ${p.answerType} must not be a removed profile type`);
      });
    }
  }

  test('the plan carries no profile context policy at all', () => {
    const p = planAnswer({ question: 'Tell me about yourself.', source: 'what_to_answer', speakerPerspective: 'interviewer' });
    assert.equal('profileContextPolicy' in p, false, 'profileContextPolicy field must not exist on an AnswerPlan');
  });
});

describe('Task 8: context routes use only neutral layers', () => {
  const questions = [
    'Solve Two Sum.',
    'Explain BFS.',
    'why is your product so expensive?',
    'what did we decide in the meeting?',
    'make notes on this lecture',
    'tell me a bedtime story about dragons',
  ];
  for (const q of questions) {
    for (const source of ['what_to_answer', 'manual_input']) {
      test(`"${q}" (${source}) routes on neutral layers only`, () => {
        const p = planAnswer({ question: q, source, speakerPerspective: source === 'what_to_answer' ? 'interviewer' : 'user' });
        assert.deepEqual(p.forbiddenContextLayers.filter(x => /resume|jd|profile|negotiation|custom_context|reference_files/.test(x)), []);
        assert.ok(p.requiredContextLayers.every(x => NEUTRAL_LAYERS.has(x)), `required layers must be neutral: ${p.requiredContextLayers}`);
        assert.ok(p.forbiddenContextLayers.every(x => NEUTRAL_LAYERS.has(x)), `forbidden layers must be neutral: ${p.forbiddenContextLayers}`);
        const route = buildContextRoute(p);
        assert.ok(route.selectedLayers.every(x => NEUTRAL_LAYERS.has(x)), `route layers must be neutral: ${route.selectedLayers}`);
      });
    }
  }

  test('coding answers still forbid mode documents + user prompt (no leak into coding)', () => {
    const p = planAnswer({ question: 'Solve Two Sum.', source: 'what_to_answer', speakerPerspective: 'interviewer' });
    assert.ok(!isLayerAllowed(p, 'documents'), 'coding must not see mode documents');
    assert.ok(!isLayerAllowed(p, 'user_prompt'), 'coding must not see the mode user prompt');
    assert.ok(isLayerAllowed(p, 'live_transcript'), 'coding still sees the transcript');
  });
});

// ── The WTA prompt path has no knowledge/profile grounding channel ───────────
// Drives the REAL compiled WhatToAnswerLLM + PromptAssembler with an echo-stub
// LLMHelper (the single streamed "token" is the assembled userMessage — exactly
// what the provider would see). There is no orchestrator parameter on the WTA
// path anymore: profile grounding cannot run because nothing can be injected.
function makeEchoHelper() {
  return {
    getPromptTier: () => 'tiny',
    getCapabilities: () => ({ outputBudgetTokens: 1000 }),
    fitContextForCurrentModel: (t) => t,
    canUseLocalFallback: async () => false,
    resolvesToLocalProvider: async () => false,
    async *streamChat(userMessage) {
      yield userMessage;
    },
  };
}
const stubModes = {
  getActiveModeSystemPrompt: () => 'MODE_SYSTEM_PROMPT_SENTINEL',
  getActiveModeUserPrompt: () => 'MODE_USER_PROMPT_SENTINEL',
  buildPinnedActiveModeDocumentsBlock: () => 'PINNED_MODE_DOC_SENTINEL',
  buildRetrievedActiveModeContextBlock: async () => 'RETRIEVED_MODE_DOC_SENTINEL',
};
async function collect(gen) {
  let out = '';
  for await (const t of gen) out += t;
  return out;
}

describe('Task 8: what-to-answer prompt path grounds on mode context only', () => {
  test('the prompt carries mode prompts + pinned + retrieved documents and no profile vocabulary', async () => {
    const llm = new WhatToAnswerLLM(makeEchoHelper(), stubModes);
    const out = await collect(llm.generateStream(
      '[INTERVIEWER]: Tell me about your projects.',
      undefined, { intent: 'general', answerShape: 'x' },
    ));
    assert.match(out, /MODE_USER_PROMPT_SENTINEL/, 'mode user prompt must reach the provider-visible prompt');
    assert.match(out, /PINNED_MODE_DOC_SENTINEL/, 'pinned mode documents must reach the prompt');
    assert.match(out, /RETRIEVED_MODE_DOC_SENTINEL/, 'retrieved mode documents must reach the prompt');
    assert.match(out, /active_mode|<active_mode/, 'the active mode block must be present');
    assert.doesNotMatch(out, /candidate_profile|candidate_identity_fact|<profile_tree|TRUSTED_PROFILE/i, 'no profile grounding channel exists');
  });

  test('the live request scope still carries documents + prior responses only for the modes it ships', async () => {
    const llm = new WhatToAnswerLLM(makeEchoHelper(), stubModes);
    const out = await collect(llm.generateStream(
      '[INTERVIEWER]: What is the time complexity of quicksort?',
      undefined, { intent: 'technical', answerShape: 'x' },
    ));
    assert.match(out, /quicksort/i, 'transcript still flows through');
    assert.doesNotMatch(out, /candidate_profile|candidate_identity_fact/i);
  });
});
