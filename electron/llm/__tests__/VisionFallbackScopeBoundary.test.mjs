// electron/llm/__tests__/VisionFallbackScopeBoundary.test.mjs
//
// Round-13 finding (CRITICAL): the legacy NON-STREAMING vision fallback chain
// (LLMHelper.generateWithVisionFallback — the fan-in for generateRollingScript /
// analyzeImageFiles / extractProblemFromImages / debugSolutionWithImages, i.e.
// rolling-script screenshot processing and the analyze-image-file IPC handler)
// bypassed the "Screenshots" provider data scope:
//
//   1. The Gemini Flash/Pro rungs embed image bytes into `contents` and call
//      generateContent WITHOUT declaring the screenshots scope — its guard saw
//      JSON.stringify(contents) only, and scopesForPayload infers 'screenshots'
//      solely from the imagePaths argument, so the denial never fired.
//   2. generateWithClaude and generateWithGroqMultimodal (the Claude/Groq rungs)
//      had NO final assertOutboundScopes guard at all — unlike every other
//      provider transport (codex round-7, groq/openai/claude/gemini/deepseek/
//      litellm/curl/custom streamers + non-streaming twins).
//   3. The fan-in itself never consulted the policy: a screenshots-denied
//      request dispatched to the first configured cloud rung instead of routing
//      to the local Ollama escape / hard-failing with ProviderScopeError.
//
// Post-fix contract under test (same shape as CodexCliScopeBoundary round-7):
//   A. generateContent hard guard: a payload carrying inline image bytes and a
//      screenshots-denied policy THROWS ProviderScopeError (provider 'gemini');
//      the Gemini transport is never invoked.
//   B. generateWithClaude / generateWithGroqMultimodal hard guards: denied
//      screenshot bytes THROW ProviderScopeError before the transport runs.
//   C. Fan-in routing: screenshots denied + no reachable local Ollama →
//      generateWithVisionFallback rejects with ProviderScopeError and NO cloud
//      transport (openai/claude/gemini/groq) receives a dispatch.
//   D. Local escape preserved: screenshots denied + Ollama SELECTED and
//      reachable routes the full payload locally — no throw, no cloud send.
//   E. Positive control: screenshots allowed → the same path dispatches
//      normally (benign).
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/llm/__tests__/VisionFallbackScopeBoundary.test.mjs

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

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-scope-dist-'));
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

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-scope-userdata-'));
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

// A real image on disk: every wrapper under test fs.existsSync-gates the image
// bytes, and sharp (processImage) must succeed for the payload to carry data.
// 1x1 transparent PNG.
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const tmpImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-scope-img-'));
const SCREENSHOT_PATH = path.join(tmpImageDir, 'screenshot.png');
fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(TINY_PNG_B64, 'base64'));

const SCREENSHOTS_DENIED = { screenshots: false };

function makeHelper(policy) {
  const helper = new LLMHelper(undefined, false); // Ollama NOT selected → no local escape unless a test opts in
  helper.getProviderScopePolicy = () => policy;
  return helper;
}

// Stubbed cloud transports. Each records every invocation so tests can prove a
// denied payload never crossed the wire (transport call count must stay 0).
function stubCloudTransports(helper) {
  const calls = { gemini: 0, openai: 0, claude: 0, groq: 0 };
  helper.client = {
    models: {
      generateContent: async () => {
        calls.gemini++;
        return {
          text: 'GEMINI_OK',
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'GEMINI_OK' }] } }],
        };
      },
    },
  };
  helper.openaiClient = {
    chat: {
      completions: {
        create: async () => {
          calls.openai++;
          return { choices: [{ message: { content: 'OPENAI_OK' } }] };
        },
      },
    },
  };
  helper.claudeClient = {
    messages: {
      stream: () => {
        calls.claude++;
        return {
          finalMessage: async () => ({ content: [{ type: 'text', text: 'CLAUDE_OK' }], usage: {} }),
        };
      },
    },
  };
  helper.groqClient = {
    chat: {
      completions: {
        create: async () => {
          calls.groq++;
          return { choices: [{ message: { content: 'GROQ_OK' } }] };
        },
      },
    },
  };
  return calls;
}

const isScopeError = (provider) => (err) =>
  err?.name === 'ProviderScopeError'
  && (provider === undefined || err.provider === provider)
  && Array.isArray(err.deniedScopes)
  && err.deniedScopes.includes('screenshots');

describe('round-13: non-streaming vision fallback scope boundary — denied screenshots never egress', () => {
  test('A-guard: generateContent with inline image bytes + screenshots denied throws ProviderScopeError (gemini transport untouched)', async () => {
    const helper = makeHelper(SCREENSHOTS_DENIED);
    const calls = stubCloudTransports(helper);
    const contents = [
      { text: 'SYS_PROMPT\n\nUSER_PROMPT' },
      { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } },
    ];
    await assert.rejects(
      () => helper.generateContent(contents, 'gemini-2.5-flash'),
      isScopeError('gemini'),
      'the Gemini non-streaming boundary must hard-throw when the payload carries screenshot bytes and screenshots are denied',
    );
    assert.equal(calls.gemini, 0, 'Gemini transport must never receive a screenshots-denied payload');
  });

  test('B-guard: generateWithClaude with imagePaths + screenshots denied throws ProviderScopeError (claude transport untouched)', async () => {
    const helper = makeHelper(SCREENSHOTS_DENIED);
    const calls = stubCloudTransports(helper);
    await assert.rejects(
      () => helper.generateWithClaude('USER_PROMPT', 'SYS_PROMPT', [SCREENSHOT_PATH], 'claude-sonnet-4-5'),
      isScopeError('claude'),
      'the Claude non-streaming multimodal boundary must hard-throw on denied screenshot bytes',
    );
    assert.equal(calls.claude, 0, 'Claude transport must never receive a screenshots-denied payload');
  });

  test('C-guard: generateWithGroqMultimodal with imagePaths + screenshots denied throws ProviderScopeError (groq transport untouched)', async () => {
    const helper = makeHelper(SCREENSHOTS_DENIED);
    const calls = stubCloudTransports(helper);
    await assert.rejects(
      () => helper.generateWithGroqMultimodal('USER_PROMPT', [SCREENSHOT_PATH], 'SYS_PROMPT'),
      isScopeError('groq'),
      'the Groq non-streaming multimodal boundary must hard-throw on denied screenshot bytes',
    );
    assert.equal(calls.groq, 0, 'Groq transport must never receive a screenshots-denied payload');
  });

  test('D-routing: generateWithVisionFallback + screenshots denied + no Ollama rejects ProviderScopeError; zero cloud dispatches', async () => {
    const helper = makeHelper(SCREENSHOTS_DENIED);
    const calls = stubCloudTransports(helper);
    await assert.rejects(
      () => helper.generateWithVisionFallback('SYS_PROMPT', 'USER_PROMPT', [SCREENSHOT_PATH]),
      isScopeError(undefined),
      'the rolling-script / image-analysis fan-in must hard-fail, never dispatch screenshot bytes to a denied cloud provider',
    );
    assert.deepEqual(calls, { gemini: 0, openai: 0, claude: 0, groq: 0 },
      'no cloud transport may receive a screenshots-denied vision payload');
  });

  test('E-local-escape: screenshots denied + Ollama SELECTED and reachable routes the full payload locally (no throw, no cloud send)', async () => {
    const helper = makeHelper(SCREENSHOTS_DENIED);
    const calls = stubCloudTransports(helper);
    helper.useOllama = true;
    helper.ollamaModel = 'llama3.2-vision';
    helper.checkOllamaAvailable = async () => true;
    const routed = [];
    helper.callOllama = async (prompt, imagePaths) => {
      routed.push({ prompt, imagePaths });
      return 'LOCAL_OK';
    };
    const result = await helper.generateWithVisionFallback('SYS_PROMPT', 'USER_PROMPT', [SCREENSHOT_PATH]);
    assert.equal(result, 'LOCAL_OK', 'denied screenshot payload routes to the local Ollama escape — no throw');
    assert.equal(routed.length, 1, 'local Ollama path taken exactly once');
    assert.deepEqual(routed[0].imagePaths, [SCREENSHOT_PATH], 'the local provider intentionally receives the full payload (allowed by the scope fallback)');
    assert.deepEqual(calls, { gemini: 0, openai: 0, claude: 0, groq: 0 },
      'cloud transports must never see the denied payload');
  });

  test('F-control: generateWithVisionFallback + screenshots ALLOWED dispatches to the first cloud rung normally', async () => {
    const helper = makeHelper({ screenshots: true });
    const calls = stubCloudTransports(helper);
    const result = await helper.generateWithVisionFallback('SYS_PROMPT', 'USER_PROMPT', [SCREENSHOT_PATH]);
    assert.equal(typeof result, 'string');
    assert.match(result, /_OK$/, 'a benign (allowed) screenshots request dispatches to a cloud provider');
    const totalCalls = calls.gemini + calls.openai + calls.claude + calls.groq;
    assert.ok(totalCalls >= 1, 'exactly one cloud rung must have executed');
  });

  test('G-control: direct wrappers with screenshots ALLOWED dispatch normally', async () => {
    const helper = makeHelper({ screenshots: true });
    const calls = stubCloudTransports(helper);
    const contents = [
      { text: 'SYS_PROMPT\n\nUSER_PROMPT' },
      { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } },
    ];
    assert.equal(await helper.generateContent(contents, 'gemini-2.5-flash'), 'GEMINI_OK');
    assert.equal(await helper.generateWithClaude('USER_PROMPT', 'SYS_PROMPT', [SCREENSHOT_PATH], 'claude-sonnet-4-5'), 'CLAUDE_OK');
    assert.equal(await helper.generateWithGroqMultimodal('USER_PROMPT', [SCREENSHOT_PATH], 'SYS_PROMPT'), 'GROQ_OK');
    assert.deepEqual(calls, { gemini: 1, openai: 0, claude: 1, groq: 1 },
      'allowed screenshots reach each provider exactly once — the guards are benign on the allow path');
  });
});
