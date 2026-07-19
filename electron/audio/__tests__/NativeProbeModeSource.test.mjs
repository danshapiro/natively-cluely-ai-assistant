// Static source-assertion test for the native probe-mode contract.
//
// The WSL-edit / Windows-build workflow (AGENTS.md) has no Rust compiler in
// WSL, so we cannot compile-gate the native module here. Instead, this test
// reads the Rust source files as strings and asserts the probe-mode contract
// is present — following the same read-source-as-string style as
// SystemAudioSilenceDoesNotWarn.test.mjs.
//
// Three assertions:
//   (a) audio_config declares a SEPARATE probe ring (pipeline ring untouched)
//   (b) microphone probe mode is documented as no-DSP/no-STT and atomic handoff
//   (c) lib.rs exposes the AudioProbe napi surface

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const audioConfigSource = readFileSync(
  path.join(repoRoot, 'native-module/src/audio_config.rs'),
  'utf8',
);
const microphoneSource = readFileSync(
  path.join(repoRoot, 'native-module/src/microphone.rs'),
  'utf8',
);
const libSource = readFileSync(
  path.join(repoRoot, 'native-module/src/lib.rs'),
  'utf8',
);

test('audio_config declares a SEPARATE probe ring (pipeline ring untouched)', () => {
  // Probe ring constants must exist
  assert.match(
    audioConfigSource,
    /PROBE_RING_BUFFER_SAMPLES/,
    'BUG: audio_config must declare PROBE_RING_BUFFER_SAMPLES for the probe ring.',
  );
  assert.match(
    audioConfigSource,
    /PROBE_PREROLL_SAMPLES/,
    'BUG: audio_config must declare PROBE_PREROLL_SAMPLES for pre-roll retention on latch.',
  );
  // The existing pipeline ring must still exist (probe ring is separate, not a replacement)
  assert.match(
    audioConfigSource,
    /RING_BUFFER_SAMPLES\s*[:=]/,
    'BUG: the existing pipeline RING_BUFFER_SAMPLES must still exist — probe ring is separate.',
  );
});

test('microphone probe mode is documented as no-DSP/no-STT and atomic handoff', () => {
  assert.match(
    microphoneSource,
    /PROBE MODE: no DSP, no STT feed/,
    'BUG: MicProbe must document that probe mode bypasses DSP and STT feed.',
  );
  assert.match(
    microphoneSource,
    /ATOMIC HANDOFF/,
    'BUG: MicProbe must document the atomic handoff contract for take_buffered().',
  );
  assert.match(
    microphoneSource,
    /fn take_buffered/,
    'BUG: MicProbe must implement take_buffered() for atomic pre-roll handoff.',
  );
  assert.match(
    microphoneSource,
    /fn energy_recent/,
    'BUG: MicProbe must implement energy_recent() for per-candidate energy stats.',
  );
});

test('lib.rs exposes AudioProbe napi surface', () => {
  assert.match(
    libSource,
    /AudioProbe/,
    'BUG: lib.rs must expose the AudioProbe napi struct.',
  );
  assert.match(
    libSource,
    /fn take_buffered/,
    'BUG: lib.rs AudioProbe must expose take_buffered() as a napi method.',
  );
  assert.match(
    libSource,
    /fn energy_recent/,
    'BUG: lib.rs AudioProbe must expose energy_recent() as a napi method.',
  );
  assert.match(
    libSource,
    /fn get_resolved_device_id/,
    'BUG: lib.rs AudioProbe must expose get_resolved_device_id() as a napi method.',
  );
});
