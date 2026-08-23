import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import Module from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const read = rel => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

async function loadRouter() {
  const routerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/ProviderRouter.js');
  return import(pathToFileURL(routerPath).href);
}

test('embeddings scope denial routes through Ollama before local fallback', () => {
  const src = read('electron/rag/EmbeddingProviderResolver.ts');

  assert.match(src, /error instanceof ProviderScopeError/);
  assert.match(src, /\[ScopeFallback\] embeddings denied for cloud; routing to Ollama/);
  assert.match(src, /candidates\.push\(new OllamaEmbeddingProvider/);
  assert.match(src, /if \(!embeddingsDenied\) \{\s*candidates\.push\(new LocalEmbeddingProvider\(\)\)/);
});

test('embeddings scope denial gracefully omits embeddings when Ollama is unavailable', () => {
  const src = read('electron/rag/EmbeddingProviderResolver.ts');

  assert.match(src, /\[ScopeFallback\] embeddings denied; Ollama unavailable, using bundled local embedding model/);
  assert.match(src, /return new LocalEmbeddingProvider\(\)/);
});

test('transcript scope denial routes full context to Ollama when available', () => {
  const src = read('electron/LLMHelper.ts');

  // NOTE: the old source-shape assert on `deniedOutboundScopes.includes('transcript')`
  // keyed off the whole-context wipe at _streamChatInner. That wipe was the
  // delta-round-5 bug: a denied scope now drops ONLY its own layer (allowed
  // layers survive), behaviorally covered by
  // electron/llm/__tests__/ManualScopeMixedGrounding.test.mjs.
  assert.match(src, /this\.logScopeFallback\(scope, ollamaAvailable \? 'routing' : 'omitting'\)/);
  assert.match(src, /return await this\.callOllama\(combinedMessages\.gemini, imagePaths, undefined\)/);
  assert.match(src, /yield\* this\.streamWithOllama\(message, context/);
});

test('routeLLMProviders keeps Ollama available when cloud scopes are denied', async () => {
  const { routeLLMProviders, routeWithScopeFallback, hasLocalFallbackAvailable } = await loadRouter();

  assert.equal(hasLocalFallbackAvailable(['llama3.2']), true);
  assert.equal(hasLocalFallbackAvailable([]), false);

  const attempts = routeLLMProviders({
    capability: 'chat',
    availability: { hasOpenAI: true, hasGroq: true, hasGemini: true, hasOllama: true },
    models: { ollama: 'llama3.2' },
    dataScopes: ['transcript'],
    scopePolicy: { transcript: false },
  });

  assert.equal(attempts.find(a => a.provider === 'openai')?.status, 'unavailable');
  assert.equal(attempts.find(a => a.provider === 'openai')?.unavailableReason, 'disabled');
  assert.equal(attempts.find(a => a.provider === 'ollama')?.status, 'available');
  assert.deepEqual(routeWithScopeFallback({
    capability: 'chat',
    availability: { hasOllama: true },
    dataScopes: ['transcript'],
    scopePolicy: { transcript: false },
  }), routeLLMProviders({
    capability: 'chat',
    availability: { hasOllama: true },
    dataScopes: ['transcript'],
    scopePolicy: { transcript: false },
  }));
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 4 — provider scope contract rename + final-payload inference.
// reference_files → documents, profile_history → prior_assistant_responses,
// and scopes are additive (transcript inference is not suppressed by supplied
// document scopes). These tests execute the compiled modules.
// ─────────────────────────────────────────────────────────────────────────────

test('provider data scope validator accepts the renamed scopes and rejects legacy keys', async () => {
  const { assertValidProviderDataScope } = await loadRouter();

  assert.doesNotThrow(() => assertValidProviderDataScope('documents'));
  assert.doesNotThrow(() => assertValidProviderDataScope('prior_assistant_responses'));
  assert.doesNotThrow(() => assertValidProviderDataScope('transcript'));
  assert.throws(() => assertValidProviderDataScope('reference_files'), /invalid|unsupported/i);
  assert.throws(() => assertValidProviderDataScope('profile_history'), /invalid|unsupported/i);
});

// LLMHelper harness: the default dist build bundles ModesManager into
// LLMHelper, so for behavioral scope checks we compile a per-file CJS tree
// on demand (same approach as LLMHelperNegotiationCoachingGate.test.mjs).
let isolatedDistDir = null;
const cjsRequire = createRequire(import.meta.url);
const distDir = (() => {
  const bundledLLMHelper = path.resolve(repoRoot, 'dist-electron/electron/LLMHelper.js');
  const isBundled = fs.existsSync(bundledLLMHelper) &&
    fs.readFileSync(bundledLLMHelper, 'utf8').includes('init_ModesManager');
  if (!isBundled) return path.resolve(repoRoot, 'dist-electron');

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-fallback-dist-'));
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

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-fallback-userdata-'));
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
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const { LLMHelper } = cjsRequire(path.resolve(distDir, 'electron/LLMHelper.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

function makeHelperWithScopes(scopePolicy) {
  const helper = new LLMHelper(undefined, false);
  helper.getProviderScopePolicy = () => scopePolicy;
  return helper;
}

describe('LLMHelper final-payload scope inference (additive)', () => {
  test('documents material scopes to documents, transcript material still scopes to transcript alongside it', () => {
    const helper = makeHelperWithScopes({ transcript: false, documents: true });
    const payload = '<active_mode_pinned_documents>PINNED_SECRET</active_mode_pinned_documents>\n<live_transcript>RECENT</live_transcript>';
    const denied = helper.getDeniedOutboundScopes(payload, [], ['documents']);
    assert.deepEqual(denied, ['transcript'], 'transcript inference must not be suppressed by supplied document scopes');
  });

  test('documents denial surfaces for pinned and retrieved document payloads', () => {
    const helper = makeHelperWithScopes({ documents: false });
    for (const payload of [
      '<active_mode_pinned_documents>PINNED</active_mode_pinned_documents>',
      '<active_mode_retrieved_context>SNIPPET</active_mode_retrieved_context>',
    ]) {
      const denied = helper.getDeniedOutboundScopes(payload, [], []);
      assert.ok(denied.includes('documents'), `documents scope must be inferred from ${payload.slice(0, 40)}`);
    }
  });

  test('prior assistant responses scope to prior_assistant_responses', () => {
    const helper = makeHelperWithScopes({ prior_assistant_responses: false });
    const denied = helper.getDeniedOutboundScopes('<previous_responses>Earlier answer</previous_responses>', [], []);
    assert.deepEqual(denied, ['prior_assistant_responses']);
    const deniedBracket = helper.getDeniedOutboundScopes('[RECENT ASSISTANT RESPONSES]\nEarlier', [], []);
    assert.ok(deniedBracket.includes('prior_assistant_responses'));
  });

  // Production transcript formatting (SessionTracker.formatContextItems /
  // getFormattedContextWithInterim) emits [INTERVIEWER]: / [ME]: /
  // [ASSISTANT (PREVIOUS SUGGESTION)]: lines — the phone path forwards exactly
  // this shape with an empty explicit-scope array, so marker recognition is
  // the ONLY thing standing between a denial and a cloud leak.
  test('production [INTERVIEWER]/[ME] transcript lines scope to transcript', () => {
    const helper = makeHelperWithScopes({ transcript: false });
    const payload = '[INTERVIEWER]: What excites you about inference?\n[ME]: Latency work at scale.';
    const denied = helper.getDeniedOutboundScopes(payload, [], []);
    assert.ok(denied.includes('transcript'), `production transcript markers must be recognized; denied=${denied.join(',') || '∅'}`);
  });

  test('production [ASSISTANT (PREVIOUS SUGGESTION)] lines scope to prior_assistant_responses', () => {
    const helper = makeHelperWithScopes({ prior_assistant_responses: false });
    const denied = helper.getDeniedOutboundScopes('[ASSISTANT (PREVIOUS SUGGESTION)]: Mention the KV cache work', [], []);
    assert.ok(denied.includes('prior_assistant_responses'), `production prior-suggestion marker must be recognized; denied=${denied.join(',') || '∅'}`);
  });

  test('production markers are retained (not denied) when the corresponding scope is allowed', () => {
    const helper = makeHelperWithScopes({ transcript: true, prior_assistant_responses: true });
    const denied = helper.getDeniedOutboundScopes('[INTERVIEWER]: q\n[ME]: a\n[ASSISTANT (PREVIOUS SUGGESTION)]: s', [], []);
    assert.deepEqual(denied, [], 'allowed production context must not be denied');
  });
});

describe('generateMeetingSummary enforces the final outbound scope contract', () => {
  test('transcript-denied summaries reject with a structured scope error when no local provider exists', async () => {
    const helper = makeHelperWithScopes({ transcript: false });
    await assert.rejects(
      () => helper.generateMeetingSummary('Summarize', '<live_transcript>RECENT MEETING</live_transcript>'),
      /transcript/,
    );
  });

  test('documents-denied summaries reject with a structured scope error when no local provider exists', async () => {
    const helper = makeHelperWithScopes({ documents: false });
    await assert.rejects(
      () => helper.generateMeetingSummary('Summarize', '<active_mode_retrieved_context>DOC SECRET</active_mode_retrieved_context>'),
      /documents/,
    );
  });

  test('fully permitted summary scopes proceed past the scope gate', async () => {
    const helper = makeHelperWithScopes({
      transcript: true,
      documents: true,
      post_call_summary: true,
    });
    // Reach the provider chain without a network call: a stub custom provider
    // plus a patched streamChat collect loop makes the first attempt succeed.
    helper.customProvider = { id: 'spy-provider', name: 'spy', curlCommand: 'noop' };
    helper.streamChat = async function* () { yield 'SUMMARY_OK'; };
    const summary = await helper.generateMeetingSummary(
      'Summarize',
      '<live_transcript>RECENT</live_transcript>\n<active_mode_pinned_documents>PINNED</active_mode_pinned_documents>',
    );
    assert.match(summary, /SUMMARY_OK/);
  });
});
