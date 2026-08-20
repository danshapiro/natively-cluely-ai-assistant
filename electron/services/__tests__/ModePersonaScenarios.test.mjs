// electron/services/__tests__/ModePersonaScenarios.test.mjs
//
// End-to-end scenario suite covering five realistic user stories per
// production mode. Each scenario:
//   1. seeds the mode's documents (loaded from tests/fixtures/modes/*)
//   2. drives a representative query through ModeContextRetriever
//   3. asserts the right chunk was retrieved (sentinel present)
//   4. asserts isolation — no foreign-mode sentinel appears in the
//      formatted context block
//
// The retriever is the lexical one (synchronous, no embeddings). The hybrid
// retriever falls back to lexical when no embedding provider is ready, so
// these assertions also hold for hybrid mode in the test environment.
//
// Task 11: migrated onto the mode-scoped retrieval surface — documents are
// seeded into a real per-scenario document store and retrieval goes through
// `retrieveForMode({ modeId, ... })` (no caller-supplied document lists, no
// legacy blob retrieval source: the mode's User Prompt is pinned by
// ModesManager/ModeDocumentPrompt, not scored by the retriever).
//
// Runs under the Electron Node runtime (ELECTRON_RUN_AS_NODE=1) — the harness
// is SQLite-backed (better-sqlite3 is an Electron-ABI native module); under
// plain node the suite skips.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { runScenario, sqliteAvailable } from '../../../tests/utils/scenarioRunner.mjs';
import { SENTINELS, loadModeFixtureDocuments, foreignSentinels } from '../../../tests/utils/referenceFileFactory.mjs';

const skip = !sqliteAvailable();

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function runWith({ modeFolder, query, transcript }) {
  const modeId = `mode_${modeFolder}`;
  const documents = loadModeFixtureDocuments(modeFolder).map((f) => ({ modeId, ...f }));
  return runScenario({ modes: [{ id: modeId }], documents, modeId, query, transcript });
}

function assertSentinelInRetrieval(result, sentinel) {
  const haystack = result.formattedContext;
  assert.ok(
    haystack.includes(escapeXmlText(sentinel)) || haystack.includes(sentinel),
    `Expected sentinel "${sentinel}" to appear in retrieval. Got chunks:\n${haystack.slice(0, 1200)}`
  );
}

function assertNoForeignSentinels(result, activeMode) {
  const haystack = result.formattedContext;
  for (const phrase of foreignSentinels(activeMode)) {
    // Some foreign sentinels share generic terms (e.g. "Friday"). Only fail
    // when the WHOLE sentinel phrase shows up — that's a true bleed.
    if (haystack.includes(phrase)) {
      assert.fail(
        `Foreign-mode sentinel leaked into ${activeMode} retrieval: "${phrase}"\nHaystack snippet:\n${haystack.slice(0, 1200)}`
      );
    }
  }
}

// The retrieval formatter escapes chunk text through escapeXmlText (plus
// injection neutralization) — for sentinels with apostrophes we have to
// compare to the escaped form too. Keep this in sync with the retriever.
function escapeXmlText(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-mode scenarios — 5 each, deliberately realistic user stories
// ─────────────────────────────────────────────────────────────────────────────

describe('Mode: general — five realistic founder/PM scenarios', () => {
  const folder = 'general';

  test('1. Founder investor call — asks for Q1 ARR', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the Q1 ARR run rate for our pilot',
    });
    assertSentinelInRetrieval(result, SENTINELS.general.arr);
    assertNoForeignSentinels(result, 'general');
  });

  test('2. Customer onboarding call — audio setup question', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'customer asks how to configure their audio device for the first meeting',
    });
    assertSentinelInRetrieval(result, SENTINELS.general.audio);
  });

  test('3. Internal planning call — Q2 priority question', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'walk me through the Q2 priority and themes from our roadmap',
      transcript: 'PM: lets review the Q2 priority — multi-modal copilot beta — and confirm milestone owners.',
    });
    assertSentinelInRetrieval(result, SENTINELS.general.roadmap);
  });

  test('4. Client update call — project codename pull', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'remind me of the project codename Halcyon for the launch brief',
      transcript: 'Client: which codename are we using for the Halcyon project brief?',
    });
    assertSentinelInRetrieval(result, SENTINELS.general.codename);
  });

  test('5. Founder brainstorming — investor sync date recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'when is the investor sync scheduled with Hyperion Partners',
      transcript: 'Founder: remind me when the investor sync with Hyperion Partners is set.',
    });
    assertSentinelInRetrieval(result, SENTINELS.general.investor);
  });
});

describe('Mode: sales — five realistic sales scenarios', () => {
  const folder = 'sales';

  test('1. Pricing objection — Acme discount floor', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'prospect from Acme says price is too high — what discount floor can we offer',
    });
    assertSentinelInRetrieval(result, SENTINELS.sales.discountFloor);
    assertNoForeignSentinels(result, 'sales');
  });

  test('2. Competitor objection — RivalTool comparison', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how do we compare to RivalTool on per-mode documents',
    });
    assertSentinelInRetrieval(result, SENTINELS.sales.competitor);
  });

  test('3. Security question — where are API keys stored', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'security question: where are API keys stored',
    });
    assertSentinelInRetrieval(result, SENTINELS.sales.security);
  });

  test('4. Buying signal — annual seats prompt', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'prospect mentioned rolling out annual seats — what is the buying signal next step',
    });
    assertSentinelInRetrieval(result, SENTINELS.sales.playbook);
  });

  test('5. Pipeline performance — enterprise conversion rate', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what was the enterprise pilot conversion in Q1',
    });
    assertSentinelInRetrieval(result, SENTINELS.sales.pipeline);
  });
});

describe('Mode: recruiting — five realistic recruiting scenarios', () => {
  const folder = 'recruiting';

  test('1. Backend engineer screen — role fit', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what does the backend platform role require around Kafka and PostgreSQL',
    });
    assertSentinelInRetrieval(result, SENTINELS.recruiting.jd);
    assertNoForeignSentinels(result, 'recruiting');
  });

  test('2. Frontend screen — interview scoring rubric', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how do we score candidates on systems design',
    });
    assertSentinelInRetrieval(result, SENTINELS.recruiting.rubric);
  });

  test('3. Compensation concern — Backend L4 band', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the compensation range for a backend L4 hire',
    });
    assertSentinelInRetrieval(result, SENTINELS.recruiting.comp);
  });

  test('4. Visa concern — sponsorship policy', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'candidate asks about visa sponsorship outside the US',
    });
    assertSentinelInRetrieval(result, SENTINELS.recruiting.visa);
  });

  test('5. Weak signal — candidate channel and ATS lookup', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how did candidate ATS-7321 come into our pipeline via referral channel',
      transcript: 'Hiring manager: was candidate ATS-7321 a referral or job board channel?',
    });
    assertSentinelInRetrieval(result, SENTINELS.recruiting.referral);
  });
});

describe('Mode: team-meet — five realistic meeting scenarios', () => {
  const folder = 'team-meet';

  test('1. Sprint planning — owner of TM-204', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'who owns ticket TM-204 due Friday in the sprint backlog',
      transcript: 'Lead: lets walk the sprint backlog — TM-204 owned by Sarah due Friday?',
    });
    assertSentinelInRetrieval(result, SENTINELS['team-meet'].backlog);
    assertNoForeignSentinels(result, 'team-meet');
  });

  test('2. Launch meeting — Sarah & launch checklist', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'who owns the launch checklist for the Halcyon beta',
    });
    assertSentinelInRetrieval(result, SENTINELS['team-meet'].launch);
  });

  test('3. Incident review — INC-119 root cause', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what was the root cause of incident INC-119',
    });
    assertSentinelInRetrieval(result, SENTINELS['team-meet'].incident);
  });

  test('4. Design review — embeddings storage decision', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what did we decide about embeddings storage SQLite sqlite-vec',
      transcript: 'PM: confirm the decision — embeddings storage on SQLite with sqlite-vec, right?',
    });
    assertSentinelInRetrieval(result, SENTINELS['team-meet'].embeddings);
  });

  test('5. Leadership sync — STT outage risk mitigation', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how do we mitigate a third-party STT outage',
    });
    assertSentinelInRetrieval(result, SENTINELS['team-meet'].risk);
  });
});

describe('Mode: looking-for-work — five realistic candidate scenarios', () => {
  const folder = 'looking-for-work';

  test('1. Behavioral — tell me about a project you scaled', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'tell me about a project you built and scaled to many users',
      transcript: 'Interviewer: walk me through a project you built and scaled — PriceX or Iago for example.',
    });
    // Either PriceX or Iago scale sentinel is acceptable here.
    const haystack = result.formattedContext;
    assert.ok(
      haystack.includes(SENTINELS['looking-for-work'].pricex) ||
        haystack.includes(SENTINELS['looking-for-work'].scaled),
      `Expected scaled-project sentinel in retrieval. Got:\n${haystack.slice(0, 1200)}`
    );
    assertNoForeignSentinels(result, 'looking-for-work');
  });

  test('2. Recruiter screen — role at Helio Labs', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'tell me about the AI Product Engineer role at Helio Labs',
    });
    assertSentinelInRetrieval(result, SENTINELS['looking-for-work'].jd);
  });

  test('3. Conflict story — payments vendor escalation', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'tell me about a conflict story you resolved with a payments vendor',
      transcript: 'Interviewer: describe a conflict — perhaps the chargeback story with the payments vendor escalation.',
    });
    assertSentinelInRetrieval(result, SENTINELS['looking-for-work'].conflict);
  });

  test('4. STAR coaching — measurable outcomes anchor', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how should I frame STAR stories to anchor in measurable outcomes',
      transcript: 'Coach: STAR stories should always anchor in measurable outcomes — numbers, comparison, scope.',
    });
    assertSentinelInRetrieval(result, SENTINELS['looking-for-work'].star);
  });

  test('5. Post-offer negotiation — target base recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what target base should I counter with versus my BATNA competing offer',
      transcript: 'Recruiter: what target base salary are you looking for? Candidate notes: target $185k, BATNA competing offer at $180k.',
    });
    assertSentinelInRetrieval(result, SENTINELS['looking-for-work'].negotiation);
  });
});

describe('Mode: technical-interview — five realistic technical scenarios', () => {
  const folder = 'technical-interview';

  test('1. Two-sum-on-sorted-array — problem recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'recall the array problem the interviewer gave me',
    });
    assertSentinelInRetrieval(result, SENTINELS['technical-interview'].arrayProblem);
    assertNoForeignSentinels(result, 'technical-interview');
  });

  test('2. Complexity preference — interviewer style', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the interviewer\'s complexity preference',
    });
    assertSentinelInRetrieval(result, SENTINELS['technical-interview'].prefs);
  });

  test('3. Two-pointer complexity', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the time and space complexity of a two pointer scan',
    });
    assertSentinelInRetrieval(result, SENTINELS['technical-interview'].complexity);
  });

  test('4. System design — sharded throughput cap', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the throughput cap per shard',
    });
    assertSentinelInRetrieval(result, SENTINELS['technical-interview'].systemDesign);
  });

  test('5. Debugging — handler error log', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what does the error log say about the TypeError at handlers.ts:114',
      transcript: 'Interviewer: read the error log — TypeError at handlers.ts:114, what is the bug?',
    });
    assertSentinelInRetrieval(result, SENTINELS['technical-interview'].error);
  });
});

describe('Mode: lecture — five realistic lecture/study scenarios', () => {
  const folder = 'lecture';

  test('1. Exam priority — Green\'s function 12-mark', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'how likely is Greens function on the exam and for how many marks',
    });
    assertSentinelInRetrieval(result, SENTINELS.lecture.examTopic);
    assertNoForeignSentinels(result, 'lecture');
  });

  test('2. Definition — Green\'s function notation', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'definition of green function satisfies LG equals delta',
      transcript: 'Lecturer: the green function definition: G satisfies LG=delta. Memorize this.',
    });
    assertSentinelInRetrieval(result, SENTINELS.lecture.definition);
  });

  test('3. Past question — PYQ-2024-Q3 recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'past year question pyq-2024-q3 solve harmonic boundary problem',
      transcript: 'Student: what did pyq-2024-q3 ask about harmonic boundary problem on a disk?',
    });
    assertSentinelInRetrieval(result, SENTINELS.lecture.pyq);
  });

  test('4. Topic priority — high vs medium', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'which topics are high priority for the exam',
    });
    assertSentinelInRetrieval(result, SENTINELS.lecture.priority);
  });

  test('5. Formula sheet — Laplacian recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the Laplacian formula',
    });
    assertSentinelInRetrieval(result, SENTINELS.lecture.laplacian);
  });
});

// The `negotiation` folder no longer carries salary/offer content (Task 8:
// negotiation as a product concept is gone). It now holds generic custom-mode
// documents (a community-workshop planning mode), exercised here as one more
// per-mode retrieval scenario set.
describe('Mode: workshop planning (negotiation-folder fixtures) — five realistic scenarios', () => {
  const folder = 'negotiation';

  test('1. Venue shortlist — capacity anchor recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'which venue should we pick — Maple Community Hall capacity with ramp access and projector',
    });
    assertSentinelInRetrieval(result, SENTINELS.negotiation.venue); // 'Maple Community Hall capacity 120'
  });

  test('2. Schedule — doors open and badge pickup', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'when do doors open and who handles badge pickup in the schedule',
      transcript: 'Organizer: walk me through the morning slot — doors open and badge pickup first, right?',
    });
    assertSentinelInRetrieval(result, 'Doors open and badge pickup');
  });

  test('3. Budget — AV cap recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the AV budget cap for the workshop and how much is left unallocated',
    });
    assertSentinelInRetrieval(result, SENTINELS.negotiation.budget); // 'AV budget capped at 800 dollars'
  });

  test('4. Roster — volunteer lead recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'who is the volunteerLead for the event roster roles assignee',
      transcript: 'Organizer: who is listed as volunteerLead on the roster and who staffs registration?',
    });
    assertSentinelInRetrieval(result, 'Priya N.');
  });

  test('5. Promo — theme blurb recall', async (t) => {
    if (skip) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const result = await runWith({
      modeFolder: folder,
      query: 'what is the workshop theme in the promo blurb for beginners',
      transcript: 'Attendee: the promo blurb mentions a theme — Accessible Robotics for absolute beginners?',
    });
    assertSentinelInRetrieval(result, SENTINELS.negotiation.promo); // 'Theme: Accessible Robotics'
  });
});
