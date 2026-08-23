// electron/llm/__tests__/OllamaMandatoryContextFitter.test.mjs
//
// Round-7 finding (Major): the Ollama final fitter (streamWithOllama) trimmed
// the ALREADY-ASSEMBLED prompt oldest-lines-first until it fit the model's
// context budget. Mode prompts and pinned documents assemble BEFORE the
// transcript, so against 8K/16K Ollama windows the fitter deleted or cut them
// MID-XML — violating the plan contract "pinned documents are never
// truncated; fail visibly before provider dispatch".
//
// Post-fix contract under test:
//   (a) pinned doc + large transcript over budget → the transcript (a
//       shrinkable layer) shrinks; the pinned block stays BYTE-IDENTICAL and
//       complete (never cut mid-XML).
//   (b) mandatory-only content (pinned docs / mode prompt blocks) exceeding
//       the budget → a typed, diagnosable error is THROWN (no silent
//       truncation, no provider dispatch); the message identifies the
//       oversized mandatory content.
//   (c) content within budget flows through byte-identical (control).
//   (d) the non-streaming callOllama boundary applies the same guard.
//
// Behavioral: drives the REAL LLMHelper.streamWithOllama / callOllama from an
// isolated tsc-emitted tree and captures the exact /api/chat request body via
// a global fetch stub — the provider wire payload is what gets asserted.
//
// Model budget math: ollamaModel 'llama3' resolves to maxContextTokens 8000
// (modelCapabilities family table) — user content budget ≈ 6000 tokens
// (~24k chars) after the 2000-token output reserve and the tiny test system
// prompt.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/llm/__tests__/OllamaMandatoryContextFitter.test.mjs

import { test, describe, after, beforeEach } from 'node:test';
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

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-fit-dist-'));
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

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-fit-userdata-'));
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

const { LLMHelper } = require(path.resolve(distDir, 'electron/LLMHelper.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

const priorFetch = globalThis.fetch;
let fetchCalls = [];

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = async (_url, options) => {
    fetchCalls.push(JSON.parse(options.body));
    // Streaming shape (body async-iterable) + non-streaming shape (json()).
    return {
      ok: true,
      status: 200,
      body: (async function* () { /* immediate done — zero streamed chunks */ })(),
      json: async () => ({ message: { content: 'OLLAMA_OK' } }),
      text: async () => '',
    };
  };
});

after(() => {
  globalThis.fetch = priorFetch;
});

// 'llama3' → 8K native context (family table), tier local-small.
function makeHelper() {
  const helper = new LLMHelper(undefined, false);
  helper.ollamaModel = 'llama3';
  helper.ollamaUrl = 'http://127.0.0.1:9'; // unreachable — the fetch stub intercepts first
  return helper;
}

async function drain(gen) {
  let out = '';
  for await (const chunk of gen) out += chunk;
  return out;
}

const PINNED_BLOCK = [
  '<active_mode_pinned_documents>',
  '  <document>',
  'PINNED_START_SENTINEL',
  'P'.repeat(12000),
  'PINNED_END_SENTINEL',
  '  </document>',
  '</active_mode_pinned_documents>',
].join('\n');

describe('Ollama final fitter never truncates mandatory mode material', () => {
  test('(a) pinned doc + oversized transcript: transcript shrinks, pinned block stays byte-identical and complete', async () => {
    const helper = makeHelper();
    const transcript = [
      '<live_transcript trust_level="untrusted">',
      ...Array.from({ length: 60 }, (_, i) => `[INTERVIEWER]: turn ${i} ${'x'.repeat(400)}`),
      '</live_transcript>',
    ].join('\n');
    const message = `${PINNED_BLOCK}\n\n${transcript}`;

    await drain(helper.streamWithOllama(message, undefined, 'SYS'));

    assert.equal(fetchCalls.length, 1, 'exactly one Ollama dispatch');
    const sent = fetchCalls[0].messages[1].content;
    assert.ok(sent.includes(PINNED_BLOCK), 'the pinned documents block must reach the provider byte-identical and complete — never cut mid-XML');
    assert.ok(sent.includes('</live_transcript>'), 'the transcript block tail survives (newest turns kept)');
    assert.ok(!sent.includes('[INTERVIEWER]: turn 0 '), 'oldest transcript lines are what shrink');
    const sysTokens = Math.ceil('SYS'.length / 4);
    const userTokens = Math.ceil(sent.length / 4);
    assert.ok(sysTokens + userTokens + 2000 <= 8000, `fitted payload must respect the llama3 8K window (got sys+user+2000 = ${sysTokens + userTokens + 2000})`);
  });

  test('(b1) mandatory-only content over budget (pinned documents): visible typed failure, NO silent truncation, NO dispatch', async () => {
    const helper = makeHelper();
    const oversizedPinned = [
      '<active_mode_pinned_documents>',
      '  <document>',
      'OVERSIZED_PINNED_SENTINEL',
      'Q'.repeat(26000), // ~6500 tokens — alone exceeds the ~6000-token user content budget
      '  </document>',
      '</active_mode_pinned_documents>',
    ].join('\n');

    await assert.rejects(
      () => drain(helper.streamWithOllama(oversizedPinned, undefined, 'SYS')),
      (err) => /pinned_document_budget_exceeded/.test(String(err?.message))
        && /active_mode_pinned_documents/.test(String(err?.message)),
      'mandatory-only overflow must FAIL VISIBLY with a typed error identifying the oversized mandatory content',
    );
    assert.equal(fetchCalls.length, 0, 'a mandatory-budget failure must abort BEFORE provider dispatch');
  });

  test('(b2) mandatory-only content over budget (mode user prompt block): visible typed failure identifying the mode prompt cause', async () => {
    const helper = makeHelper();
    const oversizedPrompt = [
      '<active_mode_user_prompt>',
      '  <text>',
      'MODE_PROMPT_SENTINEL',
      'M'.repeat(26000), // ~6500 tokens of mandatory mode prompt material
      '  </text>',
      '</active_mode_user_prompt>',
    ].join('\n');

    await assert.rejects(
      () => drain(helper.streamWithOllama(oversizedPrompt, undefined, 'SYS')),
      (err) => /pinned_document_budget_exceeded/.test(String(err?.message))
        && /active_mode_user_prompt/.test(String(err?.message)),
      'mode prompt blocks are mandatory too — overflow must name the oversized layer',
    );
    assert.equal(fetchCalls.length, 0);
  });

  test('(c) control: content within budget flows through byte-identical', async () => {
    const helper = makeHelper();
    const message = `${PINNED_BLOCK.slice(0, 200)}\n\n<live_transcript>SMALL_TRANSCRIPT_SENTINEL</live_transcript>`;
    await drain(helper.streamWithOllama(message, undefined, 'SYS'));

    assert.equal(fetchCalls.length, 1);
    const sent = fetchCalls[0].messages[1].content;
    assert.equal(sent, message, 'in-budget payloads must never be rewritten by the fitter');
  });

  test('(d) callOllama applies the same mandatory-content guard (non-streaming boundary)', async () => {
    const helper = makeHelper();
    const oversizedPinned = [
      '<active_mode_pinned_documents>',
      'OVERSIZED_PINNED_SENTINEL',
      'Q'.repeat(26000),
      '</active_mode_pinned_documents>',
    ].join('\n');

    await assert.rejects(
      () => helper.callOllama(oversizedPinned, undefined, 'SYS'),
      /pinned_document_budget_exceeded/,
    );
    assert.equal(fetchCalls.length, 0, 'the typed failure surfaces before the wire, never masked as a connectivity error');
  });
});

// ── Round 8 (Major): the fitter must know the packet's trust/priority structure.
// Gaps were all equally disposable and drained first-found → the FIRST gap of a
// production packet (the developer-policy <answer_contract> routing/grounding/
// voice/shape block) was deleted before the transcript, and near-limit cases
// drained <live_transcript> AND the manual `USER QUESTION:` tail completely,
// dispatching mode material with neither the answer contract nor the question.
describe('Ollama fitter protects developer-policy blocks and the question being answered', () => {
  const INTENT_SHAPE_BLOCK = [
    '<intent_and_shape>',
    'DETECTED INTENT: coding',
    'INTENT_SHAPE_SENTINEL',
    '</intent_and_shape>',
  ].join('\n');
  const CONTRACT_BLOCK = [
    '<answer_contract>',
    'answerType: coding_question_answer',
    'VOICE: CONTRACT_VOICE_SENTINEL',
    'GROUNDING: CONTRACT_GROUNDING_SENTINEL',
    '</answer_contract>',
  ].join('\n');
  const MODE_PROMPT_BLOCK = [
    '<active_mode_system_prompt>',
    '  <text>MODE_PROMPT_R8_SENTINEL</text>',
    '</active_mode_system_prompt>',
  ].join('\n');
  const QUESTION_BLOCK = 'USER QUESTION:\nWhat is the time complexity of quicksort? QUESTION_SENTINEL';

  test('(r8-a) contract + question + oversized transcript: developer-policy blocks and the USER QUESTION survive byte-identical, the transcript shrinks', async () => {
    const helper = makeHelper();
    const transcript = [
      '<live_transcript trust_level="untrusted">',
      ...Array.from({ length: 60 }, (_, i) => `[INTERVIEWER]: turn ${i} ${'x'.repeat(400)}`),
      '</live_transcript>',
    ].join('\n');
    const message = [INTENT_SHAPE_BLOCK, CONTRACT_BLOCK, MODE_PROMPT_BLOCK, transcript, QUESTION_BLOCK].join('\n\n');

    await drain(helper.streamWithOllama(message, undefined, 'SYS'));

    assert.equal(fetchCalls.length, 1, 'exactly one Ollama dispatch');
    const sent = fetchCalls[0].messages[1].content;
    assert.ok(sent.includes(INTENT_SHAPE_BLOCK), 'the developer-policy intent_and_shape block must survive byte-identical');
    assert.ok(sent.includes(CONTRACT_BLOCK), 'the developer-policy answer_contract block (routing/grounding/voice) must survive byte-identical — it must never shrink before the transcript');
    assert.ok(sent.includes(MODE_PROMPT_BLOCK), 'mode prompt stays byte-identical (round-7 contract)');
    assert.ok(sent.includes(QUESTION_BLOCK), 'the question being answered must survive byte-identical — a request must never dispatch with mode material but no question');
    assert.ok(!sent.includes('[INTERVIEWER]: turn 0 '), 'the transcript is the genuinely shrinkable layer');
    const sysTokens = Math.ceil('SYS'.length / 4);
    const userTokens = Math.ceil(sent.length / 4);
    assert.ok(sysTokens + userTokens + 2000 <= 8000, `fitted payload must respect the llama3 8K window (got sys+user+2000 = ${sysTokens + userTokens + 2000})`);
  });

  test('(r8-b) transcript fully removed and STILL over budget: typed fail-visible error naming the protected layer, NO dispatch', async () => {
    const helper = makeHelper();
    const oversizedContract = [
      '<answer_contract>',
      'answerType: coding_question_answer',
      'OVERSIZED_CONTRACT_SENTINEL',
      'C'.repeat(26000), // ~6500 tokens of protected developer-policy material — alone over the ~6000-token user budget
      '</answer_contract>',
    ].join('\n');
    const transcript = '<live_transcript trust_level="untrusted">\n[INTERVIEWER]: short turn\n</live_transcript>';
    const message = [oversizedContract, transcript, QUESTION_BLOCK].join('\n\n');

    await assert.rejects(
      () => drain(helper.streamWithOllama(message, undefined, 'SYS')),
      (err) => /pinned_document_budget_exceeded/.test(String(err?.message))
        && /answer_contract/.test(String(err?.message)),
      'with all shrinkable layers drained, protected-content overflow must FAIL VISIBLY and name the oversized protected layer',
    );
    assert.equal(fetchCalls.length, 0, 'a protected-budget failure aborts BEFORE provider dispatch — never ships a packet drained down to mode material');
  });
});
