// Lifecycle proof for MeetingAudioRecorder (docs/designs/meeting-audio-recording.md):
// start -> write chunks -> stop must yield per-channel WAVs that parse via the
// SAME parseWavFile the fixture runner uses -- proving recordings are drop-in
// eval fixtures (IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER) with zero conversion.
//
// Flavor B test (mirrors FixtureCapture.test.mjs): imports the esbuild output,
// so it requires `npm run build:electron` first. The repo's own `npm test`
// script runs exactly that before node --test.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distAudio = path.resolve(__dirname, '../../../dist-electron/electron/audio');

// Pure module, imported directly (no build step) -- used to deterministically
// pre-create the directory name start() will compute (collision test below).
import { formatRecordingDirName } from '../wavRecorderCore.mjs';

const recorderMod = await import(path.join(distAudio, 'MeetingAudioRecorder.js'));
const MeetingAudioRecorder =
  recorderMod.MeetingAudioRecorder ?? recorderMod.default?.MeetingAudioRecorder;
const fixtureMod = await import(path.join(distAudio, 'FixtureCapture.js'));
const parseWavFile = fixtureMod.parseWavFile ?? fixtureMod.default?.parseWavFile;

function tmpBaseDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-audio-recorder-test-'));
}

/** PCM16 chunk with every sample = value (distinctive, byte-comparable). */
function pcmChunk(byteLength, value) {
  const buf = Buffer.alloc(byteLength);
  for (let i = 0; i + 1 < byteLength; i += 2) buf.writeInt16LE(value, i);
  return buf;
}

describe('MeetingAudioRecorder', () => {
  test('start -> write chunks -> stop produces fixture-compatible per-channel WAVs', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    assert.equal(rec.start(), true, 'start() must succeed against a writable base dir');
    assert.ok(rec.directory, 'directory must exist from meeting start -- the [open] link is live immediately');
    assert.ok(fs.existsSync(rec.directory), 'start() must create the recording directory on disk');

    const sys1 = pcmChunk(640, 1000);
    const sys2 = pcmChunk(640, -2000);
    const mic1 = pcmChunk(320, 3000);
    rec.writeChunk('system', sys1, 16000);
    rec.writeChunk('system', sys2, 16000);
    rec.writeChunk('mic', mic1, 16000);
    rec.stop();

    const sysWav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(sysWav.sampleRate, 16000, 'system.wav must be 16kHz mono PCM16 -- parseWavFile throws otherwise, and it is what the fixture runner replays');
    assert.equal(sysWav.data.length, 1280, 'data length must equal the teed bytes exactly -- proves the RIFF/data length fields were patched on stop');
    assert.ok(
      sysWav.data.equals(Buffer.concat([sys1, sys2])),
      'PCM bytes must be byte-identical to what STT heard -- the whole point of the tap point',
    );

    const micWav = parseWavFile(path.join(rec.directory, 'mic.wav'));
    assert.ok(micWav.data.equals(mic1), 'mic channel must be captured independently -- two mono files, never mixed');
    assert.equal(rec.active, false, 'recorder must report inactive after stop');
  });

  test('meta.json carries per-channel sample rate, first-chunk timestamp, and the meeting id once known', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();

    const initial = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(initial.meetingId, null, 'no meeting id exists at meeting start -- meta.json must be written without one');

    rec.writeChunk('system', pcmChunk(640, 7), 16000);
    rec.stop();

    let meta = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(meta.channels.system.sampleRate, 16000, 'per-channel sample rate is a spec-mandated meta.json field');
    assert.ok(
      !Number.isNaN(Date.parse(meta.channels.system.firstChunkAt)),
      'first-chunk wall-clock timestamp must be a parseable ISO string',
    );
    assert.equal(meta.channels.mic, null, 'a channel that never produced audio must be null in meta.json');

    // endMeeting learns the meeting id only AFTER the recorder stopped -- the
    // id stamp must work post-stop.
    rec.setMeetingId('mtg-123');
    meta = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(meta.meetingId, 'mtg-123', 'setMeetingId after stop() must update meta.json -- persistence mints the id during endMeeting teardown');
  });

  test('writeChunk after stop is a safe no-op', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    rec.writeChunk('system', pcmChunk(640, 1), 16000);
    rec.stop();
    const sizeBefore = fs.statSync(path.join(rec.directory, 'system.wav')).size;
    rec.writeChunk('system', pcmChunk(640, 2), 16000); // dying captures can still emit 'data' during async teardown
    assert.equal(
      fs.statSync(path.join(rec.directory, 'system.wav')).size,
      sizeBefore,
      'chunks emitted by dying captures after stop must not corrupt the finalized WAV',
    );
  });

  test('stop is idempotent', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    rec.writeChunk('mic', pcmChunk(640, 1), 16000);
    rec.stop();
    rec.stop(); // endMeeting has multiple teardown paths -- double stop must not throw or re-patch
    const wav = parseWavFile(path.join(rec.directory, 'mic.wav'));
    assert.equal(wav.data.length, 640, 'double stop must leave the file exactly as the first stop did');
  });

  test('same-second start collision lands in a suffixed dir instead of truncating', () => {
    // startMeeting has NO re-entrancy guard (ledger A13), so two starts can
    // land in the same wall-clock second. Deterministically occupy the
    // name(s) the next start() will compute -- this second AND the next, to
    // survive a second-boundary race between these mkdirs and start().
    const base = tmpBaseDir();
    const now = new Date();
    fs.mkdirSync(path.join(base, formatRecordingDirName(now)));
    fs.mkdirSync(path.join(base, formatRecordingDirName(new Date(now.getTime() + 1000))));
    const rec = new MeetingAudioRecorder({ baseDir: base });
    assert.equal(rec.start(), true, 'an EEXIST collision must be survivable -- startMeeting has no re-entrancy guard, so same-second double starts are reachable');
    assert.match(
      path.basename(rec.directory),
      /-2$/,
      "collision must resolve to the '-2' suffix -- a recursive mkdirSync would silently reuse the existing dir and the channel files' 'w' opens would truncate the first meeting's WAVs",
    );
    rec.writeChunk('system', pcmChunk(640, 9), 16000);
    rec.stop();
    const wav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(wav.data.length, 640, 'the suffixed recording must be fully functional end-to-end (header patched, bytes intact)');
  });

  test('a mid-meeting sample-rate change drops the mismatched chunk (latched header integrity)', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    const first = pcmChunk(640, 5);
    rec.writeChunk('system', first, 16000);
    rec.writeChunk('system', pcmChunk(640, 6), 48000); // capture recreated at a different rate (HFP switch / passthrough fallback)
    const after = pcmChunk(640, 7);
    rec.writeChunk('system', after, 16000);
    assert.equal(rec.active, true, 'a rate mismatch is a DROP, not a failure -- the recorder must stay up for correctly-rated chunks (best-effort ethos)');
    rec.stop();
    const wav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(wav.sampleRate, 16000, "header must keep the FIRST chunk's latched rate -- a WAV cannot change rate mid-file");
    assert.ok(
      wav.data.equals(Buffer.concat([first, after])),
      'the 48kHz chunk must be DROPPED, not written -- writing it would embed time-distorted audio in a 16k-labeled eval file',
    );
  });

  test('start() failure is loud but contained: returns false and fires onFailure', () => {
    // Occupy the base-dir path with a FILE so mkdirSync must fail.
    const blocker = path.join(tmpBaseDir(), 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    let failure = null;
    const rec = new MeetingAudioRecorder({
      baseDir: path.join(blocker, 'child'),
      onFailure: (e) => {
        failure = e;
      },
    });
    assert.equal(rec.start(), false, 'recording is strictly best-effort: a failed start must report false, never throw into startMeeting');
    assert.ok(failure instanceof Error, 'onFailure must fire so main.ts can clear the UI indicator');
    rec.writeChunk('system', pcmChunk(64, 1), 16000); // must not throw after failure
    assert.equal(rec.active, false, 'a failed recorder must stay torn down');
  });
});
