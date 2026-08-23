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

  // Round-10 Finding 2 — marker inference must be anchored to the structural
  // forms production actually emits (<live_transcript>, LATEST QUESTION:,
  // [RECENT TRANSCRIPT] / RECENT TRANSCRIPT: header lines, [INTERVIEWER]:/[ME]:
  // turn labels). A bare case-insensitive TRANSCRIPT substring false-positives
  // on benign prose, falsely denying chat requests under transcript:false.
  test('default system prompt prose containing the word "transcript" is NOT transcript-scoped', () => {
    const { EXECUTION_CONTRACT } = cjsRequire(path.resolve(distDir, 'electron/llm/prompts.js'));
    assert.ok(/transcript/i.test(EXECUTION_CONTRACT), 'control: the default prompt contract must itself contain the word transcript');
    const helper = makeHelperWithScopes({ transcript: false });
    const denied = helper.getDeniedOutboundScopes(EXECUTION_CONTRACT, [], []);
    assert.ok(!denied.includes('transcript'), `benign system-prompt prose must not classify as transcript; denied=${denied.join(',') || '∅'}`);
  });

  test('user questions about transcription are NOT transcript-scoped', () => {
    const helper = makeHelperWithScopes({ transcript: false });
    for (const payload of [
      'how does transcription work in this app?',
      'Can you explain what a meeting transcript is?',
    ]) {
      const denied = helper.getDeniedOutboundScopes(payload, [], []);
      assert.ok(!denied.includes('transcript'), `benign prose misclassified as transcript: "${payload}"; denied=${denied.join(',') || '∅'}`);
    }
  });

  test('the structural RECENT TRANSCRIPT header lines still classify as transcript', () => {
    const helper = makeHelperWithScopes({ transcript: false });
    // SessionTracker.getFullSessionContext shape
    const sessionTrackerShape = '[SESSION HISTORY - EARLIER DISCUSSION]\nearlier\n\n[RECENT TRANSCRIPT]\nMe: hello\nSpeaker 1: hi';
    // MeetingChatOverlay shape
    const overlayShape = 'USER NOTES:\n(none)\nRECENT TRANSCRIPT:\nMe: hello';
    for (const payload of [sessionTrackerShape, overlayShape]) {
      const denied = helper.getDeniedOutboundScopes(payload, [], []);
      assert.ok(denied.includes('transcript'), `structural transcript header must be recognized; denied=${denied.join(',') || '∅'}`);
    }
  });

  // Round-12 Finding 1 — post_call_summary marker inference is the round-10
  // transcript-marker class of bug: it must be anchored to ONLY the structural
  // forms production actually emits when summaries are composed/passed
  // (`<post_call_summary>` tags; the "You are a silent meeting summarizer." /
  // "You are a silent meeting note-taker." opening declarations of the
  // MeetingPersistence summary prompts + GROQ_SUMMARY_JSON_PROMPT —
  // generateMeetingSummary itself needs no inference: it DECLARES
  // ['post_call_summary', 'transcript'] on every payload). A bare
  // case-insensitive "meeting summary" substring false-positives on benign
  // prose — a typed question, a system prompt, or a mode prompt/document
  // describing meeting-summary behavior — falsely routing-local/rejecting
  // requests under a post_call_summary:false policy.
  test('system-prompt prose containing the phrase "meeting summary" is NOT post_call_summary-scoped', () => {
    // System-prompt-shaped prose (mode prompts/documents reach the same scan):
    // the phrase appears, but no summary material is being composed.
    const payload = 'You are a concise interview assistant. If the user asks how their answers will be summarized later, explain that a meeting summary is generated after the call.';
    assert.ok(/meeting summary/i.test(payload), 'control: the benign payload must itself contain the phrase meeting summary');
    const helper = makeHelperWithScopes({ post_call_summary: false });
    const denied = helper.getDeniedOutboundScopes(payload, [], []);
    assert.ok(!denied.includes('post_call_summary'), `benign system-prompt prose must not classify as post_call_summary; denied=${denied.join(',') || '∅'}`);
  });

  test('user questions about meeting summaries are NOT post_call_summary-scoped', () => {
    const helper = makeHelperWithScopes({ post_call_summary: false });
    for (const payload of [
      'How should I structure a meeting summary?',
      'Can you explain what a meeting summary is?',
    ]) {
      const denied = helper.getDeniedOutboundScopes(payload, [], []);
      assert.ok(!denied.includes('post_call_summary'), `benign prose misclassified as post_call_summary: "${payload}"; denied=${denied.join(',') || '∅'}`);
    }
  });

  test('structural post_call_summary markers still classify as post_call_summary', () => {
    const helper = makeHelperWithScopes({ post_call_summary: false });
    for (const payload of [
      // Explicit tag declaration (pair of stripDeniedTaggedLayers' excision).
      '<post_call_summary>Weekly sync — shipped the rollout plan.</post_call_summary>',
      // MeetingPersistence default summary prompt + GROQ_SUMMARY_JSON_PROMPT shape.
      'You are a silent meeting summarizer. Convert this conversation into concise internal meeting notes.',
      // MeetingPersistence mode-specific summary prompt shape.
      'You are a silent meeting note-taker. Extract structured notes from the conversation transcript below.',
    ]) {
      const denied = helper.getDeniedOutboundScopes(payload, [], []);
      assert.ok(denied.includes('post_call_summary'), `structural post_call_summary marker must be recognized: "${payload.slice(0, 60)}"; denied=${denied.join(',') || '∅'}`);
    }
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

// ─────────────────────────────────────────────────────────────────────────────
// Round-10 Finding 1 (CRITICAL) — generateMeetingSummary's only transcript
// signal used to be textual marker inference, but production meeting payloads
// are UNTAGGED raw transcript lines: MeetingPersistence emits `speaker: text`
// (title context + legacy fallback), TranscriptNormalizer emits
// `Me: text` / `Speaker 1: text`, and ChunkSummaryGenerator (via
// generateStructured) sends exactly that. transcript:false +
// post_call_summary:true therefore silently shipped raw meeting transcript to
// cloud providers. The transcript layer is now DECLARED for this path; denied
// transcript must route local (resolvesToLocalProvider) or fail visibly —
// never cloud-dispatch.
// ─────────────────────────────────────────────────────────────────────────────

describe('generateMeetingSummary declares raw transcript material (untagged production payloads)', () => {
  // Exact production shapes: TranscriptNormalizer.formatNormalizedSegment and
  // MeetingPersistence.buildBalancedTranscriptContext / title-context mapping.
  const PROD_NORMALIZED = 'Me: Let us ship the red-letter build on Friday.\nSpeaker 1: Agreed, I will own the changelog.';
  const PROD_SPEAKER_LINES = 'speaker: roadmap looks good\nspeaker: ship on Friday';

  function stubGroqSpy(helper, cloudCalls, content = 'SPY_CLOUD_OK') {
    helper.groqClient = {
      chat: {
        completions: {
          create: async () => {
            cloudCalls.push('groq');
            return { choices: [{ message: { content } }] };
          },
        },
      },
    };
  }

  test('normalized Me:/Speaker 1: payload, transcript:false + post_call_summary:true, no local → visible failure, zero cloud attempts', async () => {
    const helper = makeHelperWithScopes({ transcript: false, post_call_summary: true });
    const cloudCalls = [];
    stubGroqSpy(helper, cloudCalls);
    await assert.rejects(
      () => helper.generateMeetingSummary('Summarize', PROD_NORMALIZED),
      /transcript/,
    );
    assert.deepEqual(cloudCalls, [], 'no cloud provider may be attempted for denied raw transcript');
  });

  test('speaker: text payload, transcript:false + post_call_summary:true, no local → visible failure, zero cloud attempts', async () => {
    const helper = makeHelperWithScopes({ transcript: false, post_call_summary: true });
    const cloudCalls = [];
    stubGroqSpy(helper, cloudCalls);
    await assert.rejects(
      () => helper.generateMeetingSummary('Summarize', PROD_SPEAKER_LINES),
      /transcript/,
    );
    assert.deepEqual(cloudCalls, [], 'no cloud provider may be attempted for denied raw transcript');
  });

  test('legacy marker-wrapped <live_transcript> payload in the same path stays blocked, zero cloud attempts', async () => {
    const helper = makeHelperWithScopes({ transcript: false, post_call_summary: true });
    const cloudCalls = [];
    stubGroqSpy(helper, cloudCalls);
    await assert.rejects(
      () => helper.generateMeetingSummary('Summarize', '<live_transcript>RECENT MEETING</live_transcript>'),
      /transcript/,
    );
    assert.deepEqual(cloudCalls, [], 'marker-wrapped transcript must stay blocked from cloud dispatch');
  });

  test('denied transcript summary routes to local Ollama when the resolution is local', async () => {
    const helper = makeHelperWithScopes({ transcript: false, post_call_summary: true });
    const cloudCalls = [];
    stubGroqSpy(helper, cloudCalls);
    helper.useOllama = true;
    helper.checkOllamaAvailable = async () => true;
    helper.callOllama = async () => 'LOCAL_SUMMARY_OK';
    const result = await helper.generateMeetingSummary('Summarize', PROD_NORMALIZED);
    assert.match(result, /LOCAL_SUMMARY_OK/);
    assert.deepEqual(cloudCalls, [], 'cloud must not be attempted when the denial routes locally');
  });

  test('post_call_summary allowed + transcript allowed → untagged payload dispatches to cloud (positive control)', async () => {
    const helper = makeHelperWithScopes({ transcript: true, post_call_summary: true });
    const cloudCalls = [];
    stubGroqSpy(helper, cloudCalls);
    const result = await helper.generateMeetingSummary('Summarize', PROD_NORMALIZED);
    assert.match(result, /SPY_CLOUD_OK/);
    assert.deepEqual(cloudCalls, ['groq']);
  });
});

describe('chunked summary path (ChunkSummaryGenerator → generateStructured → generateMeetingSummary)', () => {
  const CHUNK = {
    chunkIndex: 0,
    segments: [],
    // TranscriptNormalizer.formatNormalizedSegment output shape.
    text: 'Me: ship the red-letter build on Friday\n[5s] Speaker 1: agreed, changelog is mine',
    charCount: 78,
    tokenEstimate: 20,
    overlapFromPrevious: false,
    timeRange: { startMs: 0, endMs: 12000 },
    segmentIds: [],
  };
  const ATOMS_JSON = JSON.stringify({ brief: 'Rollout plan agreed', topics: ['rollout'] });

  async function loadChunkSummaryGenerator() {
    const mod = await import(pathToFileURL(path.resolve(distDir, 'electron/services/meeting/ChunkSummaryGenerator.js')).href);
    return mod.ChunkSummaryGenerator;
  }

  test('transcript:false + post_call_summary:true: chunk is dropped with zero cloud attempts', async () => {
    const ChunkSummaryGenerator = await loadChunkSummaryGenerator();
    const helper = makeHelperWithScopes({ transcript: false, post_call_summary: true });
    const cloudCalls = [];
    helper.groqClient = {
      chat: {
        completions: {
          create: async () => {
            cloudCalls.push('groq');
            return { choices: [{ message: { content: ATOMS_JSON } }] };
          },
        },
      },
    };
    const generator = new ChunkSummaryGenerator(helper);
    const atoms = await generator.generateAtoms({ chunk: CHUNK, totalChunks: 1 });
    assert.equal(atoms, null, 'denied raw transcript chunk must be dropped, never summarized in the cloud');
    assert.deepEqual(cloudCalls, [], 'no cloud provider may be attempted for denied raw transcript');
  });

  test('transcript:true + post_call_summary:true: chunk atoms dispatch to cloud (positive control)', async () => {
    const ChunkSummaryGenerator = await loadChunkSummaryGenerator();
    const helper = makeHelperWithScopes({ transcript: true, post_call_summary: true });
    const cloudCalls = [];
    helper.groqClient = {
      chat: {
        completions: {
          create: async () => {
            cloudCalls.push('groq');
            return { choices: [{ message: { content: ATOMS_JSON } }] };
          },
        },
      },
    };
    const generator = new ChunkSummaryGenerator(helper);
    const atoms = await generator.generateAtoms({ chunk: CHUNK, totalChunks: 1 });
    assert.ok(atoms, 'allowed chunk must produce atoms');
    assert.equal(atoms.brief, 'Rollout plan agreed');
    assert.deepEqual(cloudCalls, ['groq']);
  });
});
