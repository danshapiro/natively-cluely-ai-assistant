// Wiring proof (source-text style, precedent: MicRecoveryUsesCanonicalWiring
// .test.mjs) for the debugRecordMeetings tap point. The design's central
// claim is that the recording contains EXACTLY the bytes STT hears -- so the
// tee must sit immediately before every stt.write() call in the per-channel
// routing handlers (live chunks AND discovery pre-roll), and the recorder
// must live on AppState (the wire* closures are re-created several times per
// meeting on reconfigure/recovery/resume).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
const settingsSource = readFileSync(
  path.resolve(__dirname, '../../../electron/services/SettingsManager.ts'),
  'utf8',
);

/** Assert `needle` occurs, and within `maxGap` chars BEFORE `anchor`. */
function assertTeeImmediatelyBefore(needle, anchor, label, maxGap = 220) {
  const teeAt = mainSource.indexOf(needle);
  const writeAt = mainSource.indexOf(anchor, teeAt);
  assert.ok(teeAt !== -1, `${label}: tee line missing (${needle})`);
  assert.ok(writeAt !== -1, `${label}: stt write not found after the tee -- tee must come FIRST so recorder sees what STT sees`);
  assert.ok(
    writeAt - teeAt < maxGap,
    `${label}: tee must sit immediately before the stt.write call (gap ${writeAt - teeAt} chars, max ${maxGap}) -- anything between them could diverge the byte streams`,
  );
}

describe('debugRecordMeetings wiring', () => {
  test('AppSettings declares the flag', () => {
    assert.match(
      settingsSource,
      /debugRecordMeetings\?: boolean;/,
      'settings flag must be a typed AppSettings field so get()/set() are type-safe',
    );
  });

  test('startMeeting checks the flag once and starts the recorder', () => {
    assert.ok(
      mainSource.includes(".get('debugRecordMeetings') === true"),
      'flag is opt-in (=== true) and checked at meeting start, per the design',
    );
    assert.ok(
      mainSource.includes('new MeetingAudioRecorder({'),
      'recorder must be constructed in main.ts (AppState), not in a wiring closure',
    );
    assert.ok(
      mainSource.includes("path.join(os.tmpdir(), 'iago-recordings')"),
      'recordings live under <os.tmpdir()>/iago-recordings per the design (OS owns temp cleanup)',
    );
  });

  test('tee sits immediately before all four stt.write sites', () => {
    // Pre-roll tees allow a wider gap: the rate-gate's skip-log else-branch
    // sits between the tee and the write (see the rate-parity test below).
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('system', preroll",
      'this.googleSTT?.write(preroll)',
      'system pre-roll',
      500,
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('system', chunk",
      'this.googleSTT?.write(chunk)',
      'system live chunk',
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('mic', preroll",
      'this.googleSTT_User?.write(preroll)',
      'mic pre-roll',
      500,
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('mic', chunk",
      'this.googleSTT_User?.write(chunk)',
      'mic live chunk',
    );
  });

  test('pre-roll tee is gated on rate parity with the locked stream', () => {
    const gates = mainSource.split('if (prerollRate === capture.getSampleRate())').length - 1;
    assert.equal(
      gates,
      2,
      "BOTH pre-roll seams (system + mic) must tee only when the pre-roll is at the stream's locked rate -- on live hardware the discovery pre-roll is probe-NATIVE (~48kHz, no resampler in the probe path) and would embed chipmunked audio in a 16k WAV; in fixture mode both are genuinely 16k and the pre-roll IS recorded",
    );
    assert.ok(
      mainSource.includes('this.discoveryPendingPrerollRate[side] ='),
      "discoveryOpenStt must stamp the pre-roll's ACTUAL rate next to the buffered pre-roll so the seams can compare it against capture.getSampleRate()",
    );
  });

  test('startMeeting privacy-gates and never double-starts the recorder', () => {
    assert.ok(
      mainSource.includes(".get('meetingRetention') === 'never'"),
      "recorder start must honor the retention privacy gate -- audio is strictly MORE sensitive than the transcript MeetingPersistence's stop-time gate protects (fail-secure posture, ledger A7)",
    );
    assert.ok(
      mainSource.includes('metadata?.doNotPersist === true'),
      "per-meeting doNotPersist (stamped by the launcher when retention is 'never') must also suppress recording at start",
    );
    const staleAt = mainSource.indexOf('re-entrant startMeeting with a recorder still active');
    const startAt = mainSource.indexOf('new MeetingAudioRecorder({');
    assert.ok(
      staleAt !== -1 && startAt !== -1 && staleAt < startAt,
      'startMeeting has NO re-entrancy guard (unlike endMeeting) -- a stale recorder must be stopped loudly BEFORE a fresh one starts, or calendar/IPC double-starts leak a live recorder (ledger A13)',
    );
  });

  test('endMeeting stops the recorder and stamps the meeting id once known', () => {
    assert.ok(
      mainSource.includes('finishedRecorder.stop()'),
      'recorder must stop at meeting stop (after captures are nulled, so no more chunks can arrive)',
    );
    assert.ok(
      mainSource.includes('finishedRecorder.setMeetingId(meetingId)'),
      'meta.json must gain the meeting id once MeetingPersistence mints it (it does not exist at start)',
    );
  });

  test('recording status is broadcast to meeting surfaces on start, stop, and failure', () => {
    assert.match(
      mainSource,
      /private sendRecordingStatus\(payload: RecordingStatusPayload\): void \{\s*this\.sendToMeetingSurfaces\('recording-status', payload\);/,
      'indicator events ride the same sendToMeetingSurfaces mechanism as stt-status, per the design',
    );
    assert.ok(
      mainSource.includes('this.sendRecordingStatus({ recording: true, directory: recorder.directory'),
      'renderer needs recording=true + directory at meeting start (the [open] link is live immediately)',
    );
    const offCount = mainSource.split('this.sendRecordingStatus({ recording: false })').length - 1;
    assert.ok(
      offCount >= 2,
      `indicator must clear on meeting stop AND on recorder failure (found ${offCount} off-broadcasts, need >= 2)`,
    );
  });

  test('AppState exposes the recording directory and authoritative status for the IPC handlers', () => {
    assert.ok(
      mainSource.includes('public getMeetingRecordingDirectory(): string | null'),
      'ipcHandlers.ts (recording-open-folder) resolves the directory through AppState',
    );
    assert.ok(
      mainSource.includes('public getMeetingRecordingStatus(): RecordingStatusPayload'),
      "ipcHandlers.ts (recording-get-status) pulls authoritative state from AppState -- push+pull, mirroring the Launcher's getMeetingActive precedent (ledger A10)",
    );
  });
});
