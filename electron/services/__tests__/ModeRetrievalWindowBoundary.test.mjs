// ModeRetrievalWindowBoundary — the saved retrievalQueryWindowSeconds is the
// authoritative boundary for the ENTIRE document-retrieval scoring input.
//
// A transcript clue aged INSIDE the answer window but OUTSIDE the retrieval
// window (the boundary band) must:
//   1. ride the assembled answer prompt (it belongs to the answer window), and
//   2. NEVER reach the retrieval scoring input — neither as the query nor as
//      any transcript the retriever folds into the query before scoring — so
//      it can never select a document snippet.
//
// Drive: the REAL SessionTracker + IntelligenceEngine + ModesManager runtime
// on a temp SQLite DB (same guarded-global harness as
// scripts/verify-modes-live-pipeline.mjs), the REAL ModeContextRetriever
// wrapped only to record the combined input the retrievers score
// (`${query}\n${transcript}` — exactly what ModeContextRetriever and
// ModeHybridRetriever concatenate), and the Codex CLI request observer in
// record-only mode against a fake codex binary (deterministic/offline —
// unlike the verifier's pre-spawn abort, the completed fake spawn leaves no
// dangling spawn handles).
//
// The intent-classifier SLM worker (worker_threads singleton, 30s per-request
// timeout, never terminated) would keep this process alive past teardown, so
// the test stubs worker_threads: the fake worker rejects each request
// immediately and the classifier takes its documented regex/short-circuit
// fallback — the transcript-window and retrieval surfaces under test are
// untouched.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/services/__tests__/ModeRetrievalWindowBoundary.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const libDir = path.join(repoRoot, 'scripts', 'lib', 'modes-live');

// worker_threads stub — installed BEFORE any dist bundle is required (the
// bundled IntentClassifier resolves `Worker` at bundle init).
class FakeWorker {
  #handlers = { message: [], error: [], exit: [] };
  on(event, fn) { (this.#handlers[event] ??= []).push(fn); return this; }
  postMessage(msg) {
    queueMicrotask(() => {
      for (const fn of this.#handlers.message) {
        fn({ type: msg?.type, requestId: msg?.requestId, error: 'worker_threads stubbed in test' });
      }
    });
  }
  terminate() { return Promise.resolve(0); }
}
const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === 'worker_threads') {
    return { Worker: FakeWorker, isMainThread: true, parentPort: null, workerData: null };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { buildModesLivePipelineFixture, SENTINELS } = await import(pathToFileURL(path.join(libDir, 'fixture.mjs')).href);
const {
  createModesLivePipelineTempDb,
  createModeDocumentStoreForTempDb,
  seedLivePipelineMode,
  makeModesRuntimeDeps,
} = await import(pathToFileURL(path.join(libDir, 'tempRuntimeDb.mjs')).href);
const { OBSERVER_GLOBAL, writeFakeCodexBinary } = await import(pathToFileURL(path.join(libDir, 'codexCapture.mjs')).href);

const sqliteAvailable = (() => {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch { return false; }
})();

const RETRIEVED_BLOCK = /<active_mode_retrieved_context[\s\S]*?<\/active_mode_retrieved_context>/;
const FAKE_ANSWER = JSON.stringify({
  usesPinnedSecret: true,
  usesRetrievedPortcullisDoc: true,
  usesRecentTranscript: true,
  usesStaleTranscript: false,
  dmAdvice: 'Ruling: the sealed gate mechanism holds; mind the portcullis ruling and pacing.',
});

function distEntry(rel) {
  return path.join(repoRoot, 'dist-electron', 'electron', ...rel.split('/'));
}

test('document retrieval scores ONLY the retrieval window: an answer-window-only clue cannot select a document snippet', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const fixture = buildModesLivePipelineFixture({
    turns: 900,
    answerContextWindowSeconds: 420,
    fastGateWindowSeconds: 300,
    retrievalQueryWindowSeconds: 360,
  });
  // Geometry sanity (the fixture test owns the full contract): the probe sits
  // strictly between the two windows.
  assert.ok(fixture.retrievalBoundaryClue.ageSeconds > fixture.transcriptPolicy.retrievalQueryWindowSeconds);
  assert.ok(fixture.retrievalBoundaryClue.ageSeconds < fixture.transcriptPolicy.answerContextWindowSeconds);

  const db = createModesLivePipelineTempDb();
  const mode = seedLivePipelineMode(db, fixture.modeSettings);
  const docStore = createModeDocumentStoreForTempDb(db);
  for (const doc of [...fixture.pinnedDocuments, ...fixture.unpinnedDocuments]) {
    const result = docStore.addDocument({ modeId: mode.id, displayName: doc.displayName, content: doc.content, pinned: doc.pinned });
    assert.equal(result.ok, true, `document seeding failed for ${doc.displayName}`);
  }

  // Real retriever over the injected store; the wrapper ONLY records the
  // input the retriever is about to score (query + transcript — the fields
  // both retrievers concatenate before scoring).
  const { ModeContextRetriever } = require(distEntry('services/ModeContextRetriever.js'));
  const retriever = new ModeContextRetriever({ documentStore: docStore });
  const retrievalCalls = [];
  const origRetrieveForMode = retriever.retrieveForMode.bind(retriever);
  retriever.retrieveForMode = async (params) => {
    retrievalCalls.push({ query: String(params?.query ?? ''), transcript: String(params?.transcript ?? '') });
    return origRetrieveForMode(params);
  };

  globalThis.__iagoModesLiveRuntimeDeps = { ...makeModesRuntimeDeps(db), documentStore: docStore, retriever };
  let engine = null;
  let fakeBin = null;
  try {
    const { SessionTracker } = require(distEntry('SessionTracker.js'));
    const { LLMHelper } = require(distEntry('LLMHelper.js'));
    const { IntelligenceEngine } = require(distEntry('IntelligenceEngine.js'));
    const session = new SessionTracker();
    const llmHelper = new LLMHelper();
    fakeBin = writeFakeCodexBinary(FAKE_ANSWER);
    llmHelper.setModel('codex-cli:');
    llmHelper.setCodexCliConfig({ enabled: true, path: fakeBin, model: '', useCliDefaultModel: true, timeoutMs: 30_000 });
    engine = new IntelligenceEngine(llmHelper, session);

    for (const turn of fixture.turns) {
      engine.handleTranscript({ speaker: turn.speaker, text: turn.text, timestamp: turn.timestamp, final: true, confidence: 0.95 });
    }

    // Answer leg: capture the exact provider request via the record-only
    // observer; the fake binary completes the transport deterministically.
    let packet = null;
    globalThis[OBSERVER_GLOBAL] = (obs) => { packet = obs; };
    try {
      await engine.runWhatShouldISay(fixture.recentQuestion, 0.92, undefined, { skipCooldown: true });
    } finally {
      delete globalThis[OBSERVER_GLOBAL];
    }

    assert.ok(packet, 'answer leg must reach the provider request observer — harness is degenerate otherwise');
    assert.ok(retrievalCalls.length > 0, 'answer leg must run mode retrieval — assertions about its input would be vacuous otherwise');

    // The COMBINED input the retriever actually scores: both retrievers fold
    // `transcript` into the query text before tokenizing, so the constraint is
    // on the concatenation, not on either field alone.
    const call = retrievalCalls[retrievalCalls.length - 1];
    const combinedRetrievalInput = `${call.query}\n${call.transcript}`;

    // Non-vacuity: the boundary clue IS in the assembled answer prompt — it
    // sits inside the saved answer window, so the answer path must carry it.
    assert.match(packet.stdin, /retrieval_boundary_leak_clue/i,
      'boundary clue lives inside the answer window — the answer prompt must carry it');

    // The retrieval-window contract on the real scoring input.
    assert.match(combinedRetrievalInput, /retrieval_query_clue/i,
      'sanity: the retrieval-window clue reaches the scoring input');
    assert.match(combinedRetrievalInput, /obsidian portcullis/i,
      'sanity: the retrieval-window clue vocabulary reaches the scoring input');
    assert.doesNotMatch(combinedRetrievalInput, /retrieval_stale_false_lead/i,
      'the beyond-window false lead stays out of the scoring input');
    assert.doesNotMatch(combinedRetrievalInput, /retrieval_boundary_leak_clue/i,
      'an answer-window-only clue must never reach the retrieval scoring input');

    // Selection consequence: the boundary clue's bridge document (its words
    // occur NOWHERE else in the transcript or documents) must not be selected
    // into the prompt, while the legitimately-clued document still is.
    const retrievedBlock = packet.stdin.match(RETRIEVED_BLOCK)?.[0] ?? '';
    assert.ok(retrievedBlock.length > 0, 'the prompt must carry a retrieved-context block (retrieval ran)');
    assert.match(retrievedBlock, /OBSIDIAN_PORTCULLIS/, 'the retrieval-window clue selects its bridge document');
    assert.doesNotMatch(retrievedBlock, /BOUNDARY_FULCRUM_CODEX_SENTRY/, 'the boundary clue must not select its document snippet');
    assert.doesNotMatch(packet.stdin, /BOUNDARY_FULCRUM_CODEX_SENTRY/, 'the boundary document never enters the prompt at all');
  } finally {
    Module._load = originalLoad;
    try { engine?.stopSilenceTimer?.(); } catch { /* best effort */ }
    delete globalThis.__iagoModesLiveRuntimeDeps;
    if (fakeBin) { try { require('node:fs').unlinkSync(fakeBin); } catch { /* best effort */ } }
    try { db.close(); } catch { /* best effort */ }
  }
});
