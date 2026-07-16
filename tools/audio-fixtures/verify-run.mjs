#!/usr/bin/env node
/**
 * Fixture run verifier — asserts a fixture playback JSONL run log (produced
 * by electron/FixtureRun.ts) represents a healthy end-to-end run.
 *
 * Usage:
 *   node tools/audio-fixtures/verify-run.mjs <run.jsonl> \
 *     [--expect-actions dm_scene_break,dm_rules_question] \
 *     [--min-finals-per-channel 1]
 *
 * Checks:
 *   (a) a run_end line exists with a non-error status
 *   (b) >= N final transcripts for EACH of 'user' and 'interviewer'
 *   (c) every expected dynamic actionType is present
 *   (d) no error lines with stage 'stt' (other error lines are warnings only)
 *
 * Prints a PASS/FAIL summary with counts and exits 0/1. Node built-ins only.
 */

import { readFileSync } from 'node:fs';

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.error(
      'Usage: node tools/audio-fixtures/verify-run.mjs <run.jsonl> ' +
      '[--expect-actions a,b,c] [--min-finals-per-channel N]',
    );
    process.exit(args.length === 0 ? 1 : 0);
  }
  const jsonlPath = args[0];
  let expectActions = [];
  let minFinalsPerChannel = 1;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--expect-actions') {
      expectActions = (args[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (args[i] === '--min-finals-per-channel') {
      minFinalsPerChannel = Number(args[++i]);
      if (!Number.isFinite(minFinalsPerChannel) || minFinalsPerChannel < 0) {
        console.error(`ERROR: invalid --min-finals-per-channel value`);
        process.exit(1);
      }
    } else {
      console.error(`ERROR: unknown argument "${args[i]}"`);
      process.exit(1);
    }
  }
  return { jsonlPath, expectActions, minFinalsPerChannel };
}

const { jsonlPath, expectActions, minFinalsPerChannel } = parseArgs(process.argv);

let raw;
try {
  raw = readFileSync(jsonlPath, 'utf-8');
} catch (e) {
  console.error(`FAIL: cannot read ${jsonlPath}: ${e.message}`);
  process.exit(1);
}

const lines = raw.split('\n').filter((l) => l.trim().length > 0);
const events = [];
let unparseable = 0;
for (const line of lines) {
  try {
    events.push(JSON.parse(line));
  } catch {
    unparseable++;
  }
}

// ── Collect ────────────────────────────────────────────────────────────────
const runEnds = events.filter((e) => e.type === 'run_end');
const finalsByChannel = { user: 0, interviewer: 0 };
for (const e of events) {
  if (e.type === 'transcript' && e.isFinal === true) {
    finalsByChannel[e.speaker] = (finalsByChannel[e.speaker] ?? 0) + 1;
  }
}
const actionTypes = new Set(
  events.filter((e) => e.type === 'dynamic_action').map((e) => e.actionType).filter(Boolean),
);
const errorLines = events.filter((e) => e.type === 'error');
const sttErrors = errorLines.filter((e) => e.stage === 'stt');
const otherErrors = errorLines.filter((e) => e.stage !== 'stt');

// ── Assert ─────────────────────────────────────────────────────────────────
const failures = [];
const warnings = [];

// (a) run_end with non-error status
const lastRunEnd = runEnds[runEnds.length - 1];
if (!lastRunEnd) {
  failures.push('no run_end line found (run did not complete)');
} else if (lastRunEnd.status !== 'ok') {
  failures.push(`run_end status is "${lastRunEnd.status}" (expected "ok")`);
}

// (b) minimum finals per channel
for (const channel of ['user', 'interviewer']) {
  const n = finalsByChannel[channel] ?? 0;
  if (n < minFinalsPerChannel) {
    failures.push(`channel "${channel}" has ${n} final transcript(s), expected >= ${minFinalsPerChannel}`);
  }
}

// (c) expected dynamic action types
for (const expected of expectActions) {
  if (!actionTypes.has(expected)) {
    failures.push(`expected dynamic action "${expected}" not found (saw: ${[...actionTypes].join(', ') || 'none'})`);
  }
}

// (d) stt-stage errors are failures; other errors are warnings
for (const e of sttErrors) {
  failures.push(`stt error [${e.channel ?? '?'}/${e.provider ?? '?'}]: ${e.message}`);
}
for (const e of otherErrors) {
  warnings.push(`error line (stage=${e.stage ?? '?'}): ${e.message}`);
}
if (unparseable > 0) {
  warnings.push(`${unparseable} unparseable JSONL line(s) skipped`);
}

// ── Report ─────────────────────────────────────────────────────────────────
console.log(`Fixture run verification: ${jsonlPath}`);
console.log(`  events           : ${events.length} (${lines.length} lines)`);
console.log(`  run_end status   : ${lastRunEnd ? lastRunEnd.status : 'MISSING'}`);
console.log(`  finals (user)    : ${finalsByChannel.user ?? 0}`);
console.log(`  finals (intervw) : ${finalsByChannel.interviewer ?? 0}`);
console.log(`  dynamic actions  : ${[...actionTypes].join(', ') || 'none'}`);
console.log(`  expected actions : ${expectActions.join(', ') || '(none required)'}`);
console.log(`  stt errors       : ${sttErrors.length}`);
console.log(`  other errors     : ${otherErrors.length}`);

for (const w of warnings) console.log(`  WARN: ${w}`);

if (failures.length > 0) {
  console.log('');
  for (const f of failures) console.log(`  FAIL: ${f}`);
  console.log(`\nRESULT: FAIL (${failures.length} failure(s))`);
  process.exit(1);
}

console.log('\nRESULT: PASS');
process.exit(0);
