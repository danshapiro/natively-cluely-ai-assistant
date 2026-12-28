import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const read = rel => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

async function loadRouter() {
  const routerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/ProviderRouter.js');
  return import(pathToFileURL(routerPath).href);
}

// Run the actual resolver with synthetic probes. The bundled fallback needs
// Electron's app path at construction, but must not load its model on startup.
function resolver(t, available) {
  const require = createRequire(import.meta.url);
  const electron = require.resolve('electron');
  const previous = require.cache[electron];
  require.cache[electron] = { exports: { app: { getAppPath: () => repoRoot } } };
  try {
    const { EmbeddingProviderResolver } = require('../../../dist-electron/electron/rag/EmbeddingProviderResolver.js');
    t.mock.method(EmbeddingProviderResolver, 'probeAvailable', provider => available(provider.name));
    return EmbeddingProviderResolver;
  } finally {
    if (previous) require.cache[electron] = previous;
    else delete require.cache[electron];
  }
}

test('working cloud embeddings never start or pull Ollama', async t => {
  const calls = [];
  const providers = resolver(t, name => { calls.push(name); return true; });
  const result = await providers.resolve({ openaiKey: 'synthetic', prepareOllama: async () => calls.push('start') });
  assert.equal(result.name, 'openai');
  assert.deepEqual(calls, ['openai']);
});

test('embeddings scope denial prepares Ollama before probing, without a cloud call', async t => {
  const calls = [];
  const providers = resolver(t, name => { calls.push(name); return true; });
  const result = await providers.resolve({
    openaiKey: 'synthetic', providerDataScopes: { embeddings: false },
    prepareOllama: async () => calls.push('start'),
  });
  assert.equal(result.name, 'ollama');
  assert.deepEqual(calls, ['start', 'ollama']);
});

test('failed cloud probes still allow local startup and the lazy bundled fallback', async t => {
  const calls = [];
  const providers = resolver(t, name => { calls.push(name); return false; });
  const result = await providers.resolve({
    geminiKey: 'synthetic', prepareOllama: async () => calls.push('start'),
  });
  assert.equal(result.name, 'local');
  assert.deepEqual(calls, ['gemini', 'start', 'ollama']);
});

test('transcript scope denial routes full context to Ollama when available', () => {
  const src = read('electron/LLMHelper.ts');

  assert.match(src, /deniedOutboundScopes\.includes\('transcript'\)/);
  assert.match(src, /this\.logScopeFallback\(scope, ollamaAvailable \? 'routing' : 'omitting'\)/);
  assert.match(src, /return await this\.callOllama\(combinedMessages\.gemini, imagePaths, undefined\)/);
  assert.match(src, /yield\* this\.streamWithOllama\(message, context/);
});

test('transcript scope denial omits transcript from cloud calls when Ollama is unavailable', () => {
  const src = read('electron/LLMHelper.ts');

  assert.match(src, /shouldOmitContext = deniedOutboundScopes\.some\(scope => scope === 'transcript' \|\| scope === 'reference_files' \|\| scope === 'profile_history' \|\| scope === 'post_call_summary'\)/);
  assert.match(src, /cloudContext = shouldOmitContext \? undefined : context/);
  assert.match(src, /const cloudCombinedMessages = \{/);
  assert.match(src, /return await this\.generateWithCodexCli\(cloudUserContent/);
  assert.match(src, /return await this\.generateWithGroq\(cloudUserContent/);
  assert.match(src, /return await this\.chatWithCurl\(cloudUserContent/);
  assert.match(src, /shouldOmitContext \? "" : context \|\| ""/);
});

test('LLMHelper infers auxiliary context scopes before cloud routing', () => {
  const src = read('electron/LLMHelper.ts');

  assert.match(src, /inferContextScopes\(context\?: string\): ProviderDataScope\[\]/);
  assert.match(src, /<reference_file\|<active_mode_retrieved_context\|mode_retrieval/);
  assert.match(src, /<meeting_history\|USER-PROVIDED PERSONA CONTEXT\|<user_context/);
  assert.match(src, /<post_call_summary\|meeting summary\|silent meeting summarizer\|silent meeting note-taker/);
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

test('MeetingPersistence post_call_summary denial falls back to local summary path', () => {
  const meetingPersistence = read('electron/MeetingPersistence.ts');
  const llmHelper = read('electron/LLMHelper.ts');

  assert.match(meetingPersistence, /\[ScopeFallback\] post_call_summary denied for cloud; routing to Ollama/);
  assert.match(llmHelper, /getDeniedDataScopes\(\['post_call_summary'\], this\.getProviderScopePolicy\(\)\)/);
  assert.match(llmHelper, /this\.logScopeFallback\('post_call_summary', ollamaAvailable \? 'routing' : 'omitting'\)/);
  assert.match(llmHelper, /this\.callOllama\(`Context:\\n\$\{context\}`/);
});

test('an explicit remote embedding endpoint is probed without starting local Ollama', async t => {
  const start = t.mock.fn();
  const providers = resolver(t, name => name === 'ollama');
  const selected = await providers.resolve({ ollamaUrl: 'https://example.org', prepareOllama: start });
  assert.equal(selected.name, 'ollama');
  assert.equal(start.mock.callCount(), 0);
});

test('a failed Ollama bootstrap still permits lazy local embeddings', async t => {
  const providers = resolver(t, () => false);
  const result = await providers.resolve({
    prepareOllama: async () => { throw new Error('synthetic preparation failure'); },
  });
  assert.equal(result.name, 'local');
});
