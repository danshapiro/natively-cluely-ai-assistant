// Regression test for false system-audio warnings during legitimate meeting silence.
//
// Root cause: wireSystemCapture used to arm an initial "0 chunks in 12s"
// watchdog and broadcast `system-audio-stuck` when no system-audio chunks had
// arrived yet. On macOS, a quiet meeting can produce no system-output chunks
// before the interviewer speaks, so absence of chunks/transcript is not proof of
// a permission or routing failure.
//
// Desired behavior: initial no-chunk silence and sustained zero-valued chunks
// are logged/observed internally, but must not show the user-facing Audio
// Capture Issue banner. User-facing system audio warnings require hard evidence
// such as an explicit same-device route conflict or a ScreenCaptureKit/TCC error
// from the native capture layer; amplitude silence alone is not hard evidence.
//
// DELIBERATE UPDATE (Task 3.8, design docs/designs/audio-device-auto-selection.md
// Section 5 "Warning semantics"): the truth table above was refined, not
// replaced. A side becomes PROVEN the moment it has heard real (non-zero)
// audio; once proven, silence of any kind -- sustained zero-valued chunks,
// or the mid-session total-absence-of-events stall -- is explicitly NEVER
// monitored again ("people mute themselves and meetings go quiet all the
// time"). The gap this closes: pre-fix, a manually-picked device that NEVER
// produced any real sound only *logged* sustained zero-valued silence
// (`sustained-zero-valued-silence`) -- it never actually warned the user,
// even though the design's truth table always required it to. Failure to
// OPEN is unconditional and always warns, proven or not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemAudioHealthClassifier } from '../systemAudioHealthClassifier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainPath = path.resolve(__dirname, '../../../electron/main.ts');
const mainSource = readFileSync(mainPath, 'utf8');

function zeroChunk(bytes = 1920) {
  return Buffer.alloc(bytes);
}

// A monotonic ramp spanning the full Int16 range -- see the matching helper
// in SystemAudioHealthClassifier.test.mjs for why this must NOT be an
// alternating waveform (peakToPeakInt16LE's stride subsampling can alias an
// alternating signal to a constant value).
function rampChunk(samples = 960) {
  const chunk = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(-16000 + (32000 * i) / (samples - 1));
    chunk.writeInt16LE(value, i * 2);
  }
  return chunk;
}

function extractMethodBody(methodName) {
  const methodRe = new RegExp(`(?:public|private)\\s+(?:async\\s+)?${methodName}\\s*\\([^)]*\\)[^{]*\\{`);
  const match = methodRe.exec(mainSource);
  assert.ok(match, `could not locate ${methodName}`);
  let i = match.index + match[0].length;
  let depth = 1;
  const start = i;
  while (i < mainSource.length && depth > 0) {
    const ch = mainSource[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  assert.equal(depth, 0, `unbalanced braces while extracting ${methodName}`);
  return mainSource.slice(start, i - 1);
}

function extractWatchdogBody(wireSystemBody) {
  const marker = 'if (chunkCount > 0) return;';
  const markerIndex = wireSystemBody.indexOf(marker);
  assert.ok(markerIndex >= 0, 'could not locate initial no-chunk watchdog guard');

  const tickIndex = wireSystemBody.indexOf("kind: 'watchdog-tick'", markerIndex);
  assert.ok(tickIndex >= 0, 'could not locate classifier watchdog tick');

  const dataListenerIndex = wireSystemBody.indexOf("capture.on('data'", markerIndex);
  assert.ok(dataListenerIndex > tickIndex, 'sanity: initial no-chunk watchdog should appear before data listener');

  return wireSystemBody.slice(markerIndex, dataListenerIndex);
}

const wireSystemBody = extractMethodBody('wireSystemCapture');
const watchdogBody = extractWatchdogBody(wireSystemBody);

test('wireSystemCapture delegates ambiguous silence to the audio health classifier', () => {
  assert.match(
    mainSource,
    /SystemAudioHealthClassifier/,
    'BUG: wireSystemCapture should use the pure SystemAudioHealthClassifier instead of inline silence warning heuristics.',
  );
  assert.match(
    watchdogBody,
    /kind:\s*['"]watchdog-tick['"]/,
    'BUG: initial no-chunk watchdog should feed a classifier tick rather than directly showing a banner.',
  );
  assert.doesNotMatch(
    watchdogBody,
    /formatPermissionMessage\(\s*['"]system-audio-stuck['"]\s*\)/,
    'BUG: initial 0-chunk system-output silence must not use the system-audio-stuck user-facing warning copy.',
  );
});

test('sustained zero-valued system-output chunks do not emit a permission failure banner', () => {
  assert.match(
    wireSystemBody,
    /kind:\s*['"]chunk['"]/,
    'BUG: system-audio chunks should be fed to the pure classifier for signal diagnostics.',
  );
  assert.doesNotMatch(
    wireSystemBody,
    /formatPermissionMessage\(\s*['"]mac-screen-recording-revoked-rebuild['"]\s*\)/,
    'BUG: amplitude silence alone must not show the macOS Screen Recording revoked/rebuild warning.',
  );
});

test('hard same-device route conflict still emits an actionable system audio warning', () => {
  assert.match(
    watchdogBody,
    /detectSameInputOutputDevice\s*\(\s*\)/,
    'sanity: the no-chunk watchdog should still check the explicit macOS same input/output route conflict.',
  );
  assert.match(
    watchdogBody,
    /kind:\s*['"]same-device-route-detected['"]/,
    'BUG: explicit same input/output conflicts should be represented as a classifier hard-failure event.',
  );
  assert.match(
    wireSystemBody,
    /formatPermissionMessage\(\s*['"]mac-same-device-input-output['"]/,
    'BUG: explicit same input/output conflicts should keep their specific actionable warning.',
  );
  assert.match(
    wireSystemBody,
    /sendAudioCaptureFailed\s*\(\s*\{[\s\S]*channel:\s*['"]system['"]/,
    'BUG: explicit same-device route conflicts should still notify the UI.',
  );
});

// Task 3.8 (design Section 5 "Warning semantics", the final decision table):
// | Discovery exhausted -- all candidates fail to OPEN | Yes |
// | Pinned/latched device fails to OPEN                | Yes |
// | Manually-picked device that NEVER produced sound   | Yes (pre-first-sound timings apply) |
// | Proven device goes silent                         | No  |
// | Side is ARMED                                      | No  |
// These exercise the classifier directly -- the pure decision core -- rather
// than main.ts source assertions, because the truth table is a behavioral
// contract the classifier itself must uphold regardless of how main.ts wires
// it up.

function assertNoUserWarning(decision) {
  assert.notEqual(decision.type, 'warn-user', `expected no user warning, got ${JSON.stringify(decision)}`);
}

test('proven side: post-first-sound silence is NOT monitored (never warns)', () => {
  const health = new SystemAudioHealthClassifier({ zeroObservationMs: 5_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  // First real sound proves the side.
  assertNoUserWarning(health.handle({ kind: 'chunk', nowMs: 0, chunk: rampChunk() }));
  assert.equal(health.proven, true);

  const decisions = [];
  for (let nowMs = 1000; nowMs <= 100_000; nowMs += 1000) {
    decisions.push(health.handle({ kind: 'chunk', nowMs, chunk: zeroChunk() }));
  }

  assert.equal(
    decisions.some((d) => d && d.type === 'warn-user'),
    false,
    'BUG: a proven device going silent must never warn -- people mute themselves and meetings go quiet all the time.',
  );
});

test('never-proven device: sustained zero-valued chunks DO warn (pre-first-sound timings still apply)', () => {
  const health = new SystemAudioHealthClassifier({ zeroObservationMs: 5_000 });
  health.handle({ kind: 'capture-started', nowMs: 0 });

  const decisions = [];
  for (let nowMs = 0; nowMs <= 5_000; nowMs += 1000) {
    decisions.push(health.handle({ kind: 'chunk', nowMs, chunk: zeroChunk() }));
  }

  assert.equal(health.proven, false);
  const warned = decisions.find((d) => d && d.type === 'warn-user');
  assert.ok(
    warned,
    'BUG: a device that has NEVER produced real sound must eventually warn on sustained zero-valued chunks -- pre-fix this only logged internally and never surfaced to the user.',
  );
});

test('failure to OPEN always warns, regardless of proven state', () => {
  const provenHealth = new SystemAudioHealthClassifier();
  provenHealth.handle({ kind: 'capture-started', nowMs: 0 });
  provenHealth.handle({ kind: 'chunk', nowMs: 0, chunk: rampChunk() });
  assert.equal(provenHealth.proven, true);

  const provenResult = provenHealth.handle({ kind: 'open-failed', nowMs: 1000 });
  assert.equal(provenResult.type, 'warn-user');

  const neverProvenHealth = new SystemAudioHealthClassifier();
  neverProvenHealth.handle({ kind: 'capture-started', nowMs: 0 });

  const neverProvenResult = neverProvenHealth.handle({ kind: 'open-failed', nowMs: 500 });
  assert.equal(neverProvenResult.type, 'warn-user');
});

test('wireSystemCapture gates the mid-session stall warning on the proven flag (post-first-sound silence never warns)', () => {
  // Anchor on the actual `const MID_SESSION_STALL_MS = ...` declaration, not
  // the earlier doc-comment mention of the same name, so the slice reaches
  // the heartbeatTimer interval callback that does the actual gating.
  const stallIndex = wireSystemBody.indexOf('const MID_SESSION_STALL_MS');
  assert.ok(stallIndex >= 0, 'could not locate mid-session stall detector');
  const stallSlice = wireSystemBody.slice(stallIndex, stallIndex + 2000);
  assert.match(
    stallSlice,
    /systemAudioHealth\.proven/,
    'BUG: the mid-session total-silence stall detector must be gated on the proven flag -- once a side is proven, going silent (even total event cessation) must never warn (design Section 5 residual risk).',
  );
});
