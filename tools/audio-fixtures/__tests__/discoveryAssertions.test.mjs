// Unit tests for tools/audio-fixtures/discoveryAssertions.mjs -- the pure
// verification logic behind verify-discovery-run.mjs (Task 4.7, design
// Section 8's "fixture-smoke discovery scenario"). No Electron/native
// dependency; runs headlessly with plain `node --test` in WSL, mirroring
// verify-run.mjs's own standalone-verifier convention.
//
// Run via: node --test tools/audio-fixtures/__tests__/discoveryAssertions.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { verifyDiscoveryRun } = await import(path.join(__dirname, '../discoveryAssertions.mjs'));

const EXPECTED_LATCHES = { mic: 'fixture-mic-winner', speaker: 'fixture-speaker-winner' };
const EXPECTED_OPENING = { user: 'you see', interviewer: 'finally' };

function baseHealthyEvents() {
  return [
    { type: 'run_start' },
    { type: 'discovery_state', side: 'mic', phase: 'ARMED' },
    { type: 'discovery_state', side: 'speaker', phase: 'ARMED' },
    { type: 'discovery_state', side: 'speaker', phase: 'CONFIRMING', deviceId: 'fixture-speaker-winner' },
    { type: 'discovery_state', side: 'speaker', phase: 'HANDOFF', deviceId: 'fixture-speaker-winner' },
    { type: 'discovery_latched', side: 'speaker', value: 'fixture-speaker-winner', follow: false },
    { type: 'discovery_state', side: 'speaker', phase: 'LIVE', deviceId: 'fixture-speaker-winner' },
    { type: 'discovery_state', side: 'mic', phase: 'CONFIRMING', deviceId: 'fixture-mic-winner' },
    { type: 'discovery_state', side: 'mic', phase: 'HANDOFF', deviceId: 'fixture-mic-winner' },
    { type: 'discovery_latched', side: 'mic', value: 'fixture-mic-winner', follow: false },
    { type: 'discovery_state', side: 'mic', phase: 'LIVE', deviceId: 'fixture-mic-winner' },
    { type: 'transcript', speaker: 'interviewer', text: 'Finally, we made it to the vault door.', isFinal: true },
    { type: 'transcript', speaker: 'user', text: 'You see a rusted iron door.', isFinal: true },
    { type: 'run_end', status: 'ok' },
  ];
}

test('verifyDiscoveryRun: a fully healthy run has zero failures', () => {
  const result = verifyDiscoveryRun(baseHealthyEvents(), {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.deepEqual(result.failures, []);
});

test('verifyDiscoveryRun: (a) missing discovery_latched for a side is a failure', () => {
  const events = baseHealthyEvents().filter((e) => !(e.type === 'discovery_latched' && e.side === 'mic'));
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.ok(result.failures.some((f) => /mic/i.test(f) && /latch/i.test(f)), `expected a mic-latch failure, got: ${JSON.stringify(result.failures)}`);
});

test('verifyDiscoveryRun: (a) a latch to the WRONG device id is a failure', () => {
  const events = baseHealthyEvents().map((e) =>
    e.type === 'discovery_latched' && e.side === 'speaker' ? { ...e, value: 'fixture-speaker-loser-1' } : e,
  );
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.ok(
    result.failures.some((f) => /speaker/i.test(f) && /fixture-speaker-loser-1/.test(f)),
    `expected a wrong-device failure naming the bad id, got: ${JSON.stringify(result.failures)}`,
  );
});

test('verifyDiscoveryRun: (b) missing the opening phrase in the transcript is a failure', () => {
  const events = baseHealthyEvents().map((e) =>
    e.type === 'transcript' && e.speaker === 'user' ? { ...e, text: 'iron door and a goblin asleep beside it' } : e,
  );
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.ok(
    result.failures.some((f) => /user/i.test(f) && /opening/i.test(f)),
    `expected an opening-phrase failure for user, got: ${JSON.stringify(result.failures)}`,
  );
});

test('verifyDiscoveryRun: (b) opening phrase match is case-insensitive', () => {
  const events = baseHealthyEvents().map((e) =>
    e.type === 'transcript' && e.speaker === 'user' ? { ...e, text: 'YOU SEE a rusted iron door.' } : e,
  );
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.deepEqual(result.failures, []);
});

test('verifyDiscoveryRun: (c) a capture_issue_warning inside the ARMED window is a failure', () => {
  const events = baseHealthyEvents();
  const armedIdx = events.findIndex((e) => e.type === 'discovery_state' && e.side === 'mic' && e.phase === 'ARMED');
  events.splice(armedIdx + 1, 0, { type: 'capture_issue_warning', channel: 'mic', message: 'spurious warning' });
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.ok(
    result.failures.some((f) => /capture.issue|ARMED/i.test(f)),
    `expected an ARMED-window warning failure, got: ${JSON.stringify(result.failures)}`,
  );
});

test('verifyDiscoveryRun: (c) a capture_issue_warning AFTER LIVE is not a failure (post-latch silence is normal)', () => {
  const events = baseHealthyEvents();
  events.push({ type: 'capture_issue_warning', channel: 'mic', message: 'unrelated, after latch' });
  const result = verifyDiscoveryRun(events, {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.deepEqual(result.failures, []);
});

test('verifyDiscoveryRun: summary reports latch values and opening-phrase hits for both sides', () => {
  const result = verifyDiscoveryRun(baseHealthyEvents(), {
    expectedLatches: EXPECTED_LATCHES,
    expectedOpeningPhrases: EXPECTED_OPENING,
  });
  assert.equal(result.summary.latches.mic, 'fixture-mic-winner');
  assert.equal(result.summary.latches.speaker, 'fixture-speaker-winner');
  assert.equal(result.summary.openingPhraseFound.user, true);
  assert.equal(result.summary.openingPhraseFound.interviewer, true);
});
