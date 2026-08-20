// ModesLivePipelineFixture — deterministic, LLM-free coverage of the fixture
// generator, temp runtime schema, and Codex CLI default-model transport used
// by scripts/verify-modes-live-pipeline.mjs (modes/profile unification, Task 10).
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/services/__tests__/ModesLivePipelineFixture.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const libDir = path.join(repoRoot, 'scripts', 'lib', 'modes-live');

const fixtureMod = await import(pathToFileURL(path.join(libDir, 'fixture.mjs')).href);
const tempDbMod = await import(pathToFileURL(path.join(libDir, 'tempRuntimeDb.mjs')).href);
const captureMod = await import(pathToFileURL(path.join(libDir, 'codexCapture.mjs')).href);

const { buildModesLivePipelineFixture } = fixtureMod;
const {
  createModesLivePipelineTempDb,
  createModeDocumentStoreForTempDb,
  seedLivePipelineMode,
} = tempDbMod;
const { captureCodexCliArgsFromLLMHelper } = captureMod;

// Self-skip under a runner whose ABI cannot load the native module (plain
// node). Precedent: ModeDocumentStore.test.mjs / ModeDataSafetyMigration.
const sqliteAvailable = (() => {
  try {
    const req = createRequire(import.meta.url);
    const Database = req('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch { return false; }
})();

// ── Generator geometry: the fixture must be crafted so that a fixed 12-turn
// transcript collapse (or a 120s hot-context eviction) provably drops the
// observing sentinels. This test defines the contract the live script drives.
test('large generated mode fixture contains pinned, retrieved, and recent transcript sentinels', () => {
  const fixture = buildModesLivePipelineFixture({
    turns: 900,
    answerContextWindowSeconds: 420,
    fastGateWindowSeconds: 300,
    retrievalQueryWindowSeconds: 360,
  });
  assert.ok(fixture.transcript.length > 100_000);
  assert.match(fixture.pinnedDocuments[0].content, /PINNED_SECRET_RAVENLOFT_BLUE/);
  assert.match(fixture.pinnedDocuments[0].content, /PINNED_SECRET_RAVENLOFT_BLUE_TAIL/);
  assert.match(fixture.unpinnedDocuments[0].content, /OBSIDIAN_PORTCULLIS/);
  assert.match(fixture.unpinnedDocuments[0].content, /UNPINNED_FULL_ONLY_FALSE_LEAD/);
  assert.ok(fixture.recentTranscriptClue.turnsFromEnd > 12, 'recent clue must catch fixed 12-turn caps');
  assert.ok(fixture.recentTranscriptClue.ageSeconds < fixture.transcriptPolicy.answerContextWindowSeconds);
  assert.ok(fixture.staleTranscriptFalseLead.ageSeconds > fixture.transcriptPolicy.answerContextWindowSeconds);
  assert.ok(fixture.transcriptPolicy.fastGateWindowSeconds > 120);
  assert.ok(fixture.fastGateClue.turnsFromEnd > 12, 'fast gate clue must catch fixed 12-turn caps');
  assert.ok(fixture.fastGateClue.ageSeconds > 120, 'fast gate clue must catch SessionTracker 120s context eviction');
  assert.ok(fixture.fastGateClue.ageSeconds < fixture.transcriptPolicy.fastGateWindowSeconds);
  assert.ok(fixture.fastGateFalseLead.ageSeconds > fixture.transcriptPolicy.fastGateWindowSeconds);
  assert.ok(fixture.transcriptPolicy.retrievalQueryWindowSeconds > 120);
  assert.ok(fixture.retrievalQueryClue.turnsFromEnd > 12, 'retrieval clue must catch fixed 12-turn caps');
  assert.ok(fixture.retrievalQueryClue.ageSeconds > 120, 'retrieval clue must catch short context eviction');
  assert.ok(fixture.retrievalQueryClue.ageSeconds < fixture.transcriptPolicy.retrievalQueryWindowSeconds);
  assert.ok(fixture.retrievalFalseLead.ageSeconds > fixture.transcriptPolicy.retrievalQueryWindowSeconds);
  // Boundary band: inside the answer window, outside the retrieval window —
  // the leak probe for the retrieval-query contract.
  assert.ok(fixture.retrievalBoundaryClue.ageSeconds > fixture.transcriptPolicy.retrievalQueryWindowSeconds,
    'boundary clue must sit OUTSIDE the retrieval window');
  assert.ok(fixture.retrievalBoundaryClue.ageSeconds < fixture.transcriptPolicy.answerContextWindowSeconds,
    'boundary clue must sit INSIDE the answer window');
  assert.ok(fixture.retrievalBoundaryClue.turnsFromEnd > 12, 'boundary clue must catch fixed 12-turn caps');
  assert.match(fixture.unpinnedDocuments[2].content, /BOUNDARY_FULCRUM_CODEX_SENTRY/,
    'the boundary bridge document carries the boundary sentinel');
  assert.match(fixture.transcript, /retrieval_boundary_leak_clue/i,
    'the boundary clue is in the joined transcript');
  assert.doesNotMatch(fixture.recentQuestion, /portcullis|obsidian/i, 'final question must be ambiguous without retrieval-window transcript');
});

// ── Codex CLI default-model regression through the same LLMHelper ->
// CodexCliService observer path the live script uses. The fake binary keeps
// this deterministic and offline (same mock-binary pattern as
// CodexCliService.test.mjs).
test('useCliDefaultModel omits --model through LLMHelper -> CodexCliService', async () => {
  const captured = await captureCodexCliArgsFromLLMHelper({
    codexConfig: { enabled: true, path: 'codex', model: '', useCliDefaultModel: true },
    prompt: 'Return {"ok":true}',
  });
  assert.ok(!captured.args.includes('--model'), 'intentional CLI-default model path must omit --model');
  assert.equal(captured.usedCliDefaultModel, true);
  assert.match(captured.stdin, /Return \{"ok":true\}/);
});

test('empty model WITHOUT useCliDefaultModel still falls back to the app default', async () => {
  const captured = await captureCodexCliArgsFromLLMHelper({
    codexConfig: { enabled: true, path: 'codex', model: '' },
    prompt: 'Return {"ok":true}',
  });
  assert.ok(captured.args.includes('--model'), 'ordinary app settings must keep the app-default --model fallback');
  assert.notEqual(captured.args[captured.args.indexOf('--model') + 1] ?? '', '');
  assert.equal(captured.usedCliDefaultModel, false);
});

// ── Temp runtime schema regression: catches SQLite foreign-key failures
// before the live script runs. mode_documents.mode_id REFERENCES modes(id),
// so documents must never precede the seeded parent mode row.
test('temp runtime schema seeds mode before documents (FK enforced)', (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const db = createModesLivePipelineTempDb();
  const store = createModeDocumentStoreForTempDb(db);
  const mode = seedLivePipelineMode(db, buildModesLivePipelineFixture({ turns: 20 }).modeSettings);
  const doc = store.addDocument({
    modeId: mode.id,
    displayName: 'rules.md',
    content: 'OBSIDIAN_PORTCULLIS',
    pinned: false,
  });
  assert.equal(doc.ok, true, `addDocument failed: ${doc.ok ? '' : doc.error?.message}`);
  assert.equal(doc.value.modeId, mode.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM modes WHERE id = ?').get(mode.id).n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_documents WHERE mode_id = ?').get(mode.id).n, 1);
});
