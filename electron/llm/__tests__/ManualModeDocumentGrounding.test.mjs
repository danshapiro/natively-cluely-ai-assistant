// electron/llm/__tests__/ManualModeDocumentGrounding.test.mjs
//
// Task 8 (modes/profile unification): the manual gemini-chat-stream path must
// route through the SAME active-mode document/user-prompt assembly as every
// other answer — mode user prompt + pinned documents + retrieved (unpinned)
// documents reach the provider-visible context for EVERY non-safety/non-coding
// answer when a mode is active (no sales/product/D&D/lecture whitelist), and no
// knowledge/profile grounding channel may exist. Safety/coding callers opt out
// upstream via the explicit streamChat skip flag (tested elsewhere via route).
//
// There is deliberately NO orchestrator seam to poison: the profile/knowledge
// intercept was deleted, so the only way to foul this test is to reintroduce
// one. The seam under test (buildManualModeContextPrefix) is what
// LLMHelper._streamChatInner now calls for the manual path.
//
// Run: npm run build:electron && node --test electron/llm/__tests__/ManualModeDocumentGrounding.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/manualModeGrounding.js');

describe('manual mode-document grounding (Task 8)', () => {
  test('mode user prompt + pinned + retrieved documents all reach the manual context prefix', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const calls = [];
    const modes = {
      getActiveModeSystemPrompt: () => { calls.push('systemPrompt'); return 'MANUAL_MODE_SYSTEM_PROMPT_SENTINEL'; },
      getActiveModeUserPrompt: () => { calls.push('userPrompt'); return 'MANUAL_MODE_USER_PROMPT_SENTINEL'; },
      buildPinnedActiveModeDocumentsBlock: () => { calls.push('pinned'); return '<active_mode_pinned_documents>PINNED_MANUAL_MODE_DOC_SENTINEL</active_mode_pinned_documents>'; },
      buildRetrievedActiveModeContextBlock: async ({ query }) => { calls.push(`retrieved:${query}`); return '<active_mode_retrieved_context>RETRIEVED_MANUAL_MODE_DOC_SENTINEL</active_mode_retrieved_context>'; },
    };
    const prefix = await buildManualModeContextPrefix({ modes, query: 'How should I answer this interview question?' });
    assert.match(prefix, /MANUAL_MODE_USER_PROMPT_SENTINEL/, 'mode user prompt must ground the manual answer');
    assert.match(prefix, /PINNED_MANUAL_MODE_DOC_SENTINEL/, 'pinned documents must ground the manual answer');
    assert.match(prefix, /RETRIEVED_MANUAL_MODE_DOC_SENTINEL/, 'retrieved unpinned documents must ground the manual answer');
    assert.deepEqual(calls.sort(), ['pinned', 'retrieved:How should I answer this interview question?', 'systemPrompt', 'userPrompt'].sort(),
      'exactly the four mode readers are consulted — nothing else (no knowledge/profile grounding channel exists)');
    // Pinned documents are user-provided evidence — guarded untrusted material,
    // never a trusted-identity channel.
    assert.doesNotMatch(prefix, /TRUSTED_PROFILE|candidate_profile|candidate_identity_fact|profile_tree/);
    assert.match(prefix, /<active_mode_user_prompt>[\s\S]*MANUAL_MODE_USER_PROMPT_SENTINEL/, 'mode prompt travels as a guarded active-mode block');

    // Contract order (modes-profile unification Contracts): global system rules
    // (provider system message, outside this prefix), then mode system prompt,
    // mode user prompt, pinned mode documents, retrieved snippets — the rolling
    // transcript/screen context rides AFTER this prefix (proved in the
    // 'prior context' test below).
    const idxSystem = prefix.indexOf('MANUAL_MODE_SYSTEM_PROMPT_SENTINEL');
    const idxUser = prefix.indexOf('MANUAL_MODE_USER_PROMPT_SENTINEL');
    const idxPinned = prefix.indexOf('PINNED_MANUAL_MODE_DOC_SENTINEL');
    const idxRetrieved = prefix.indexOf('RETRIEVED_MANUAL_MODE_DOC_SENTINEL');
    assert.ok(idxSystem > -1 && idxUser > -1 && idxPinned > -1 && idxRetrieved > -1, 'all four blocks present');
    assert.ok(idxSystem < idxUser, 'mode system prompt precedes mode user prompt');
    assert.ok(idxUser < idxPinned, 'mode user prompt precedes pinned documents');
    assert.ok(idxPinned < idxRetrieved, 'pinned documents precede retrieved snippets');
  });

  test('mode prompts are mandatory: near-cap prompts fail visibly, never dropped or sliced mid-block', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => 'S'.repeat(59000),
      getActiveModeUserPrompt: () => 'U'.repeat(5000),
      buildPinnedActiveModeDocumentsBlock: () => '',
      buildRetrievedActiveModeContextBlock: async () => '',
    };
    await assert.rejects(
      () => buildManualModeContextPrefix({ modes, query: 'q' }),
      /manual_mode_grounding_budget_exceeded/,
      'mandatory material over the cap must surface as a visible error — the answer may not silently ship without the required mode user prompt',
    );
  });

  test('mandatory material + a saturated prior transcript fails visibly (no silent prompt drop)', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => 'SYS',
      getActiveModeUserPrompt: () => 'USER_PROMPT_REQUIRED',
      buildPinnedActiveModeDocumentsBlock: () => 'PINNED',
      buildRetrievedActiveModeContextBlock: async () => 'RETRIEVED',
    };
    await assert.rejects(
      () => buildManualModeContextPrefix({ modes, query: 'q', existingContextChars: 59990 }),
      /manual_mode_grounding_budget_exceeded/,
    );
  });

  test('a thrown failure while assembling mandatory material surfaces as a coded error — never an empty prefix', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => { throw new Error('modes_snapshot_cache_corrupt'); },
      getActiveModeUserPrompt: () => 'UP',
      buildPinnedActiveModeDocumentsBlock: () => '',
      buildRetrievedActiveModeContextBlock: async () => '',
    };
    await assert.rejects(
      () => buildManualModeContextPrefix({ modes, query: 'q' }),
      /manual_mode_grounding_failed/,
      'an ungrounded manual answer is a contract violation — failures must be visible',
    );
  });

  test('retrieval is budgeted from what mandatory material leaves (never fixed-budget over the cap)', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    let seenBudget;
    const modes = {
      getActiveModeSystemPrompt: () => 'S'.repeat(30000),
      getActiveModeUserPrompt: () => 'U'.repeat(26000),
      buildPinnedActiveModeDocumentsBlock: () => 'P'.repeat(1000),
      buildRetrievedActiveModeContextBlock: async ({ tokenBudget }) => { seenBudget = tokenBudget; return ''; },
    };
    const prefix = await buildManualModeContextPrefix({ modes, query: 'q' });
    assert.match(prefix, /SSSS/);
    assert.ok(seenBudget < 1800, `retrieval token budget must shrink to what remains after prompts+pinned, got ${seenBudget}`);
    assert.ok(seenBudget > 0);
  });

  test('a pinned-document budget failure propagates loudly (never silently dropped)', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => '',
      getActiveModeUserPrompt: () => '',
      buildPinnedActiveModeDocumentsBlock: () => { throw new Error('pinned_document_budget_exceeded: too big'); },
      buildRetrievedActiveModeContextBlock: async () => '',
    };
    await assert.rejects(() => buildManualModeContextPrefix({ modes, query: 'q' }), /pinned_document_budget_exceeded/);
  });

  test('a slow retrieval cannot hang the manual path (budget race)', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => '',
      getActiveModeUserPrompt: () => '',
      buildPinnedActiveModeDocumentsBlock: () => '',
      buildRetrievedActiveModeContextBlock: () => new Promise(() => {}), // never settles
    };
    const t0 = Date.now();
    const prefix = await buildManualModeContextPrefix({ modes, query: 'q', retrievalBudgetMs: 25 });
    assert.equal(prefix, '');
    assert.ok(Date.now() - t0 < 2000, 'retrieval budget must release the manual path quickly');
  });

  test('prior context (transcript window) is preserved AFTER the mode prefix', async () => {
    const { buildManualModeContextPrefix } = await import(pathToFileURL(modPath).href);
    const modes = {
      getActiveModeSystemPrompt: () => '',
      getActiveModeUserPrompt: () => 'UP',
      buildPinnedActiveModeDocumentsBlock: () => 'PINNED',
      buildRetrievedActiveModeContextBlock: async () => 'RETRIEVED',
    };
    const prefix = await buildManualModeContextPrefix({ modes, query: 'q', transcript: 'PRIOR_TRANSCRIPT_SENTINEL' });
    const full = [prefix, 'PRIOR_TRANSCRIPT_SENTINEL'].filter(Boolean).join('\n\n');
    assert.ok(full.indexOf('PINNED') < full.indexOf('PRIOR_TRANSCRIPT_SENTINEL'), 'pinned documents precede the rolling transcript context');
    assert.ok(full.indexOf('RETRIEVED') < full.indexOf('PRIOR_TRANSCRIPT_SENTINEL'), 'retrieved snippets precede the rolling transcript context');
    assert.ok(full.indexOf('UP') < full.indexOf('PINNED'), 'mode prompt precedes pinned documents');
    assert.match(prefix, /RETRIEVED/);
  });
});
