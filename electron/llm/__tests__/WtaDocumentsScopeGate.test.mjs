// electron/llm/__tests__/WtaDocumentsScopeGate.test.mjs
//
// Scope-enforcement finding (WhatToAnswerLLM documents gate): when the
// providerDataScopes `documents` scope is denied, retrieval of mode documents
// was authorized by mere AVAILABILITY of an Ollama server
// (`documentsAllowed || await canUseLocalFallback(false)`). But availability is
// not authorization: when the SELECTED provider/transport is a cloud one (e.g.
// Codex CLI enabled while an Ollama server idles on the machine), the request
// is never served by the local fallback — the retrieved documents ride the
// assembled packet.userMessage onto a cloud transport (Codex CLI's message
// path has no downstream scope scrub for message-carried layers).
//
// Correct gate: retrieval proceeds only when the request's provider resolution
// is genuinely LOCAL — LLMHelper.resolvesToLocalProvider(), the same signal
// the engine's denied-scope escape hatch uses (Ollama SELECTED and reachable;
// the scope resolver's ollama=local semantics).
//
// Behavioral: drives the REAL WhatToAnswerLLM from an isolated tsc-emitted
// tree (the bundled dist copy inlines SettingsManager, which would make the
// singleton seam meaningless), sets the REAL SettingsManager
// providerDataScopes policy, and spies on the ModesManager retrieval/pinned
// accessors.
//
// Run: node --test electron/llm/__tests__/WtaDocumentsScopeGate.test.mjs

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

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'wta-gate-dist-'));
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
  if (!fs.existsSync(path.join(target, 'electron/llm/WhatToAnswerLLM.js'))) {
    throw new Error('tsc emission failed — WhatToAnswerLLM.js missing from isolated tree');
  }
  return target;
})();

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'wta-gate-userdata-'));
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

const { WhatToAnswerLLM } = require(path.resolve(distDir, 'electron/llm/WhatToAnswerLLM.js'));
const { SettingsManager } = require(path.resolve(distDir, 'electron/services/SettingsManager.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

function setScopePolicy(policy) {
  const sm = SettingsManager.getInstance();
  const prior = sm.get('providerDataScopes');
  sm.set('providerDataScopes', policy);
  return () => { sm.set('providerDataScopes', prior ?? {}); };
}

function makeModesSpy() {
  const spy = { retrievalCalls: 0, pinnedCalls: 0 };
  return {
    spy,
    manager: {
      getActiveModeSystemPrompt: () => '',
      getActiveModeUserPrompt: () => '',
      buildPinnedActiveModeDocumentsBlock: () => {
        spy.pinnedCalls++;
        return '<active_mode_pinned_documents>\nPINNED_GATE_SENTINEL\n</active_mode_pinned_documents>';
      },
      buildRetrievedActiveModeContextBlock: async () => {
        spy.retrievalCalls++;
        return '<active_mode_retrieved_context>\nRETRIEVED_GATE_SENTINEL\n</active_mode_retrieved_context>';
      },
    },
  };
}

// `canUseLocalFallback: true` simulates an Ollama server REACHABLE on this
// machine; `resolvesToLocalProvider` is the post-fix resolution signal (true
// only when the request will actually be served by the local transport).
function makeHelper({ ollamaServerReachable, resolvesLocally }) {
  return {
    getCapabilities: () => ({ outputBudgetTokens: 2000 }),
    getPromptTier: () => 'full',
    fitContextForCurrentModel: text => text,
    thinkingBudgetForAnswerType: () => 0,
    canUseLocalFallback: async () => ollamaServerReachable,
    resolvesToLocalProvider: async () => resolvesLocally,
    streamedMessages: [],
    async *streamChat(...args) {
      this.streamedMessages.push(args[0]);
      yield 'gate-answer';
    },
  };
}

describe('WhatToAnswerLLM documents-denied gate authorizes retrieval by provider RESOLUTION, not server availability', () => {
  test('documents denied + idle Ollama server + cloud transport selected: retrieval is SKIPPED (availability is not authorization)', async () => {
    const restore = setScopePolicy({ documents: false });
    try {
      const { manager, spy } = makeModesSpy();
      const helper = makeHelper({ ollamaServerReachable: true, resolvesLocally: false });
      const answerer = new WhatToAnswerLLM(helper, manager);
      let out = '';
      for await (const chunk of answerer.generateStream('[INTERVIEWER]: Tell me about your projects.')) out += chunk;

      assert.equal(out, 'gate-answer');
      assert.equal(spy.retrievalCalls, 0, 'document retrieval must not run when the resolved transport is cloud, even though an Ollama server is reachable');
      assert.equal(spy.pinnedCalls, 0, 'pinned documents ride the same denied documents route');
      assert.equal(helper.streamedMessages.length, 1, 'stream still answers');
      assert.doesNotMatch(helper.streamedMessages[0], /PINNED_GATE_SENTINEL|RETRIEVED_GATE_SENTINEL/, 'no document material may enter the cloud-bound packet');
    } finally { restore(); }
  });

  test('documents denied + request actually resolves to the local provider: retrieval PROCEEDS (intended local fallback case)', async () => {
    const restore = setScopePolicy({ documents: false });
    try {
      const { manager, spy } = makeModesSpy();
      const helper = makeHelper({ ollamaServerReachable: true, resolvesLocally: true });
      const answerer = new WhatToAnswerLLM(helper, manager);
      let out = '';
      for await (const chunk of answerer.generateStream('[INTERVIEWER]: Tell me about your projects.')) out += chunk;

      assert.equal(out, 'gate-answer');
      assert.equal(spy.retrievalCalls, 1, 'local resolution authorizes retrieval — the request is served on-box');
      assert.ok(spy.pinnedCalls >= 1, 'pinned documents are included for a locally-served request');
      assert.match(helper.streamedMessages[0], /RETRIEVED_GATE_SENTINEL/);
    } finally { restore(); }
  });

  test('documents allowed (control): retrieval proceeds with a cloud transport as before', async () => {
    const restore = setScopePolicy({});
    try {
      const { manager, spy } = makeModesSpy();
      const helper = makeHelper({ ollamaServerReachable: false, resolvesLocally: false });
      const answerer = new WhatToAnswerLLM(helper, manager);
      let out = '';
      for await (const chunk of answerer.generateStream('[INTERVIEWER]: Tell me about your projects.')) out += chunk;

      assert.equal(out, 'gate-answer');
      assert.equal(spy.retrievalCalls, 1, 'no denial → retrieval unchanged');
      assert.match(helper.streamedMessages[0], /RETRIEVED_GATE_SENTINEL/);
    } finally { restore(); }
  });
});
