import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const plannerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/AnswerPlanner.js');
const retrieverPath = path.resolve(__dirname, '../../../dist-electron/electron/services/ModeContextRetriever.js');
const routerPath = path.resolve(__dirname, '../../../dist-electron/electron/intelligence/ContextRouter.js');
const modeProfilesPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/modeProfiles.js');

const planner = await import(pathToFileURL(plannerPath).href);
const retriever = await import(pathToFileURL(retrieverPath).href);
const router = await import(pathToFileURL(routerPath).href);
const modeProfiles = await import(pathToFileURL(modeProfilesPath).href);

const dmActiveModeInfo = {
  id: 'mode_campaign',
  templateType: 'dnd-dm-helper',
  modeKind: 'dnd-dm-helper',
  name: 'Ravenloft',
  isCustom: false,
  routingProfile: {
    fallbackLiveAnswerType: 'dm_advice_answer',
    fallbackManualAnswerType: 'dm_advice_answer',
  },
};

describe('D&D DM Helper runtime routing', () => {
  test('ambiguous DM mode advice routes to dm_advice_answer with campaign-grounded layers', () => {
    const plan = planner.planAnswer({
      question: 'The players found the chapel door and seem stuck. What should I do?',
      source: 'what_to_answer',
      activeMode: dmActiveModeInfo,
    });

    assert.equal(plan.answerType, 'dm_advice_answer');
    assert.ok(plan.requiredContextLayers.includes('live_transcript'));
    assert.ok(plan.requiredContextLayers.includes('documents'));
    assert.ok(plan.requiredContextLayers.includes('active_mode'));
    assert.ok(plan.requiredContextLayers.includes('user_prompt'));
    assert.match(plan.responseTemplate, /Dungeon Master/);
  });

  test('campaign-secret DM instructions face no topic gate; route policy alone governs user_prompt', () => {
    // The modeUserPromptClassifier (renamed customContextClassifier) was removed
    // per docs/plans/2026-07-04-modes-profile-unification.md ("remove
    // customContextClassifier and negotiation sensitivity scoping"). No
    // answer-type topic/sensitivity scoping of user-authored mode prompts may
    // remain — deleted reachable surface, not bypassed code.
    assert.equal(typeof retriever.scopeModePromptTextForAnswer, 'undefined',
      'scopeModePromptTextForAnswer must not exist: user-authored mode prompts compose without topic gating');

    // 'Do not reveal the villain yet. Secret chapel password is DUSK.' is
    // exactly the text the retired classifier tagged "sensitive". With no
    // content gate left, campaign-secret instructions reach DM answers because
    // the dm_advice plan REQUIRES the user_prompt layer...
    const dmPlan = planner.planAnswer({
      question: 'The players found the chapel door and seem stuck. What should I do?',
      source: 'what_to_answer',
      activeMode: dmActiveModeInfo,
    });
    assert.equal(dmPlan.answerType, 'dm_advice_answer');
    assert.ok(dmPlan.requiredContextLayers.includes('user_prompt'),
      'dm_advice_answer must require user_prompt so mode instructions (secrets included) compose');
    assert.ok(!dmPlan.forbiddenContextLayers.includes('user_prompt'),
      'dm_advice_answer must not forbid user_prompt');

    // ...while route-level leak invariants are untouched: an explicit coding
    // question — even inside a DM mode — still forbids user_prompt + documents
    // (plan's own contract; ModeProfiles W1-6).
    const codingPlan = planner.planAnswer({
      question: 'write a SQL query to find duplicate emails',
      source: 'what_to_answer',
      speakerPerspective: 'interviewer',
      activeMode: dmActiveModeInfo,
    });
    assert.ok(['coding_question_answer', 'dsa_question_answer'].includes(codingPlan.answerType),
      `expected a coding answer type, got ${codingPlan.answerType}`);
    assert.ok(codingPlan.forbiddenContextLayers.includes('user_prompt'));
    assert.ok(codingPlan.forbiddenContextLayers.includes('documents'));
  });

  test('context router exposes a dm_advice answer contract', () => {
    const decision = router.routeContext({
      userQuery: 'What should happen when they open the crypt?',
      source: 'what_to_answer',
      mode: 'dnd-dm-helper',
      activeModeInfo: dmActiveModeInfo,
    });
    assert.equal(decision.answerType, 'dm_advice_answer');
    assert.equal(decision.answerContract, 'dm_advice');
  });

  test('mode fallback honors saved routing profile before compatibility template table', () => {
    const answerType = modeProfiles.applyModeFallback('unknown_answer', true, 'manual_input', {
      id: 'mode_custom_dm',
      templateType: 'sales',
      modeKind: 'custom',
      name: 'Custom DM mode',
      isCustom: true,
      routingProfile: {
        fallbackLiveAnswerType: 'dm_advice_answer',
        fallbackManualAnswerType: 'dm_advice_answer',
      },
    });
    assert.equal(answerType, 'dm_advice_answer');
  });
});
