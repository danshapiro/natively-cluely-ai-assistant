import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const plannerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/AnswerPlanner.js');
const classifierPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/customContextClassifier.js');
const routerPath = path.resolve(__dirname, '../../../dist-electron/electron/intelligence/ContextRouter.js');
const modeProfilesPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/modeProfiles.js');

const planner = await import(pathToFileURL(plannerPath).href);
const classifier = await import(pathToFileURL(classifierPath).href);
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
  test('ambiguous DM mode advice routes to dm_advice_answer with campaign context and no profile/JD layers', () => {
    const plan = planner.planAnswer({
      question: 'The players found the chapel door and seem stuck. What should I do?',
      source: 'what_to_answer',
      activeMode: dmActiveModeInfo,
    });

    assert.equal(plan.answerType, 'dm_advice_answer');
    assert.ok(plan.requiredContextLayers.includes('live_transcript'));
    assert.ok(plan.requiredContextLayers.includes('custom_context'));
    assert.ok(plan.requiredContextLayers.includes('reference_files'));
    assert.ok(plan.requiredContextLayers.includes('active_mode'));
    assert.ok(plan.forbiddenContextLayers.includes('resume'));
    assert.ok(plan.forbiddenContextLayers.includes('jd'));
    assert.ok(plan.forbiddenContextLayers.includes('negotiation'));
    assert.match(plan.responseTemplate, /Dungeon Master/);
  });

  test('DM advice may include campaign-secret custom context while coding remains forbidden', () => {
    const classified = classifier.classifyCustomContext('Do not reveal the villain yet. Secret chapel password is DUSK.');
    const dm = classifier.selectCustomContextForAnswer(classified, 'dm_advice_answer');
    const coding = classifier.selectCustomContextForAnswer(classified, 'coding_question_answer');

    assert.equal(dm.included.length, 1);
    assert.match(dm.included[0].text, /villain/);
    assert.equal(coding.included.length, 0);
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
