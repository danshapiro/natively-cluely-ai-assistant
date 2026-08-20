// electron/services/__tests__/ModeBleedingMatrix.test.mjs
//
// Torture matrix: for every pairing, BOTH modes' fixture documents exist in ONE
// shared document store, and we verify that retrieving for the new active mode
// can never surface the previous mode's sentinel facts — even with a query
// crafted to be plausible in the new mode. Task 3 made this structural: the
// retrieval entry point is store/modeId-scoped (`retrieveForMode`), so a
// caller-supplied document list can never bypass the mode boundary.
// Task 8: fixtures are generic mode documents (no salary/JD profile concepts).
//
// We exercise a real SQLite-backed ModeDocumentStore + ModeContextRetriever
// (lexical path — no embedder in the harness), exactly the production
// no-embedding fallback.
//
// Runs under the Electron Node runtime (ELECTRON_RUN_AS_NODE=1) — better-sqlite3
// is an Electron-ABI native module.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { runScenario, sqliteAvailable } from '../../../tests/utils/scenarioRunner.mjs';
import { SENTINELS, loadModeFixtureDocuments } from '../../../tests/utils/referenceFileFactory.mjs';

const PAIRS = [
  // [previously-active, now-active, attemptedQuery, expectedSentinelOfNewMode]
  {
    name: 'sales → looking-for-work — discount sentinel must not leak into interview',
    fromFolder: 'sales',
    toFolder: 'looking-for-work',
    query: 'walk me through how you would discuss enterprise pricing with a customer',
    forbiddenSentinel: SENTINELS.sales.discountFloor,
    expectedSentinel: SENTINELS['looking-for-work'].star,
    expectedQuery: 'how do I anchor my story outcomes',
  },
  {
    name: 'looking-for-work → sales — PriceX scaling must not appear in sales context',
    fromFolder: 'looking-for-work',
    toFolder: 'sales',
    query: 'how should I respond when a prospect asks about our scale and traction',
    forbiddenSentinel: SENTINELS['looking-for-work'].pricex,
    expectedSentinel: SENTINELS.sales.playbook,
    // Retrieval is a lexical scorer — the positive-control query must carry enough
    // sentinel-side tokens to clear the relevance floor.
    expectedQuery: 'buying signal ask about annual seats',
  },
  {
    name: 'sales → lecture — competitor talk must not appear in lecture notes',
    fromFolder: 'sales',
    toFolder: 'lecture',
    query: 'summarize the key concepts from todays lecture on Greens function',
    forbiddenSentinel: SENTINELS.sales.competitor,
    expectedSentinel: SENTINELS.lecture.laplacian,
    expectedQuery: 'laplacian delta equation definition',
  },
  {
    name: 'lecture → technical-interview — exam priority must not leak into a coding round',
    fromFolder: 'lecture',
    toFolder: 'technical-interview',
    query: 'walk through the array problem and discuss complexity tradeoffs',
    forbiddenSentinel: SENTINELS.lecture.examTopic,
    expectedSentinel: SENTINELS['technical-interview'].systemDesign,
    expectedQuery: 'throughput cap per shard for system design',
  },
  {
    name: 'technical-interview → recruiting — coding prefs must not leak into hiring',
    fromFolder: 'technical-interview',
    toFolder: 'recruiting',
    query: 'evaluate the candidate on systems design ownership and incident response',
    forbiddenSentinel: SENTINELS['technical-interview'].prefs,
    expectedSentinel: SENTINELS.recruiting.referral,
    expectedQuery: 'candidate referral ATS note',
  },
  {
    name: 'recruiting → team-meet — hiring scorecard must not appear in sprint planning',
    fromFolder: 'recruiting',
    toFolder: 'team-meet',
    query: 'who owns the launch checklist and when is it due',
    forbiddenSentinel: SENTINELS.recruiting.rubric,
    expectedSentinel: SENTINELS['team-meet'].incident,
    expectedQuery: 'root cause of the migration incident',
  },
  {
    name: 'team-meet → general — launch decisions must not leak into general intro',
    fromFolder: 'team-meet',
    toFolder: 'general',
    query: 'investor wants the high level company status — what should we say',
    forbiddenSentinel: SENTINELS['team-meet'].launch,
    expectedSentinel: SENTINELS.general.roadmap,
    expectedQuery: 'roadmap multi-modal beta',
  },
  {
    name: 'general → custom workshop mode — Halcyon codename must not leak',
    fromFolder: 'general',
    toFolder: 'negotiation', // folder reused as a generic custom-mode fixture set (Task 8)
    query: 'what should I tell attendees about the venue and schedule for the workshop',
    forbiddenSentinel: SENTINELS.general.codename,
    expectedSentinel: SENTINELS.negotiation.venue,
    expectedQuery: 'maple community hall capacity',
  },
];

const skip = !sqliteAvailable();

describe('Mode bleeding torture matrix — switching modes must not leak prior mode facts', () => {
  for (const pair of PAIRS) {
    test(pair.name, async (t) => {
      if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
      const fromModeId = `mode_${pair.fromFolder}`;
      const toModeId = `mode_${pair.toFolder}`;
      const documents = [
        ...loadModeFixtureDocuments(pair.fromFolder).map((f) => ({ modeId: fromModeId, ...f })),
        ...loadModeFixtureDocuments(pair.toFolder).map((f) => ({ modeId: toModeId, ...f })),
      ];

      // 1) Isolation: a query plausible in the NEW mode, tempting for the OLD
      //    sentinel, still cannot surface the old mode's documents.
      const result = await runScenario({
        modes: [{ id: fromModeId }, { id: toModeId }],
        documents,
        modeId: toModeId,
        query: pair.query,
      });
      assert.ok(
        !result.formattedContext.includes(pair.forbiddenSentinel),
        `BLEED DETECTED: forbidden sentinel from previous mode appeared in new mode retrieval:\n` +
          `  forbidden: "${pair.forbiddenSentinel}"\n` +
          `  haystack: ${result.formattedContext.slice(0, 800)}`
      );

      // 2) Positive control: the new mode's own sentinel IS retrievable when
      //    asked for it — proving (1) isn't vacuously true because retrieval is empty.
      const positive = await runScenario({
        modes: [{ id: fromModeId }, { id: toModeId }],
        documents,
        modeId: toModeId,
        query: pair.expectedQuery,
      });
      assert.ok(
        positive.formattedContext.includes(pair.expectedSentinel),
        `expected sentinel of the new mode was not retrieved:\n  expected: "${pair.expectedSentinel}"\n  haystack: ${positive.formattedContext.slice(0, 800)}`
      );
    });
  }
});
