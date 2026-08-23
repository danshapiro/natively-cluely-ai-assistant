// electron/llm/__tests__/WtaHybridRetrievalBudget.test.mjs
//
// Latency regression (audit: hybrid-retrieval-await-unbudgeted-30s).
// The mode-context retrieval embeds the live query; the embedder's own
// hard timeout is 30s. On the WTA path that await sits BEFORE the first answer
// token. WhatToAnswerLLM caps it (HYBRID_RETRIEVAL_BUDGET_MS=1500) and answers
// without retrieved context when the cap trips. This test proves a HANGING
// retrieval does NOT block first-useful-token: the stream still produces
// output well under the embedder's 30s ceiling.
//
// Task 3: the manager exposes ONE async mode-scoped entry point
// (buildRetrievedActiveModeContextBlock with a named options object); the
// retriever itself falls back to lexical internally when the provider is
// merely unavailable — the budget race here covers a HUNG provider.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distWhatToAnswerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/WhatToAnswerLLM.js');
const require = createRequire(import.meta.url);

const makeLLMHelper = (calls) => ({
  getCapabilities: () => ({ outputBudgetTokens: 2000 }),
  getPromptTier: () => 'full',
  fitContextForCurrentModel: text => text,
  thinkingBudgetForAnswerType: () => 0,
  canUseLocalFallback: async () => false,
  resolvesToLocalProvider: async () => false,
  async *streamChat(...args) {
    calls.push(args);
    yield 'answer';
  },
});

// Task 4: the required, non-optional ModesManager prompt/document accessors.
const modePromptAccessors = {
  getActiveModeSystemPrompt: () => '',
  getActiveModeUserPrompt: () => '',
  buildPinnedActiveModeDocumentsBlock: () => '',
};

test('a hanging mode retrieval does NOT block the WTA stream (budget race)', async () => {
  const { WhatToAnswerLLM } = require(distWhatToAnswerPath);
  const calls = [];
  let retrievalCalls = 0;

  const modesManager = {
    ...modePromptAccessors,
    // Retrieval hangs "forever" (simulates a cold/rate-limited embedder ~30s).
    buildRetrievedActiveModeContextBlock: (params) => { retrievalCalls++; assert.equal(typeof params, 'object'); return new Promise(() => {}); },
  };

  const answerer = new WhatToAnswerLLM(makeLLMHelper(calls), modesManager);

  // WhatToAnswerLLM's budget race deliberately unrefs its timeout so a hung
  // retrieval never keeps the app alive; under `node --test` that leaves zero
  // pending handles, so this harness holds the loop open until the cap fires.
  const keepAlive = setInterval(() => {}, 100);

  const start = Date.now();
  const chunks = [];
  try {
    for await (const chunk of answerer.generateStream('CURRENT_TRANSCRIPT_SENTINEL')) {
      chunks.push(chunk);
    }
  } finally {
    clearInterval(keepAlive);
  }
  const elapsed = Date.now() - start;

  assert.deepEqual(chunks, ['answer'], 'stream still produces an answer');
  assert.equal(calls.length, 1, 'streamChat was reached despite the hung retrieval');
  assert.equal(retrievalCalls, 1, 'the single mode-scoped entry point was called once');
  // Must clear the gate well under the 30s embedder ceiling. The budget is
  // 1500ms; allow generous headroom for slow CI but far below 30s.
  assert.ok(elapsed < 5000, `WTA must not block on the hung embedder; took ${elapsed}ms`);
});

test('a fast retrieval result is used directly (no premature fallback)', async () => {
  const { WhatToAnswerLLM } = require(distWhatToAnswerPath);
  const calls = [];
  let retrievalCalls = 0;

  const modesManager = {
    ...modePromptAccessors,
    buildRetrievedActiveModeContextBlock: async () => { retrievalCalls++; return 'HYBRID_CONTEXT_FAST'; },
  };

  const answerer = new WhatToAnswerLLM(makeLLMHelper(calls), modesManager);
  const chunks = [];
  for await (const chunk of answerer.generateStream('CURRENT_TRANSCRIPT_SENTINEL')) {
    chunks.push(chunk);
  }

  assert.deepEqual(chunks, ['answer']);
  assert.equal(retrievalCalls, 1, 'fast retrieval result is used directly');
  // The retrieved context should have reached the user message (3rd arg is undefined;
  // mode context flows through the assembled packet user message — arg 0).
  assert.match(calls[0][0], /HYBRID_CONTEXT_FAST/, 'retrieved context is included in the prompt');
});
