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
    CREATE TABLE meetings (id TEXT PRIMARY KEY, embedding_provider TEXT, embedding_dimensions INTEGER, embedding_space TEXT);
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
