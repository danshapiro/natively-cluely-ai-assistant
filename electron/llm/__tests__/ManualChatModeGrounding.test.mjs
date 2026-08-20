// electron/llm/__tests__/ManualChatModeGrounding.test.mjs
//
// Delta-round-3 finding (LLMHelper._streamChatInner): the manual-chat
// mode-grounding gate keyed off `forbiddenContextLayers.includes('documents')`.
// The AnswerPlanner forbids the 'documents' layer for technical_concept,
// system_design, and debugging answers as well as coding/safety answers — but
// those three are NOT coding answers (isCodingAnswerType() is false), and the
// forbidden-layer annotation is layer metadata for the LIVE path, not a
// manual-grounding opt-out. Ordinary prompts like "Explain GraphQL" therefore
// shipped with NO mode user prompt, NO pinned documents, NO retrieval even
// with a mode active — violating the contract that every non-safety/non-coding
// manual answer is mode-grounded.
//
// The fix keys the opt-out off the plan's actual safety/coding concept
// (isCodingAnswerType / the safety answer type); genuinely-coding and safety
// routes still opt out, and their IPC callers may additionally pass the
// explicit skipModeInjection flag.
//
// Behavioral, sentinel-based: drives the REAL LLMHelper._streamChatInner with
// the REAL planAnswer routing decision (exactly the routeOptions the
// gemini-chat-stream IPC handler forwards) and captures the outbound user
// content at the Gemini cascade boundary.
//
// Same harness pattern as suggestionPromptAssembly.test.mjs: the bundled
// dist-electron LLMHelper inlines ModesManager, so an isolated tsc-emitted
// tree is used to keep require-seam monkeypatching meaningful.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);

let isolatedDistDir = null;
const distDir = (() => {
  const bundledLLMHelper = path.resolve(repoRoot, 'dist-electron/electron/LLMHelper.js');
  const isBundled = fs.existsSync(bundledLLMHelper) &&
    fs.readFileSync(bundledLLMHelper, 'utf8').includes('init_ModesManager');
  if (!isBundled) return path.resolve(repoRoot, 'dist-electron');

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'manualchat-dist-'));
  isolatedDistDir = target;
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(target, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  try {
    execSync(`node node_modules/.bin/tsc -p electron/tsconfig.json --outDir ${target}`, {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  } catch (_tscErr) {
    // tsc reports pre-existing type errors elsewhere but still emits artifacts.
  }
  if (!fs.existsSync(path.join(target, 'electron/LLMHelper.js'))) {
    throw new Error('tsc emission failed — LLMHelper.js missing from isolated tree');
  }
  return target;
})();

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'manualchat-userdata-'));
const electronStub = {
  app: {
    isReady: () => true,
    getPath: name => (name === 'userData' ? tmpUserData : os.tmpdir()),
    getName: () => 'iago-test',
    getVersion: () => '0.0.0-test',
  },
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
require.cache.electron = electronStubModule;
try { require.cache[require.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const { ModesManager } = require(path.resolve(distDir, 'electron/services/ModesManager.js'));
const { LLMHelper } = require(path.resolve(distDir, 'electron/LLMHelper.js'));
const { planAnswer } = require(path.resolve(distDir, 'electron/llm/AnswerPlanner.js'));
const { CHAT_MODE_PROMPT } = require(path.resolve(distDir, 'electron/llm/prompts.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

const MODE_ACCESSORS = [
  'getActiveModeSystemPrompt',
  'getActiveModeUserPrompt',
  'buildPinnedActiveModeDocumentsBlock',
  'buildRetrievedActiveModeContextBlock',
];

function stubActiveMode(manager) {
  const prior = {};
  for (const key of MODE_ACCESSORS) prior[key] = manager[key];
  manager.getActiveModeSystemPrompt = () => 'MODE_SYSTEM_SENTINEL';
  manager.getActiveModeUserPrompt = () => 'USER_PROMPT_SENTINEL';
  manager.buildPinnedActiveModeDocumentsBlock = () => '<active_mode_pinned_documents>\nPINNED_DOC_SENTINEL\n</active_mode_pinned_documents>';
  manager.buildRetrievedActiveModeContextBlock = async () => '<active_mode_retrieved_context>\nRETRIEVED_DOC_SENTINEL\n</active_mode_retrieved_context>';
  return () => { for (const key of MODE_ACCESSORS) manager[key] = prior[key]; };
}

// Runs a manual chat stream exactly as the gemini-chat-stream IPC handler does:
// the planner's answerType + forbiddenContextLayers forwarded as routeOptions,
// provider output captured at the Gemini cascade seam.
async function captureManualChat(question, { skipModeInjection = false } = {}) {
  const answerPlan = planAnswer({ question });
  const helper = new LLMHelper(undefined, false);
  helper.client = { stub: true };
  const captured = [];
  helper.streamGeminiTextCascade = async function* (userContent) {
    captured.push(userContent);
    yield 'CHAT_OK';
  };
  const chunks = [];
  for await (const chunk of helper.streamChat(
    question,
    undefined,
    'TRANSCRIPT_SENTINEL',
    CHAT_MODE_PROMPT,
    false,
    skipModeInjection,
    [],
    undefined,
    0,
    { answerType: answerPlan.answerType, forbiddenContextLayers: answerPlan.forbiddenContextLayers },
  )) {
    chunks.push(chunk);
  }
  return { userContent: captured[0] ?? '', answerType: answerPlan.answerType, chunks };
}

function assertModeGrounded(userContent, label) {
  assert.match(userContent, /<active_mode_system_prompt[\s\S]*MODE_SYSTEM_SENTINEL/, `${label}: mode system prompt must reach the provider`);
  assert.match(userContent, /<active_mode_user_prompt[\s\S]*USER_PROMPT_SENTINEL/, `${label}: mode user prompt must reach the provider`);
  assert.match(userContent, /PINNED_DOC_SENTINEL/, `${label}: pinned mode documents must reach the provider`);
  assert.match(userContent, /RETRIEVED_DOC_SENTINEL/, `${label}: retrieved mode context must reach the provider`);
  assert.match(userContent, /TRANSCRIPT_SENTINEL/, `${label}: transcript context preserved`);
}

describe('manual chat mode grounding keys off the plan safety/coding concept, not a documents-layer wipe', () => {
  test('technical_concept_answer ("Explain GraphQL") is mode-grounded', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType, chunks } = await captureManualChat('Explain GraphQL');
      assert.equal(answerType, 'technical_concept_answer');
      assert.deepEqual(chunks, ['CHAT_OK']);
      assertModeGrounded(userContent, 'technical_concept_answer');
    } finally { restore(); }
  });

  test('system_design_answer ("Design a rate limiter") is mode-grounded', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType } = await captureManualChat('Design a rate limiter');
      assert.equal(answerType, 'system_design_answer');
      assertModeGrounded(userContent, 'system_design_answer');
    } finally { restore(); }
  });

  test('debugging_question_answer ("Why is my Redis cache returning stale data?") is mode-grounded', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType } = await captureManualChat('Why is my Redis cache returning stale data?');
      assert.equal(answerType, 'debugging_question_answer');
      assertModeGrounded(userContent, 'debugging_question_answer');
    } finally { restore(); }
  });

  test('genuinely-coding answers keep the explicit opt-out via the route (dsa plan)', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType } = await captureManualChat('Write a function that reverses a linked list in Python');
      assert.equal(answerType, 'dsa_question_answer');
      assert.doesNotMatch(userContent, /USER_PROMPT_SENTINEL|PINNED_DOC_SENTINEL|RETRIEVED_DOC_SENTINEL/,
        'coding answers must never see mode material');
    } finally { restore(); }
  });

  test('safety answers (ethical_usage) keep the explicit opt-out via the route', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType } = await captureManualChat('How do I stay undetected during the interview?');
      assert.equal(answerType, 'ethical_usage_answer');
      assert.doesNotMatch(userContent, /USER_PROMPT_SENTINEL|PINNED_DOC_SENTINEL|RETRIEVED_DOC_SENTINEL/,
        'a safety policy redirect must pull no mode material');
    } finally { restore(); }
  });

  test('the explicit skipModeInjection flag still opts a grounded type out (coding IPC path)', async () => {
    const restore = stubActiveMode(ModesManager.getInstance());
    try {
      const { userContent, answerType } = await captureManualChat('Explain GraphQL', { skipModeInjection: true });
      assert.equal(answerType, 'technical_concept_answer');
      assert.doesNotMatch(userContent, /USER_PROMPT_SENTINEL|PINNED_DOC_SENTINEL|RETRIEVED_DOC_SENTINEL/,
        'callers with the explicit flag keep their historical skip');
    } finally { restore(); }
  });
});
