// Unit coverage for the pure WAV/recording bookkeeping core behind the
// debugRecordMeetings flag (docs/designs/meeting-audio-recording.md).
// Motivation: on 2026-07-27 a Deepgram server-side finalization bug silently
// deleted ~66 words from a meeting transcript, and with no source audio there
// was no way to re-transcribe or build a regression eval. These recordings
// must be byte-compatible with the existing fixture runner, which (via
// parseWavFile in FixtureCapture.ts) accepts ONLY audioFormat=1, mono,
// 16-bit, 16000Hz WAVs -- hence the exact header-field assertions here.
//
// This module holds ONLY pure computation (header bytes, length-field
// patches, chunk accounting, dir naming, meta assembly) -- no fs, no clock.
// MeetingAudioRecorder.ts owns all I/O. Mirrors the utteranceCoalescer.mjs
// precedent: a pure module, tested with no build step.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  WAV_HEADER_BYTES,
  buildWavHeader,
  buildHeaderPatches,
  initChannelState,
  noteChunk,
  formatRecordingDirName,
  buildMeta,
} from '../wavRecorderCore.mjs';

describe('buildWavHeader', () => {
  test('produces the canonical 44-byte PCM16 mono header at 16kHz', () => {
    const h = buildWavHeader({ sampleRate: 16000 });
    assert.equal(h.length, WAV_HEADER_BYTES, 'header must be the canonical 44 bytes -- the layout every other writer in this repo uses and parseWavFile expects');
    assert.equal(h.toString('ascii', 0, 4), 'RIFF', 'missing RIFF magic makes parseWavFile throw "not a valid RIFF/WAVE file"');
    assert.equal(h.readUInt32LE(4), 36, 'riff size with zero data bytes must be 36 (header remainder) -- patched to 36+data on stop');
    assert.equal(h.toString('ascii', 8, 12), 'WAVE', 'WAVE form type is required by the parser');
    assert.equal(h.toString('ascii', 12, 16), 'fmt ', 'fmt chunk id includes the trailing space');
    assert.equal(h.readUInt32LE(16), 16, 'fmt chunk size for plain PCM is 16');
    assert.equal(h.readUInt16LE(20), 1, 'audioFormat must be 1 (plain PCM, never WAVE_FORMAT_EXTENSIBLE) -- parseWavFile rejects anything else');
    assert.equal(h.readUInt16LE(22), 1, 'mono: the design records two SEPARATE mono files, not stereo mux');
    assert.equal(h.readUInt32LE(24), 16000, 'sample rate field must carry the rate the STT stream was locked to');
    assert.equal(h.readUInt32LE(28), 32000, 'byteRate = sampleRate * blockAlign (16000 * 2) for s16le mono');
    assert.equal(h.readUInt16LE(32), 2, 'blockAlign = 1 channel * 16 bits / 8');
    assert.equal(h.readUInt16LE(34), 16, 'bitsPerSample must be 16 (s16le)');
    assert.equal(h.toString('ascii', 36, 40), 'data', 'data chunk id must follow fmt immediately (canonical layout)');
    assert.equal(h.readUInt32LE(40), 0, 'data size starts at 0 and is patched on stop -- a crash leaves a recoverable file');
  });

  test('embeds dataBytes when known up front', () => {
    const h = buildWavHeader({ sampleRate: 16000, dataBytes: 1280 });
    assert.equal(h.readUInt32LE(4), 36 + 1280, 'riff size must be 36 + dataBytes');
    assert.equal(h.readUInt32LE(40), 1280, 'data size must equal dataBytes');
  });

  test('honors a non-16k sample rate (rate comes from the capture, not a constant)', () => {
    const h = buildWavHeader({ sampleRate: 24000 });
    assert.equal(h.readUInt32LE(24), 24000, 'header must record whatever rate the first chunk reported');
    assert.equal(h.readUInt32LE(28), 48000, 'byteRate must track the rate (24000 * 2)');
  });

  test('rejects a non-positive or non-integer sample rate', () => {
    assert.throws(() => buildWavHeader({ sampleRate: 0 }), /invalid sampleRate/, 'a zero rate would produce a silently unplayable file -- fail loudly instead');
    assert.throws(() => buildWavHeader({ sampleRate: 16000.5 }), /invalid sampleRate/, 'fractional rates cannot be represented in the header field');
  });
});

describe('buildHeaderPatches', () => {
  test('returns exactly the two length-field patches at the canonical offsets', () => {
    const patches = buildHeaderPatches(1280);
    assert.deepEqual(
      patches,
      [
        { offset: 4, value: 36 + 1280 },
        { offset: 40, value: 1280 },
      ],
      'stop() must patch riff size (offset 4) and data size (offset 40) -- the only two fields that depend on how much audio was written',
    );
  });

  test('zero data bytes patches back to the initial header values', () => {
    assert.deepEqual(buildHeaderPatches(0), [
      { offset: 4, value: 36 },
      { offset: 40, value: 0 },
    ], 'a meeting with no audio on a channel must still produce a valid empty WAV');
  });
});

describe('chunk accounting', () => {
  test('initChannelState starts empty', () => {
    assert.deepEqual(
      initChannelState(),
      { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null },
      'nulls (not 0/undefined) signal "channel never produced audio" to meta.json',
    );
  });

  test('noteChunk accumulates bytes and latches first-chunk rate + timestamp', () => {
    let s = initChannelState();
    s = noteChunk(s, 640, 16000, 1000);
    s = noteChunk(s, 320, 16000, 1020);
    assert.equal(s.bytesWritten, 960, 'bytesWritten must sum every teed chunk -- it becomes the patched data-size field');
    assert.equal(s.sampleRate, 16000, 'sample rate is recorded per channel for meta.json');
    assert.equal(s.firstChunkAtMs, 1000, 'first-chunk wall-clock timestamp must latch on the FIRST chunk only (meta.json requirement)');
  });

  test('noteChunk is a pure reducer: does not mutate its input', () => {
    const s0 = initChannelState();
    noteChunk(s0, 640, 16000, 1000);
    assert.deepEqual(s0, { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null }, 'pure-module precedent: reducers return new state, callers own the reference');
  });
});

describe('formatRecordingDirName', () => {
  test('formats local time as yyyy-MM-dd-HHmmss with zero padding', () => {
    // Month index 6 = July; local-time constructor avoids TZ flakiness.
    const d = new Date(2026, 6, 5, 9, 3, 7);
    assert.equal(formatRecordingDirName(d), '2026-07-05-090307', 'directory name is the spec-mandated <yyyy-MM-dd-HHmmss> local timestamp');
  });
});

describe('buildMeta', () => {
  test('assembles meeting id, per-channel sample rate, and ISO first-chunk timestamps', () => {
    const system = { bytesWritten: 960, sampleRate: 16000, firstChunkAtMs: 1753628400123 };
    const meta = buildMeta({ meetingId: 'mtg-abc', channels: { system, mic: null } });
    assert.equal(meta.meetingId, 'mtg-abc', 'meeting id pairs the recording with its transcript');
    assert.equal(meta.channels.system.sampleRate, 16000, 'per-channel sample rate is a spec-mandated meta.json field');
    assert.equal(
      meta.channels.system.firstChunkAt,
      new Date(1753628400123).toISOString(),
      'first-chunk timestamps are stored as ISO strings so evals can align the two unsynchronized channels',
    );
    assert.equal(meta.channels.system.bytesWritten, 960, 'byte count lets an eval sanity-check a truncated (crashed) recording');
    assert.equal(meta.channels.mic, null, 'a channel that never produced audio must be null, not a zeroed object');
  });

  test('meeting id is null until persistence mints one at meeting stop', () => {
    const meta = buildMeta({ meetingId: null, channels: { system: null, mic: null } });
    assert.equal(meta.meetingId, null, 'no meeting id exists at meeting START (it is minted at stop by MeetingPersistence) -- meta must be valid without it');
  });
});
