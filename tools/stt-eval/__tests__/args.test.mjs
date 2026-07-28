import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../lib/args.mjs';

test('defaults match spec', () => {
  const a = parseArgs([]);
  assert.equal(a.sessions, 4);
  assert.equal(a.clipsPerSession, 2);
  assert.equal(a.clipSeconds, 180);
  assert.equal(a.seed, 42);
  assert.equal(a.pace, 1.0);
  assert.equal(a.corpusDir, '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts');
  assert.equal(a.outDir, 'tools/stt-eval/results');
  assert.equal(a.manifestOnly, false);
});

test('flags override defaults and parse numbers', () => {
  const a = parseArgs(['--sessions', '1', '--clips-per-session', '1',
    '--clip-seconds', '60', '--seed', '7', '--pace', '4', '--manifest-only']);
  assert.equal(a.sessions, 1);
  assert.equal(a.clipsPerSession, 1);
  assert.equal(a.clipSeconds, 60);
  assert.equal(a.seed, 7);
  assert.equal(a.pace, 4);
  assert.equal(a.manifestOnly, true);
});

test('unknown flag throws', () => {
  assert.throws(() => parseArgs(['--bogus']), /Unknown flag: --bogus/);
});
