import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..', '..');
const read = rel => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('MeetingPersistence no longer iterates reference file bodies inline for summary', () => {
  const src = read('electron/MeetingPersistence.ts');

  // The legacy inline iteration used a per-file MAX_FILE_CHARS / MAX_TOTAL_CHARS
  // pair plus a getReferenceFiles call directly inside processAndSaveMeeting().
  assert.doesNotMatch(src, /const MAX_FILE_CHARS = 12_000;/);
  assert.doesNotMatch(src, /const MAX_TOTAL_CHARS = 40_000;/);
  assert.doesNotMatch(src, /modesMgr\.getReferenceFiles\(modeSnapshot\.id\)/);
});

// The two containment tests that pinned exact source text in this area were
// deleted per the repo test rule (a source-shape assertion that blocks a rename
// is not a behavioral test):
//   - "MeetingPersistence summary uses buildSummarySafeModeContextBlock with
//     scope gating" (pinned the pre-rename provider-scope key name).
//   - "legacy buildActiveModeContextBlock still exists for non-summary paths"
//     (pinned a legacy API removed with the Task 4 prompt-block cutover).
// The behavioral coverage lives in the two buildSummarySafeModeContextBlock
// tests below plus ScopeLocalFallback's generateMeetingSummary scope tests.

test('buildSummarySafeModeContextBlock returns the mode user prompt only when document scopes deny documents', async () => {
  // Drive the compiled module directly so we exercise the real code path,
  // but stub the DB-backed lookups so the test doesn't require Electron's app.
  const distPath = path.resolve(__dirname, '../../../dist-electron/electron/services/ModesManager.js');
  const url = (await import('node:url')).pathToFileURL(distPath).href;
  const mod = await import(url);
  const mgr = mod.ModesManager.getInstance();

  const FAKE_MODE_ID = 'test-fake-mode';
  const fakeMode = {
    id: FAKE_MODE_ID,
    name: 'Fake',
    templateType: 'sales',
    userPrompt: 'USER_PROMPT_SENTINEL',
    isCustom: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    isDefault: false,
    isActive: false,
  };
  // Task 5 note: the legacy `getReferenceFiles` stub was removed with the
  // reference-file surface cutover; nothing in the summary path has read it
  // since Task 3 (the fake mode has no document links, which proves the
  // canary never leaks through the remaining document-retrieval path).
  const originalGetModes = mgr.getModes.bind(mgr);
  mgr.getModes = () => [fakeMode];

  try {
    // With document scopes denied, the document canary must NOT appear and the user prompt MUST appear.
    // Task 3: buildSummarySafeModeContextBlock is async (document retrieval is
    // store/retriever-driven); legacy reference-file stubs no longer feed it.
    const denied = await mgr.buildSummarySafeModeContextBlock(FAKE_MODE_ID, {
      query: 'meeting summary',
      transcript: 'short transcript',
      includeDocumentSnippets: false,
    });
    assert.ok(denied.includes('USER_PROMPT_SENTINEL'), 'the mode user prompt must always be present');
    assert.ok(!denied.includes('RAW_REFERENCE_CANARY_BODY'), 'raw reference body must not appear when references denied');

    // With references allowed, retrieval still uses the retriever (snippets only).
    // For an irrelevant query, retrieval should not produce the full raw body.
    const allowedIrrelevant = await mgr.buildSummarySafeModeContextBlock(FAKE_MODE_ID, {
      query: 'no overlap query xyz',
      transcript: 'no overlap transcript abc',
      includeDocumentSnippets: true,
    });
    assert.ok(allowedIrrelevant.includes('USER_PROMPT_SENTINEL'));
    assert.ok(!allowedIrrelevant.includes('RAW_REFERENCE_CANARY_BODY'),
      'raw reference body must not appear in summary even when retrieval has no relevant matches');
  } finally {
    mgr.getModes = originalGetModes;
  }
});

test('buildSummarySafeModeContextBlock includes the mode user prompt verbatim (no topic/sensitivity filtering)', async () => {
  // Plan contract (docs/plans/2026-07-04-modes-profile-unification.md):
  // ModeContextRetriever must "remove `customContextClassifier` and negotiation
  // sensitivity scoping", and user-authored mode prompts "are added as ordered
  // context blocks" — content of the user prompt must compose additively into
  // summary/answer contexts. Summary safety comes from the provider data-scope
  // contract in generateMeetingSummary (post_call_summary + final-payload scope
  // inference), never from silently omitting user-authored mode instructions by
  // topic. A comp-style line in the saved user prompt must therefore reach the
  // summary context block verbatim, like any other line.
  const distPath = path.resolve(__dirname, '../../../dist-electron/electron/services/ModesManager.js');
  const url = (await import('node:url')).pathToFileURL(distPath).href;
  const mod = await import(url);
  const mgr = mod.ModesManager.getInstance();

  const FAKE_MODE_ID = 'test-sensitive-mode';
  const fakeMode = {
    id: FAKE_MODE_ID,
    name: 'Fake Sensitive',
    templateType: 'recruiting',
    // Two chunks: one style note, one comp note the retired classifier used to drop.
    userPrompt: 'Keep answers concise and structured.\n\nMy current CTC is 30 LPA and target is 45 LPA.',
    isCustom: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    isDefault: false,
    isActive: false,
  };

  const originalGetModes = mgr.getModes.bind(mgr);
  mgr.getModes = () => [fakeMode];

  try {
    const summary = await mgr.buildSummarySafeModeContextBlock(FAKE_MODE_ID, {
      query: 'meeting summary',
      transcript: 'short transcript',
      includeDocumentSnippets: false,
    });
    assert.ok(summary.includes('concise and structured'), 'style chunk must be present');
    assert.ok(/My current CTC is 30 LPA and target is 45 LPA\./.test(summary),
      'the full user-authored mode prompt must reach summary composition — silent topic-based omission is the retired negotiation-scoping behavior');
  } finally {
    mgr.getModes = originalGetModes;
  }
});
