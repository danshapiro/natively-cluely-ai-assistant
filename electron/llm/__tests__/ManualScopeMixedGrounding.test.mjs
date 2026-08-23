// electron/llm/__tests__/ManualScopeMixedGrounding.test.mjs
//
// Delta-round-5 finding (LLMHelper._streamChatInner): manual grounding combines
// mode prompts + pinned/retrieved documents + transcript into one `context`,
// then cleared that ENTIRE value when ANY ONE of the
// documents/transcript/prior-responses/summary scopes was denied with Ollama
// unavailable — disabling Documents silently stripped the allowed mode prompts
// and transcript; disabling Transcripts silently stripped the allowed prompts
// and documents. The cloud answer shipped silently ungrounded, contradicting
// the independent additive-scope controls and the
// every-eligible-manual-answer-grounded contract.
//
// Behavioral, sentinel-based (same harness pattern as
// ManualChatModeGrounding.test.mjs): drives the REAL LLMHelper._streamChatInner
// from an isolated tsc-emitted tree (the bundled dist copy inlines ModesManager,
// which would make require-seam patching meaningless), stubs the active-mode
// readers on the real ModesManager singleton, sets the REAL SettingsManager
// providerDataScopes policy, and captures the outbound user content at the
// Gemini cascade seam.
//
// Pre-fix (red): documents-denied drops the transcript + mode prompts with the
// documents; transcript-denied drops the mode prompts + documents with the
// transcript.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/llm/__tests__/ManualScopeMixedGrounding.test.mjs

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

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemix-dist-'));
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

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemix-userdata-'));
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
const { SettingsManager } = require(path.resolve(distDir, 'electron/services/SettingsManager.js'));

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

function setScopePolicy(policy) {
  const sm = SettingsManager.getInstance();
  const prior = sm.get('providerDataScopes');
  sm.set('providerDataScopes', policy);
  return () => { sm.set('providerDataScopes', prior ?? {}); };
}

// Runs a manual chat stream exactly as the gemini-chat-stream IPC handler does
// and captures the outbound user content at the Gemini cascade boundary.
// chatContext default is production-shaped (SessionTracker.formatContextItems
// `[ME]:` turn label): transcript marker recognition is anchored to structural
// forms — a bare sentinel word is NOT transcript-classified (round-10).
async function captureManualChat(question, chatContext = '[ME]: TRANSCRIPT_SENTINEL') {
  const answerPlan = planAnswer({ question });
  const helper = new LLMHelper(undefined, false); // Ollama unavailable → the omission path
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
    chatContext,
    CHAT_MODE_PROMPT,
    false,
    false,
    [],
    undefined,
    0,
    { answerType: answerPlan.answerType, forbiddenContextLayers: answerPlan.forbiddenContextLayers },
  )) {
    chunks.push(chunk);
  }
  return { userContent: captured[0] ?? '', answerType: answerPlan.answerType, chunks };
}

describe('manual grounding drops ONLY the denied scope layers (additive scope controls)', () => {
  test('documents denied + transcript allowed: mode prompts + transcript reach the provider, documents do not', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({ documents: false });
    try {
      const { userContent, answerType, chunks } = await captureManualChat('Explain GraphQL');
      assert.equal(answerType, 'technical_concept_answer');
      assert.deepEqual(chunks, ['CHAT_OK']);
      assert.match(userContent, /MODE_SYSTEM_SENTINEL/, 'mode system prompt is mode content — never dropped by a data-scope control');
      assert.match(userContent, /USER_PROMPT_SENTINEL/, 'mode user prompt must survive a documents-only denial (every eligible manual answer stays mode-grounded)');
      assert.match(userContent, /TRANSCRIPT_SENTINEL/, 'allowed transcript layer must survive a documents-only denial');
      assert.doesNotMatch(userContent, /PINNED_DOC_SENTINEL/, 'denied pinned documents must not reach the cloud');
      assert.doesNotMatch(userContent, /RETRIEVED_DOC_SENTINEL/, 'denied retrieved documents must not reach the cloud');
    } finally { restoreMode(); restorePolicy(); }
  });

  test('transcript denied + documents allowed: mode prompts + documents reach the provider, transcript does not', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({ transcript: false });
    try {
      const { userContent, answerType } = await captureManualChat('Explain GraphQL');
      assert.equal(answerType, 'technical_concept_answer');
      assert.match(userContent, /MODE_SYSTEM_SENTINEL/, 'mode system prompt is mode content — never dropped by a data-scope control');
      assert.match(userContent, /USER_PROMPT_SENTINEL/, 'mode user prompt must survive a transcript-only denial');
      assert.match(userContent, /PINNED_DOC_SENTINEL/, 'allowed pinned documents must survive a transcript-only denial');
      assert.match(userContent, /RETRIEVED_DOC_SENTINEL/, 'allowed retrieved documents must survive a transcript-only denial');
      assert.doesNotMatch(userContent, /TRANSCRIPT_SENTINEL/, 'denied transcript layer must not reach the cloud');
    } finally { restoreMode(); restorePolicy(); }
  });

  test('all scopes allowed (control): every layer reaches the provider', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({});
    try {
      const { userContent } = await captureManualChat('Explain GraphQL');
      assert.match(userContent, /USER_PROMPT_SENTINEL/);
      assert.match(userContent, /PINNED_DOC_SENTINEL/);
      assert.match(userContent, /RETRIEVED_DOC_SENTINEL/);
      assert.match(userContent, /TRANSCRIPT_SENTINEL/);
    } finally { restoreMode(); restorePolicy(); }
  });

  test('documents AND transcript denied: only mode content (prompts) reaches the provider', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({ documents: false, transcript: false });
    try {
      const { userContent } = await captureManualChat('Explain GraphQL');
      assert.match(userContent, /MODE_SYSTEM_SENTINEL/, 'mode prompts have no scope toggle — they are the grounding contract minimum');
      assert.match(userContent, /USER_PROMPT_SENTINEL/);
      assert.doesNotMatch(userContent, /PINNED_DOC_SENTINEL/);
      assert.doesNotMatch(userContent, /RETRIEVED_DOC_SENTINEL/);
      assert.doesNotMatch(userContent, /TRANSCRIPT_SENTINEL/);
    } finally { restoreMode(); restorePolicy(); }
  });

  // Production transcript shape (SessionTracker.formatContextItems →
  // getFormattedContext / getFormattedContextWithInterim — the exact string the
  // phone chat path at ipcHandlers forwards with an empty explicit-scope
  // array). Marker recognition is the ONLY enforcement on that path.
  const PRODUCTION_CONTEXT = [
    '[INTERVIEWER]: What excites you about INTERVIEWER_SENTINEL?',
    '[ME]: My ME_SENTINEL latency work.',
    '[ASSISTANT (PREVIOUS SUGGESTION)]: Mention the PRIOR_SENTINEL KV cache rewrite.',
  ].join('\n');

  test('transcript denied: production [INTERVIEWER]/[ME] lines are dropped, prior-suggestion + mode prompts survive', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({ transcript: false });
    try {
      const { userContent } = await captureManualChat('Explain GraphQL', PRODUCTION_CONTEXT);
      assert.doesNotMatch(userContent, /INTERVIEWER_SENTINEL/, 'denied transcript layer: interviewer turns must not reach the cloud');
      assert.doesNotMatch(userContent, /ME_SENTINEL/, 'denied transcript layer: user turns must not reach the cloud');
      assert.match(userContent, /PRIOR_SENTINEL/, 'allowed prior-suggestion layer must survive a transcript-only denial');
      assert.match(userContent, /USER_PROMPT_SENTINEL/, 'mode prompts must survive a transcript-only denial');
      assert.match(userContent, /PINNED_DOC_SENTINEL/, 'allowed documents layer must survive a transcript-only denial');
    } finally { restoreMode(); restorePolicy(); }
  });

  test('prior_assistant_responses denied: production prior-suggestion lines dropped, transcript + mode prompts survive', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({ prior_assistant_responses: false });
    try {
      const { userContent } = await captureManualChat('Explain GraphQL', PRODUCTION_CONTEXT);
      assert.doesNotMatch(userContent, /PRIOR_SENTINEL/, 'denied prior-suggestion layer must not reach the cloud');
      assert.match(userContent, /INTERVIEWER_SENTINEL/, 'allowed transcript layer must survive a prior-responses-only denial');
      assert.match(userContent, /ME_SENTINEL/, 'allowed transcript layer must survive a prior-responses-only denial');
      assert.match(userContent, /USER_PROMPT_SENTINEL/, 'mode prompts must survive a prior-responses-only denial');
    } finally { restoreMode(); restorePolicy(); }
  });

  test('production context, all scopes allowed (control): every production layer reaches the provider', async () => {
    const restoreMode = stubActiveMode(ModesManager.getInstance());
    const restorePolicy = setScopePolicy({});
    try {
      const { userContent } = await captureManualChat('Explain GraphQL', PRODUCTION_CONTEXT);
      assert.match(userContent, /INTERVIEWER_SENTINEL/);
      assert.match(userContent, /ME_SENTINEL/);
      assert.match(userContent, /PRIOR_SENTINEL/);
      assert.match(userContent, /USER_PROMPT_SENTINEL/);
    } finally { restoreMode(); restorePolicy(); }
  });
});
