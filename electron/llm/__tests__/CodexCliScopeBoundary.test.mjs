// electron/llm/__tests__/CodexCliScopeBoundary.test.mjs
//
// Round-7 finding (CRITICAL): transcript denial bypassed on the Codex CLI
// What-to-Answer path. WhatToAnswerLLM passes the ENTIRE assembled packet —
// including <live_transcript> — as the primary `message` (context is
// undefined). The denied-scope rebuild in LLMHelper._streamChatInner rebuilt
// only `context`, leaving message-carried denied layers untouched, and BOTH
// Codex dispatches (fast-mode + selected-model) ride streamWithCodexCli,
// which — unlike every other provider boundary (groq/openai/claude/gemini/
// deepseek/litellm/curl/custom) — had NO final assertOutboundScopes guard.
// With providerDataScopes.transcript=false + Codex (or fast-mode) + no
// reachable Ollama, the denied live transcript went to the cloud.
//
// Post-fix contract under test:
//   1. Denied message-carried layers are excised before dispatch — what the
//      Codex CLI transport receives contains no transcript material, while
//      allowed layers (mode prompts, dynamic-action instructions) survive.
//      Drives the REAL WhatToAnswerLLM → REAL LLMHelper._streamChatInner →
//      fast-mode Codex dispatch, captured at the CodexCliService.stream seam.
//   2. Hard guard at the Codex boundary itself: streamWithCodexCli and
//      generateWithCodexCli throw ProviderScopeError when a denied layer
//      remains in the outbound payload (defense for future call shapes).
//   3. Local escape preserved: transcript denied + Ollama SELECTED and
//      reachable routes the full payload locally — no throw, no cloud send.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/llm/__tests__/CodexCliScopeBoundary.test.mjs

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

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-scope-dist-'));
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

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-scope-userdata-'));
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
const { WhatToAnswerLLM } = require(path.resolve(distDir, 'electron/llm/WhatToAnswerLLM.js'));
const { SettingsManager } = require(path.resolve(distDir, 'electron/services/SettingsManager.js'));
const { CodexCliService } = require(path.resolve(distDir, 'electron/services/CodexCliService.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

function setScopePolicy(policy) {
  const sm = SettingsManager.getInstance();
  const prior = sm.get('providerDataScopes');
  sm.set('providerDataScopes', policy);
  return () => { sm.set('providerDataScopes', prior ?? {}); };
}

// Stubs the CodexCliService transport seam; returns the captured run options.
function stubCodexTransport() {
  const priorStream = CodexCliService.stream;
  const priorRun = CodexCliService.run;
  const captured = { stream: [], run: [] };
  CodexCliService.stream = async function* (_path, options) {
    captured.stream.push(options);
    yield 'CODEX_OK';
  };
  CodexCliService.run = async (_path, options) => {
    captured.run.push(options);
    return 'CODEX_OK';
  };
  return {
    captured,
    restore() {
      CodexCliService.stream = priorStream;
      CodexCliService.run = priorRun;
    },
  };
}

function makeCodexHelper({ fastMode }) {
  const helper = new LLMHelper(undefined, false); // Ollama NOT selected → no local escape
  helper.setCodexCliConfig({ enabled: true, model: 'gpt-5.3-codex', fastModel: 'gpt-5.3-codex-spark', path: 'codex' });
  if (fastMode) {
    helper.setGroqFastTextMode(true);
  } else {
    helper.currentModelId = 'codex-cli:gpt-5.3-codex';
  }
  return helper;
}

function makeModesManager() {
  return {
    getActiveModeSystemPrompt: () => '',
    getActiveModeUserPrompt: () => 'Answer with USER_PROMPT_SENTINEL focus.',
    buildPinnedActiveModeDocumentsBlock: () =>
      '<active_mode_pinned_documents>\nPINNED_DOC_SENTINEL\n</active_mode_pinned_documents>',
    buildRetrievedActiveModeContextBlock: async () => '',
  };
}

async function drain(gen) {
  let out = '';
  for await (const chunk of gen) out += chunk;
  return out;
}

describe('Codex CLI scope boundary — denied layers never reach the transport', () => {
  test('transcript denied + Codex fast-mode + no Ollama: the transport receives no transcript material; allowed layers survive (WTA packet rides `message`)', async () => {
    const restore = setScopePolicy({ transcript: false });
    const transport = stubCodexTransport();
    try {
      const helper = makeCodexHelper({ fastMode: true });
      const answerer = new WhatToAnswerLLM(helper, makeModesManager());
      const out = await drain(answerer.generateStream(
        '[INTERVIEWER]: Walk me through TRANSCRIPT_SENTINEL latency work.',
        undefined, // temporalContext
        undefined, // intentResult
        undefined, // imagePaths
        undefined, // screenContext
        'Offer ACTION_SENTINEL guidance.', // promptInstruction (dynamic action)
      ));

      assert.equal(out, 'CODEX_OK', 'the stream still answers via fast-mode Codex');
      assert.equal(transport.captured.stream.length, 1, 'exactly one Codex CLI dispatch');
      const prompt = transport.captured.stream[0].prompt;
      assert.doesNotMatch(prompt, /TRANSCRIPT_SENTINEL/, 'denied live transcript must not reach the Codex CLI transport');
      assert.doesNotMatch(prompt, /<live_transcript[\s>]/i, 'the denied <live_transcript> block must be excised from the message-carried packet');
      assert.match(prompt, /USER_PROMPT_SENTINEL/, 'allowed mode user prompt must survive a transcript-only denial');
      assert.match(prompt, /PINNED_DOC_SENTINEL/, 'allowed pinned documents must survive a transcript-only denial');
      assert.match(prompt, /ACTION_SENTINEL/, 'allowed dynamic-action instruction must survive a transcript-only denial');
    } finally { transport.restore(); restore(); }
  });

  test('transcript denied + Codex selected model (non-fast dispatch): transport receives no transcript material', async () => {
    const restore = setScopePolicy({ transcript: false });
    const transport = stubCodexTransport();
    try {
      const helper = makeCodexHelper({ fastMode: false });
      const answerer = new WhatToAnswerLLM(helper, makeModesManager());
      const out = await drain(answerer.generateStream('[INTERVIEWER]: TRANSCRIPT_SENTINEL follow-up?'));

      assert.equal(out, 'CODEX_OK');
      assert.equal(transport.captured.stream.length, 1, 'exactly one Codex CLI dispatch');
      const prompt = transport.captured.stream[0].prompt;
      assert.doesNotMatch(prompt, /TRANSCRIPT_SENTINEL/, 'denied live transcript must not reach the Codex CLI transport');
      assert.match(prompt, /USER_PROMPT_SENTINEL/, 'allowed mode layers survive');
    } finally { transport.restore(); restore(); }
  });

  test('boundary hard guard: streamWithCodexCli throws ProviderScopeError when denied transcript content remains in the payload', async () => {
    const restore = setScopePolicy({ transcript: false });
    try {
      const helper = makeCodexHelper({ fastMode: false });
      await assert.rejects(
        async () => { for await (const _chunk of helper.streamWithCodexCli('<live_transcript>\nDENIED_TRANSCRIPT_SECRET\n</live_transcript>')) { /* drain */ } },
        (err) => err?.name === 'ProviderScopeError'
          && err.provider === 'codex'
          && Array.isArray(err.deniedScopes)
          && err.deniedScopes.includes('transcript'),
        'the Codex streaming boundary must hard-throw on denied layers, like every other provider',
      );
    } finally { restore(); }
  });

  test('boundary hard guard: generateWithCodexCli rejects with ProviderScopeError when denied transcript content remains in the payload', async () => {
    const restore = setScopePolicy({ transcript: false });
    try {
      const helper = makeCodexHelper({ fastMode: false });
      await assert.rejects(
        () => helper.generateWithCodexCli('<live_transcript>\nDENIED_TRANSCRIPT_SECRET\n</live_transcript>'),
        (err) => err?.name === 'ProviderScopeError'
          && err.provider === 'codex'
          && err.deniedScopes?.includes('transcript'),
        'the Codex non-streaming boundary must hard-throw on denied layers',
      );
    } finally { restore(); }
  });

  test('local escape preserved: transcript denied + Ollama SELECTED and reachable routes the full payload locally; Codex transport untouched', async () => {
    const restore = setScopePolicy({ transcript: false });
    const transport = stubCodexTransport();
    try {
      const helper = makeCodexHelper({ fastMode: true });
      helper.useOllama = true;
      helper.ollamaModel = 'llama3';
      helper.checkOllamaAvailable = async () => true;
      const routed = [];
      helper.streamWithOllama = async function* (message, context) {
        routed.push({ message, context });
        yield 'LOCAL_OK';
      };
      const answerer = new WhatToAnswerLLM(helper, makeModesManager());
      const out = await drain(answerer.generateStream('[INTERVIEWER]: TRANSCRIPT_SENTINEL local question?'));

      assert.equal(out, 'LOCAL_OK', 'denied-scope payload routes to the local Ollama escape — no throw');
      assert.equal(transport.captured.stream.length, 0, 'Codex cloud transport must never see the denied payload');
      assert.equal(routed.length, 1, 'local Ollama path taken exactly once');
      assert.match(routed[0].message, /TRANSCRIPT_SENTINEL/, 'the local provider intentionally receives the full payload (allowed by the scope fallback)');
    } finally { transport.restore(); restore(); }
  });

  test('control — no denial: the full packet (transcript included) reaches the Codex transport', async () => {
    const restore = setScopePolicy({});
    const transport = stubCodexTransport();
    try {
      const helper = makeCodexHelper({ fastMode: true });
      const answerer = new WhatToAnswerLLM(helper, makeModesManager());
      const out = await drain(answerer.generateStream('[INTERVIEWER]: TRANSCRIPT_SENTINEL allowed question?'));

      assert.equal(out, 'CODEX_OK');
      assert.match(transport.captured.stream[0].prompt, /TRANSCRIPT_SENTINEL/, 'no denial → transcript flows as before');
    } finally { transport.restore(); restore(); }
  });
});
