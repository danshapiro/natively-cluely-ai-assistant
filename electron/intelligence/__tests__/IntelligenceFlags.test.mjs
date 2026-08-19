// node:test — Intelligence OS feature-flag module.
// Validates: default OFF, env override on/off, settings precedence, snapshot, __reset.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isIntelligenceFlagEnabled,
  isIntelligenceTraceEnabled,
  isDurableMemoryWindowEnabled,
  isIntelligenceOsEnabled,
  intelligenceFlagSnapshot,
  __resetIntelligenceFlagsCache,
} from '../../../dist-electron/electron/intelligence/intelligenceFlags.js';

const ENV_KEYS = [
  'IAGO_INTELLIGENCE_TRACE', 'IAGO_DURABLE_MEMORY_WINDOW', 'IAGO_INTELLIGENCE_OS',
  'IAGO_CONTEXT_ROUTER_V2', 'IAGO_LIVE_TRANSCRIPT_BRAIN',
  'IAGO_PROMPT_ASSEMBLER_V2', 'IAGO_ANSWER_DIVERSITY_GUARD', 'IAGO_MEETING_MEMORY_V2',
  'IAGO_MEETING_SUMMARY_V3', 'IAGO_MEETING_MODE_AUTODETECT', 'IAGO_FOLLOWUP_DRAFT_V2',
  'IAGO_SPEAKER_LABELS_V1', 'IAGO_MEETING_NOTES_STRUCTURED_OUTPUT',
  'IAGO_MEETING_SUMMARY_LLM_POLISH', 'IAGO_SPEAKER_DIARIZATION_V1',
  'IAGO_GLOBAL_SEARCH_V2', 'IAGO_IN_MEETING_SEARCH_V2', 'IAGO_CONVERSATION_MEMORY_V2',
  'IAGO_LECTURE_INTELLIGENCE_V2', 'IAGO_DIAGRAM_INTELLIGENCE', 'IAGO_HINDSIGHT_MEMORY',
  'IAGO_HINDSIGHT_LIVE_RECALL', 'IAGO_HINDSIGHT_POST_MEETING_RETAIN',
];

// The full flag set — Meeting Notes V3 product flags intentionally ship default ON;
// the rest remain additive/opt-in default OFF.
// Task 7: profileTreeV2 (IAGO_PROFILE_TREE_V2 / profileTreeV2Enabled) is removed
// with the Profile Intelligence surface.
const ALL_FLAG_KEYS = [
  'trace', 'durableMemoryWindow', 'intelligenceOsEnabled', 'contextRouterV2',
  'liveTranscriptBrain', 'promptAssemblerV2', 'answerDiversityGuard', 'meetingMemoryV2',
  'meetingSummaryV3', 'meetingModeAutoDetect', 'followUpDraftV2', 'speakerLabelsV1',
  'meetingNotesStructuredOutput', 'meetingSummaryLlmPolish', 'speakerDiarizationV1',
  'globalSearchV2', 'inMeetingSearchV2', 'conversationMemoryV2', 'lectureIntelligenceV2', 'diagramIntelligence',
  'hindsightMemory', 'hindsightLiveRecall', 'hindsightPostMeetingRetain',
];

const DEFAULT_ON_KEYS = new Set([
  'meetingSummaryV3',
  'meetingModeAutoDetect',
  'followUpDraftV2',
  'speakerLabelsV1',
  'meetingSummaryLlmPolish',
]);

const expectedDefault = (key) => DEFAULT_ON_KEYS.has(key) ? true : false;

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
  __resetIntelligenceFlagsCache();
}

describe('intelligenceFlags', () => {
  beforeEach(clearEnv);
  afterEach(clearEnv);

  test('every flag resolves to its documented default', () => {
    assert.equal(isIntelligenceTraceEnabled(), false);
    assert.equal(isDurableMemoryWindowEnabled(), false);
    assert.equal(isIntelligenceOsEnabled(), false);
    for (const key of ALL_FLAG_KEYS) {
      assert.equal(isIntelligenceFlagEnabled(key), expectedDefault(key), `flag ${key} default mismatch`);
    }
  });

  test('the full prompt flag set is present in the snapshot', () => {
    const snap = intelligenceFlagSnapshot();
    for (const key of ALL_FLAG_KEYS) {
      assert.ok(key in snap, `snapshot missing flag: ${key}`);
      assert.equal(snap[key], expectedDefault(key));
    }
    // Snapshot must not invent extra keys.
    assert.equal(Object.keys(snap).length, ALL_FLAG_KEYS.length);
  });

  test('a newly-added flag can be toggled by env independently', () => {
    process.env.IAGO_CONTEXT_ROUTER_V2 = 'on';
    __resetIntelligenceFlagsCache();
    assert.equal(isIntelligenceFlagEnabled('contextRouterV2'), true);
    // Others stay off.
    assert.equal(isIntelligenceFlagEnabled('liveTranscriptBrain'), false);
  });

  test('env override turns a flag ON', () => {
    process.env.IAGO_INTELLIGENCE_TRACE = '1';
    __resetIntelligenceFlagsCache();
    assert.equal(isIntelligenceTraceEnabled(), true);
  });

  test('env override accepts on/true/enabled/yes', () => {
    for (const v of ['on', 'true', 'enabled', 'yes', '1']) {
      process.env.IAGO_DURABLE_MEMORY_WINDOW = v;
      __resetIntelligenceFlagsCache();
      assert.equal(isDurableMemoryWindowEnabled(), true, `value ${v} should enable`);
    }
  });

  test('env override OFF wins even if default were ON', () => {
    for (const v of ['off', 'false', '0', 'disabled', 'no']) {
      process.env.IAGO_INTELLIGENCE_TRACE = v;
      __resetIntelligenceFlagsCache();
      assert.equal(isIntelligenceTraceEnabled(), false, `value ${v} should disable`);
    }
  });

  test('unknown env value falls through to default OFF', () => {
    process.env.IAGO_INTELLIGENCE_TRACE = 'maybe';
    __resetIntelligenceFlagsCache();
    assert.equal(isIntelligenceTraceEnabled(), false);
  });

  test('snapshot reflects resolved state', () => {
    const snap0 = intelligenceFlagSnapshot();
    for (const [key, val] of Object.entries(snap0)) assert.equal(val, expectedDefault(key));
    process.env.IAGO_INTELLIGENCE_TRACE = 'on';
    __resetIntelligenceFlagsCache();
    const snap1 = intelligenceFlagSnapshot();
    assert.equal(snap1.trace, true);
    assert.equal(snap1.durableMemoryWindow, false);
  });

  test('reads defensively — never throws when settings unavailable', () => {
    // SettingsManager.getInstance() will throw in this headless context; the module
    // must swallow it and return the default.
    assert.doesNotThrow(() => isIntelligenceFlagEnabled('trace'));
    assert.doesNotThrow(() => intelligenceFlagSnapshot());
  });
});
