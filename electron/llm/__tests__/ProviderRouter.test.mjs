import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const routerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/ProviderRouter.js');

async function loadRouter() {
  return import(pathToFileURL(routerPath).href);
}

async function route(options) {
  const { routeLLMProviders } = await loadRouter();
  return routeLLMProviders(options);
}

test('routeLLMProviders omits DeepSeek from multimodal fallback (text-only provider)', async () => {
  const attempts = await route({
    capability: 'chat',
    multimodal: true,
    availability: {
      hasIago: true,
      hasGroq: true,
      hasCodex: true,
      hasGemini: true,
      hasOpenAI: true,
      hasClaude: true,
      hasDeepseek: true,
    },
  });

  assert.equal(attempts.find(a => a.provider === 'deepseek'), undefined,
    'DeepSeek must not appear in the multimodal/vision fallback chain');
});

test('routeLLMProviders marks DeepSeek missing_api_key when key absent', async () => {
  const attempts = await route({
    capability: 'chat',
    multimodal: false,
    availability: { hasDeepseek: false },
  });

  const deepseek = attempts.find(a => a.provider === 'deepseek');
  assert.ok(deepseek, 'DeepSeek must appear in text-only attempts list');
  assert.equal(deepseek.status, 'unavailable');
  assert.equal(deepseek.unavailableReason, 'missing_api_key');
});

test('routeLLMProviders reports disabled Groq distinctly from missing key', async () => {
  const attempts = await route({
    capability: 'chat',
    availability: {
      hasGroq: true,
      groqDisabled: true,
    },
  });

  const groq = attempts.find(attempt => attempt.provider === 'groq');
  assert.equal(groq.status, 'unavailable');
  assert.equal(groq.unavailableReason, 'disabled');
});

test('routeLLMProviders does not mutate input objects', async () => {
  const availability = { hasIago: true, hasGroq: false };
  const models = { groq: 'groq-text' };
  const before = JSON.stringify({ availability, models });

  await route({ capability: 'chat', availability, models });

  assert.equal(JSON.stringify({ availability, models }), before);
});

test('ProviderRouter opens circuit after repeated provider failures', async () => {
  const { ProviderRouter } = await loadRouter();
  const router = new ProviderRouter({ threshold: 2, resetTimeout: 60000, halfOpenMaxCalls: 1 });

  router.recordFailure('groq');
  router.recordFailure('groq');

  assert.equal(router.getProviderHealth().groq, 'down');
});

test('ProviderRouter half-open retry is limited for rate-limit recovery', async () => {
  const { ProviderRouter } = await loadRouter();
  const router = new ProviderRouter({ threshold: 1, resetTimeout: 10, halfOpenMaxCalls: 1 });
  const breaker = router.getCircuitBreaker('openai');

  router.recordFailure('openai');
  breaker.lastFailure = Date.now() - 20;

  assert.equal(breaker.canExecute(), true);
  assert.equal(breaker.state, 'half-open');
  router.recordFailure('openai');
  assert.equal(breaker.state, 'open');
  assert.equal(breaker.canExecute(), false);
});

