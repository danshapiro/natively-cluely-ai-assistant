// PHASE 19 — Rollout + backward compatibility. Verifies every feature flag defaults
// OFF (old behavior preserved), can be enabled independently, and the memory provider
// falls back to Noop when its flag is off — the app works in both states.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isIntelligenceFlagEnabled,
  intelligenceFlagSnapshot,
  __resetIntelligenceFlagsCache,
} from '../../../dist-electron/electron/intelligence/intelligenceFlags.js';
import { LongTermMemoryService } from '../../../dist-electron/electron/intelligence/memory/LongTermMemoryService.js';

const DEFAULT_ON_KEYS = new Set([
  'meetingSummaryV3',
  'meetingModeAutoDetect',
  'followUpDraftV2',
  'speakerLabelsV1',
  'meetingSummaryLlmPolish',
]);

const expectedDefault = (key) => DEFAULT_ON_KEYS.has(key) ? true : false;

// Task 7: profileTreeV2 removed with the Profile Intelligence surface.
const FLAG_ENV = {
  intelligenceOsEnabled: 'IAGO_INTELLIGENCE_OS',
  contextRouterV2: 'IAGO_CONTEXT_ROUTER_V2',
  liveTranscriptBrain: 'IAGO_LIVE_TRANSCRIPT_BRAIN',
  promptAssemblerV2: 'IAGO_PROMPT_ASSEMBLER_V2',
  answerDiversityGuard: 'IAGO_ANSWER_DIVERSITY_GUARD',
  meetingMemoryV2: 'IAGO_MEETING_MEMORY_V2',
  globalSearchV2: 'IAGO_GLOBAL_SEARCH_V2',
  inMeetingSearchV2: 'IAGO_IN_MEETING_SEARCH_V2',
  lectureIntelligenceV2: 'IAGO_LECTURE_INTELLIGENCE_V2',
  diagramIntelligence: 'IAGO_DIAGRAM_INTELLIGENCE',
  hindsightMemory: 'IAGO_HINDSIGHT_MEMORY',
  hindsightLiveRecall: 'IAGO_HINDSIGHT_LIVE_RECALL',
  hindsightPostMeetingRetain: 'IAGO_HINDSIGHT_POST_MEETING_RETAIN',
  trace: 'IAGO_INTELLIGENCE_TRACE',
  durableMemoryWindow: 'IAGO_DURABLE_MEMORY_WINDOW',
};

const EXTRA_FLAG_ENV = [
  'IAGO_MEETING_SUMMARY_V3',
  'IAGO_MEETING_MODE_AUTODETECT',
  'IAGO_FOLLOWUP_DRAFT_V2',
  'IAGO_SPEAKER_LABELS_V1',
  'IAGO_MEETING_NOTES_STRUCTURED_OUTPUT',
  'IAGO_MEETING_SUMMARY_LLM_POLISH',
  'IAGO_SPEAKER_DIARIZATION_V1',
];

function clearAll() {
  for (const env of [...Object.values(FLAG_ENV), ...EXTRA_FLAG_ENV]) delete process.env[env];
  __resetIntelligenceFlagsCache();
}

describe('Rollout — disabled mode (default = old behavior)', () => {
  beforeEach(clearAll);
  afterEach(clearAll);

  test('all rollout flags resolve to their documented defaults', () => {
    const snap = intelligenceFlagSnapshot();
    for (const [key, val] of Object.entries(snap)) {
      assert.equal(val, expectedDefault(key), `flag ${key} default mismatch`);
    }
  });

  test('LongTermMemoryService.fromFlags is Noop when hindsight_memory is OFF', () => {
    const svc = LongTermMemoryService.fromFlags({ hindsight: { baseUrl: 'http://localhost:8888' } });
    assert.equal(svc.enabled, false);
    assert.equal(svc.providerName, 'noop');
  });
});

describe('Rollout — enabled mode (per-flag, independent)', () => {
  beforeEach(clearAll);
  afterEach(clearAll);

  test('each flag can be enabled independently via env without affecting others', () => {
    for (const [key, env] of Object.entries(FLAG_ENV)) {
      clearAll();
      process.env[env] = 'on';
      __resetIntelligenceFlagsCache();
      assert.equal(isIntelligenceFlagEnabled(key), true, `${key} should enable via ${env}`);
      // No sibling leaked on.
      const others = Object.keys(FLAG_ENV).filter((k) => k !== key);
      for (const o of others) assert.equal(isIntelligenceFlagEnabled(o), false, `${o} leaked on when only ${key} set`);
    }
  });

  test('the recommended rollout order is all independently gated (no hard coupling)', () => {
    // Enable the first few in the spec's recommended order; later ones stay off.
    process.env.IAGO_INTELLIGENCE_TRACE = 'on';
    process.env.IAGO_CONTEXT_ROUTER_V2 = 'on';
    __resetIntelligenceFlagsCache();
    assert.equal(isIntelligenceFlagEnabled('trace'), true);
    assert.equal(isIntelligenceFlagEnabled('contextRouterV2'), true);
    assert.equal(isIntelligenceFlagEnabled('hindsightLiveRecall'), false, 'last-to-enable stays off');
  });
});

describe('Rollout — instant rollback', () => {
  beforeEach(clearAll);
  afterEach(clearAll);

  test('an explicit OFF overrides everything (instant kill)', () => {
    process.env.IAGO_DIAGRAM_INTELLIGENCE = 'off';
    __resetIntelligenceFlagsCache();
    assert.equal(isIntelligenceFlagEnabled('diagramIntelligence'), false);
  });
});
