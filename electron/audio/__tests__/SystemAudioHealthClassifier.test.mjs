import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SystemAudioHealthClassifier } from '../systemAudioHealthClassifier.mjs';

function zeroChunk(bytes = 1920) {
  return Buffer.alloc(bytes);
}

// A monotonic ramp spanning the full Int16 range. Deliberately NOT an
// alternating +/-1000 waveform: peakToPeakInt16LE subsamples the buffer at a
// stride derived from its length, and an alternating signal whose period
// evenly divides that stride aliases to a single constant value (peak-to-peak
// 0) -- silently defeating "real sound" detection. A monotonic ramp spans
// the buffer's full value range at every subsampled offset, so it reliably
// reads as real signal regardless of stride.
function rampChunk(samples = 960) {
  const chunk = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(-16000 + (32000 * i) / (samples - 1));
    chunk.writeInt16LE(value, i * 2);
  }
  return chunk;
}

function assertNoUserWarning(decision) {
  assert.notEqual(decision.type, 'warn-user', `expected no user warning, got ${JSON.stringify(decision)}`);
}

test('no chunks after watchdog tick is log-only and never a user warning', () => {
  const health = new SystemAudioHealthClassifier({ watchdogMs: 12_000 });
  assertNoUserWarning(health.handle({ kind: 'capture-started', nowMs: 0 }));

  const decision = health.handle({ kind: 'watchdog-tick', nowMs: 12_000 });

  assert.equal(decision.type, 'log');
  assert.equal(decision.reason, 'initial-silence-no-chunks');
});

// DELIBERATE UPDATE (Task 3.8, design docs/designs/audio-device-auto-selection.md
// Section 5 "Warning semantics"): this test previously asserted that sustained
// zero-valued chunks NEVER warn, for ANY device. That was itself the gap the
// design closes -- a device that has NEVER produced real sound (never proven)
// must warn on sustained silence; only a PROVEN device (one that has heard
// real sound at least once) is exempt from ever warning on silence.
test('a device that has NEVER produced real sound warns on sustained zero-valued chunks (never-proven)', () => {
  const health = new SystemAudioHealthClassifier({ zeroObservationMs: 12_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  const decisions = [];
  for (let nowMs = 0; nowMs <= 13_000; nowMs += 1000) {
    decisions.push(health.handle({ kind: 'chunk', nowMs, chunk: zeroChunk() }));
  }

  assert.equal(health.proven, false);
  const silenceWarning = decisions.find((decision) => decision.reason === 'sustained-zero-valued-silence');
  assert.equal(silenceWarning?.type, 'warn-user');
});

test('a PROVEN device (has heard real sound) never warns on subsequent sustained zero-valued chunks', () => {
  const health = new SystemAudioHealthClassifier({ zeroObservationMs: 12_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  assertNoUserWarning(health.handle({ kind: 'chunk', nowMs: 0, chunk: rampChunk() }));
  assert.equal(health.proven, true);

  for (let nowMs = 1000; nowMs <= 13_000; nowMs += 1000) {
    assertNoUserWarning(health.handle({ kind: 'chunk', nowMs, chunk: zeroChunk() }));
  }
});

test('transcript absence cannot influence system-audio health classification', () => {
  const health = new SystemAudioHealthClassifier();
  health.handle({ kind: 'capture-started', nowMs: 0 });

  const decision = health.handle({ kind: 'watchdog-tick', nowMs: 45_000 });

  assertNoUserWarning(decision);
  assert.equal(
    SystemAudioHealthClassifier.supportedEventKinds.includes('transcript-missing'),
    false,
    'classifier API must not accept transcript absence as a system-audio failure signal',
  );
});

test('same-device route conflict emits one actionable user warning', () => {
  const health = new SystemAudioHealthClassifier();

  const first = health.handle({
    kind: 'same-device-route-detected',
    nowMs: 12_000,
    device: "Alex's AirPods Pro",
  });
  const duplicate = health.handle({
    kind: 'same-device-route-detected',
    nowMs: 13_000,
    device: "Alex's AirPods Pro",
  });

  assert.deepEqual(first, {
    type: 'warn-user',
    reason: 'same-device-input-output',
    device: "Alex's AirPods Pro",
    terminal: false,
    stuck: true,
  });
  assert.equal(duplicate.type, 'none');
});

// Regression coverage for the 2026-07-17 output-picker incident: a capture
// bound to the wrong/stale output device produces zero chunks for the
// ENTIRE meeting. Pre-fix, the classifier logged once at watchdogMs and then
// stayed silent forever -- no escalation, no recovery, no user-facing signal.
test('zero chunks escalate to warn-user at stuckEscalationMs after the initial log', () => {
  const health = new SystemAudioHealthClassifier({ watchdogMs: 12_000, stuckEscalationMs: 45_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  const softLog = health.handle({ kind: 'watchdog-tick', nowMs: 12_000 });
  assert.equal(softLog.type, 'log');
  assert.equal(softLog.reason, 'initial-silence-no-chunks');

  // Re-arms silently between 12s and 45s -- still no chunks, not yet escalated.
  assert.equal(health.handle({ kind: 'watchdog-tick', nowMs: 20_000 }).type, 'none');
  assert.equal(health.handle({ kind: 'watchdog-tick', nowMs: 44_999 }).type, 'none');

  const escalation = health.handle({ kind: 'watchdog-tick', nowMs: 45_000 });
  assert.deepEqual(escalation, {
    type: 'warn-user',
    reason: 'no-chunks-ever-received',
    terminal: false,
    stuck: true,
    message: escalation.message,
  });
  assert.match(escalation.message, /0 chunks in 45s/);

  // Escalation fires exactly once -- subsequent ticks are no-ops.
  assert.equal(health.handle({ kind: 'watchdog-tick', nowMs: 46_000 }).type, 'none');
});

test('a chunk arriving before stuckEscalationMs cancels the zero-chunk escalation', () => {
  const health = new SystemAudioHealthClassifier({ watchdogMs: 12_000, stuckEscalationMs: 45_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  assert.equal(health.handle({ kind: 'watchdog-tick', nowMs: 12_000 }).type, 'log');

  // Audio finally arrives at 30s -- classifier must never escalate afterward,
  // even if a stale watchdog-tick fires past the 45s mark.
  assertNoUserWarning(health.handle({ kind: 'chunk', nowMs: 30_000, chunk: rampChunk() }));

  const afterChunk = health.handle({ kind: 'watchdog-tick', nowMs: 45_000 });
  assert.equal(afterChunk.type, 'none');
});

test('inter-chunk gaps are diagnostics only', () => {
  const health = new SystemAudioHealthClassifier({ interChunkGapLogMs: 2_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });
  assertNoUserWarning(health.handle({ kind: 'chunk', nowMs: 0, chunk: rampChunk() }));

  const decision = health.handle({ kind: 'chunk', nowMs: 3_000, chunk: rampChunk() });

  assert.equal(decision.type, 'log');
  assert.equal(decision.reason, 'inter-chunk-gap');
});
