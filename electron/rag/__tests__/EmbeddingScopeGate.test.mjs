// electron/rag/__tests__/EmbeddingScopeGate.test.mjs
//
// Cloud embedding scope enforcement must be payload-provenance-aware and read
// CURRENT settings — not a one-time startup snapshot:
//   1. Per-call gate: embedding calls whose payload carries transcript- or
//      document-derived content require the CURRENT `transcript`/`documents`
//      scope (additive: both when the payload carries both) — a scope disabled
//      after startup must block the already-selected cloud provider.
//   2. Re-resolve on scope change: a providerDataScopes change (with unchanged
//      keys) counts as a config improvement so initialize() re-resolves the
//      provider instead of short-circuiting.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/rag/__tests__/EmbeddingScopeGate.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const cjsRequire = createRequire(import.meta.url);

// Stub electron BEFORE dist imports so SettingsManager lands on a temp dir.
const electronStub = {
  app: {
    getPath: () => electronStub.userData,
    isPackaged: false,
    isReady: () => true,
    getAppPath: () => electronStub.appPath,
    whenReady: async () => {},
  },
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-scope-gate-')),
  appPath: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-scope-gate-app-')),
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch {}

function makeCloudProvider(name) {
  const calls = [];
  return {
    calls,
    name, // 'gemini' | 'openai' — a name the outbound gate treats as cloud
    dimensions: 4,
    space: `${name}:stub:4`,
    isAvailable: async () => true,
    embed: async () => { calls.push('embed'); return [1, 0, 0, 0]; },
    embedBatch: async (texts) => { calls.push('embedBatch'); return texts.map(() => [1, 0, 0, 0]); },
    embedQuery: async () => { calls.push('embedQuery'); return [1, 0, 0, 0]; },
  };
}

async function makePipeline() {
  const epMod = await import(pathToFileURL(path.resolve(repoRoot, 'dist-electron/electron/rag/EmbeddingPipeline.js')).href);
  const vsMod = await import(pathToFileURL(path.resolve(repoRoot, 'dist-electron/electron/rag/VectorStore.js')).href);
  const { EmbeddingPipeline } = epMod;
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iago-scope-gate-db-')), 't.db');
  const Database = cjsRequire('better-sqlite3');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE meetings (id TEXT PRIMARY KEY, is_processed INTEGER DEFAULT 0, embedding_provider TEXT, embedding_dimensions INTEGER, embedding_space TEXT, created_at TEXT);
    CREATE TABLE chunks (id INTEGER PRIMARY KEY, meeting_id TEXT, cleaned_text TEXT, embedding BLOB);
    CREATE TABLE chunk_summaries (meeting_id TEXT PRIMARY KEY, summary_text TEXT, embedding BLOB);
    CREATE TABLE embedding_queue (id INTEGER PRIMARY KEY, meeting_id TEXT, chunk_id INTEGER, status TEXT, retry_count INTEGER DEFAULT 0, error_message TEXT, created_at TEXT DEFAULT (datetime('now')), processed_at TEXT);
  `);
  const vectorStore = new vsMod.VectorStore(db, dbPath, '');
  return new EmbeddingPipeline(db, vectorStore);
}

function setScopes(scopes) {
  const smMod = cjsRequire(path.resolve(repoRoot, 'dist-electron/electron/services/SettingsManager.js'));
  smMod.SettingsManager.getInstance().set('providerDataScopes', scopes);
}

test('per-call provenance gate: current settings block transcript/document payloads to the cloud provider', async () => {
  // The compiled dist bundle inlines its own SettingsManager copy; the
  // singleton loads the settings file on FIRST gate use, so establish the
  // scope state BEFORE the first outbound embed call (production reads the
  // same singleton the IPC handler writes, so there it is truly live).
  setScopes({ documents: false, transcript: false });

  const pipeline = await makePipeline();
  const cloud = makeCloudProvider('gemini');
  // Bypass resolution: assign the selected provider directly (what a live
  // pipeline holds after initialize).
  pipeline.provider = cloud;

  await assert.rejects(() => pipeline.getEmbeddings(['mode document chunk text'], ['documents']),
    /blocked by data scope policy/, 'documents:false blocks document chunk embeddings to cloud');
  await assert.rejects(() => pipeline.getEmbeddingForQuery('transcript-windowed mode query', ['transcript']),
    /blocked by data scope policy/, 'transcript:false blocks transcript-derived query embeddings to cloud');
  await assert.rejects(() => pipeline.getEmbeddings(['doc chunks for live transcript question'], ['documents', 'transcript']),
    /blocked by data scope policy/, 'additive: a both-payload is blocked when EITHER provenance scope is off');
  assert.equal(cloud.calls.length, 0, 'no bytes left for the cloud provider');
  await assert.doesNotReject(() => pipeline.getEmbeddings(['typed question'], ['embeddings']),
    'a payload with only blanket embeddings provenance still flows (embeddings scope enabled)');
  assert.ok(cloud.calls.length > 0, 'allowed payloads actually reach the provider');

  // Offline providers stay on-device — never scope-gated by this check.
  pipeline.provider = makeCloudProvider('local');
  await assert.doesNotReject(() => pipeline.getEmbeddings(['anything'], ['documents', 'transcript']),
    'on-device providers are not blocked by the cloud-payload gate');
});

test('a disabled-embeddings scope change takes effect: initialize() re-resolves without new keys', async () => {
  const pipeline = await makePipeline();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    await pipeline.initialize({ ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: {} });
    await pipeline.initialize({ ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: false } });
  } finally {
    console.log = origLog;
  }
  const initRuns = logs.filter((l) => l.includes('Initializing with config')).length;
  assert.equal(initRuns, 2,
    'a providerDataScopes change with UNCHANGED keys must re-run provider resolution (was: "config unchanged" short-circuit kept the old provider)');
});

test('blanket embeddings scope: embeddings:false blocks EVERY provenance shape to the cloud provider (incl. mode-document indexing)', async () => {
  // The exact finding-17 shape: provenance-scoped payloads allowed, blanket
  // embeddings scope denied. Every production caller shape must be blocked.
  // Scope state is driven through the test seam (scopePolicyOverride): the
  // compiled bundle inlines a second SettingsManager singleton that cannot
  // observe mid-process writes (see the first test's header note).
  let policy = { embeddings: false, documents: true, transcript: true };

  const pipeline = await makePipeline();
  const cloud = makeCloudProvider('gemini');
  pipeline.provider = cloud; // the still-selected stale cloud provider
  pipeline.scopePolicyOverride = () => policy;

  const shapes = [
    ['documents'],                  // ModeHybridRetriever indexDocument / hot-path re-embed
    ['documents', 'transcript'],    // ModeHybridRetriever live-transcript question
    ['transcript'],                 // LiveRAGIndexer / RAGRetriever
    ['embeddings'],                 // default provenance
  ];
  for (const provenance of shapes) {
    await assert.rejects(() => pipeline.getEmbeddings(['mode document chunk text'], provenance),
      /blocked by data scope policy/,
      `embeddings:false must block provenance [${provenance.join(', ')}] — caller must not be able to omit the blanket scope`);
  }
  assert.equal(cloud.calls.length, 0, 'no bytes left the device through ANY provenance shape');

  // State correctness after the settings change is re-resolved: the pipeline's
  // provider must demote off-cloud (ollama down here → bundled local).
  await pipeline.initialize({
    openaiKey: 'sk-test', geminiKey: 'gk-test',
    ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: false },
  });
  assert.ok(!['openai', 'gemini'].includes(pipeline.getActiveProviderName()),
    `after re-resolution with embeddings:false the active provider must be on-device (got ${pipeline.getActiveProviderName()})`);

  // Positive control (c): embeddings allowed + cloud provider → normal dispatch.
  // Re-assign the cloud provider (post-resolution state above is the on-device
  // demotion): the gate must not over-block allowed payloads.
  pipeline.provider = cloud;
  policy = { embeddings: true, documents: true, transcript: true };
  await assert.doesNotReject(() => pipeline.getEmbeddings(['mode document chunk text'], ['documents']),
    'embeddings allowed must still dispatch document payloads to the cloud provider');
  policy = undefined; // scope unset = default allow
  await assert.doesNotReject(() => pipeline.getEmbeddings(['mode document chunk text'], ['documents']),
    'unset embeddings scope must default-allow');
  assert.equal(cloud.calls.filter((c) => c === 'embedBatch').length, 2, 'allowed payloads reached the cloud provider');
});

test('settings-change race: no cloud egress while re-resolution is pending; a stale init completion cannot outrank the latest scope verdict', async () => {
  // Deterministic async control: the compiled pipeline bundle inlines its own
  // EmbeddingProviderResolver copy, so the resolver module cannot be patched
  // from outside — resolution is controlled through the resolveProviderOverride
  // test seam, scope transitions through scopePolicyOverride.
  const cloud = makeCloudProvider('gemini');
  const cloudLate = makeCloudProvider('gemini');
  const onDevice = makeCloudProvider('ollama');  // on-device name: the per-call gate only blocks openai/gemini
  const onDevice2 = makeCloudProvider('ollama');
  const deferreds = [];
  // The pipeline logs race events through the structured ops log; the compiled
  // bundle carries its own TelemetryService copy, so observe the JSONL sink
  // file directly (same seam as ModeRagFallbackTelemetry).
  const telemetryLogPath = path.join(process.cwd(), 'logs', 'telemetry.jsonl');
  const telemetryOffset = fs.existsSync(telemetryLogPath) ? fs.statSync(telemetryLogPath).size : 0;
  const opsEvents = () => {
    if (!fs.existsSync(telemetryLogPath)) return [];
    return fs.readFileSync(telemetryLogPath, 'utf8').slice(telemetryOffset)
      .split('\n').map((l) => { if (!l.trim()) return null; try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  };
  let policy = { embeddings: true };
  const pipeline = await makePipeline();
    // Scope transitions are driven through the test seam: the per-call gate
    // reads the CURRENT policy source per call, so flipping `policy` mirrors an
    // acknowledged SettingsManager write exactly.
    pipeline.scopePolicyOverride = () => policy;
    pipeline.resolveProviderOverride = () => new Promise((res) => deferreds.push({ res }));

    // Baseline: embeddings allowed → cloud provider selected.
    const init1 = pipeline.initialize({ openaiKey: 'sk-x', ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: true } });
    assert.equal(deferreds.length, 1, 'first init starts one resolution');
    deferreds[0].res(cloud);
    await init1;
    assert.equal(pipeline.getActiveProviderName(), 'gemini', 'cloud provider selected while embeddings allowed');

    // User flips embeddings OFF. The write is acknowledged synchronously
    // (SettingsManager.set, mirrored by the seam flip) while provider
    // re-resolution is still pending.
    policy = { embeddings: false };
    const init2 = pipeline.initialize({ openaiKey: 'sk-x', ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: false } });
    assert.equal(deferreds.length, 2, 'scope change started re-resolution');
    assert.equal(pipeline.getActiveProviderName(), 'gemini', 'stale cloud provider still assigned during the async probe window (documented race)');

    // An embedding call landing in that window must fail visibly — never egress
    // through the stale cloud provider.
    await assert.rejects(() => pipeline.getEmbeddings(['confidential mode doc'], ['documents']),
      /blocked by data scope policy/,
      'acknowledged embeddings:false must gate the still-selected cloud provider immediately');
    assert.equal(cloud.calls.length, 0, 'no egress through the stale cloud provider while re-resolution is pending');

    // Re-resolution lands: on-device provider; payloads flow again, locally.
    deferreds[1].res(onDevice);
    await init2;
    assert.equal(pipeline.getActiveProviderName(), 'ollama', 'latest scope verdict demoted the provider off-cloud');
    await pipeline.getEmbeddings(['confidential mode doc'], ['documents']);
    assert.equal(onDevice.calls.filter((c) => c === 'embedBatch').length, 1, 'post-resolution payloads embed on-device');
    assert.equal(cloud.calls.length, 0, 'cloud provider never saw a payload');

    // Latest-wins ordering: an OLDER resolution completing AFTER a newer one
    // must be discarded (init-3 allowed→cloud slow; init-4 denied→on-device fast).
    policy = { embeddings: true };
    const init3 = pipeline.initialize({ openaiKey: 'sk-x', ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: true } });
    policy = { embeddings: false };
    const init4 = pipeline.initialize({ openaiKey: 'sk-x', ollamaUrl: 'http://127.0.0.1:9', providerDataScopes: { embeddings: false } });
    assert.equal(deferreds.length, 4, 'both overlapping resolutions are in flight');
    deferreds[3].res(onDevice2);
    await init4;
    assert.equal(pipeline.getActiveProviderName(), 'ollama', 'newer verdict (embeddings off) applied');
    deferreds[2].res(cloudLate); // stale init-1-of-the-pair completes LAST
    await init3;
    assert.equal(pipeline.getActiveProviderName(), 'ollama',
      'a stale resolution completing late must NOT overwrite the latest scope verdict');
    assert.equal(cloudLate.calls.length, 0, 'the outranked cloud provider is never used');
    assert.ok(opsEvents().some((e) => e?.name === 'embedding_init_stale_resolution_discarded'),
      'stale-resolution discard must be logged through the structured ops log for auditability');
});
