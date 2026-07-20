#!/usr/bin/env node
/**
 * Discovery-fixture run verifier (Task 4.7, design doc Section 8's
 * "fixture-smoke discovery scenario") -- thin CLI wrapper around the pure
 * verifyDiscoveryRun() logic in discoveryAssertions.mjs. Mirrors
 * verify-run.mjs's own standalone, deps-free CLI shape.
 *
 * Usage:
 *   node tools/audio-fixtures/verify-discovery-run.mjs <run.jsonl> \
 *     --expect-latch mic=fixture-mic-winner \
 *     --expect-latch speaker=fixture-speaker-winner \
 *     --expect-opening user="you see" \
 *     --expect-opening interviewer="finally"
 *
 * Checks (see discoveryAssertions.mjs for the full doc comment):
 *   (a) each --expect-latch side latched to the given device id
 *   (b) each --expect-opening channel's transcript contains the given
 *       phrase (case-insensitive substring) -- pre-roll prepend proof
 *   (c) no capture_issue_warning fired while any side was ARMED
 *
 * Prints a PASS/FAIL summary and exits 0/1. Node built-ins only.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDiscoveryRun } from './discoveryAssertions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
void __dirname;

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.error(
      'Usage: node tools/audio-fixtures/verify-discovery-run.mjs <run.jsonl> ' +
      '[--expect-latch side=deviceId]... [--expect-opening channel=phrase]...',
    );
    process.exit(args.length === 0 ? 1 : 0);
  }
  const jsonlPath = args[0];
  const expectedLatches = {};
  const expectedOpeningPhrases = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--expect-latch') {
      const raw = args[++i] ?? '';
      const eq = raw.indexOf('=');
      if (eq === -1) {
        console.error(`ERROR: --expect-latch expects side=deviceId, got "${raw}"`);
        process.exit(1);
      }
      expectedLatches[raw.slice(0, eq)] = raw.slice(eq + 1);
    } else if (args[i] === '--expect-opening') {
      const raw = args[++i] ?? '';
      const eq = raw.indexOf('=');
      if (eq === -1) {
        console.error(`ERROR: --expect-opening expects channel=phrase, got "${raw}"`);
        process.exit(1);
      }
      expectedOpeningPhrases[raw.slice(0, eq)] = raw.slice(eq + 1);
    } else {
      console.error(`ERROR: unknown argument "${args[i]}"`);
      process.exit(1);
    }
  }
  return { jsonlPath, expectedLatches, expectedOpeningPhrases };
}

const { jsonlPath, expectedLatches, expectedOpeningPhrases } = parseArgs(process.argv);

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

const runEnds = events.filter((e) => e.type === 'run_end');
const lastRunEnd = runEnds[runEnds.length - 1];

const { failures, warnings, summary } = verifyDiscoveryRun(events, { expectedLatches, expectedOpeningPhrases });

if (!lastRunEnd) {
  failures.unshift('no run_end line found (run did not complete)');
} else if (lastRunEnd.status !== 'ok') {
  failures.unshift(`run_end status is "${lastRunEnd.status}" (expected "ok")`);
}
if (unparseable > 0) {
  warnings.push(`${unparseable} unparseable JSONL line(s) skipped`);
}

console.log(`Discovery-fixture run verification: ${jsonlPath}`);
console.log(`  events           : ${events.length} (${lines.length} lines)`);
console.log(`  run_end status   : ${lastRunEnd ? lastRunEnd.status : 'MISSING'}`);
console.log(`  latches          : ${JSON.stringify(summary.latches)}`);
console.log(`  opening phrases  : ${JSON.stringify(summary.openingPhraseFound)}`);

for (const w of warnings) console.log(`  WARN: ${w}`);

if (failures.length > 0) {
  console.log('');
  for (const f of failures) console.log(`  FAIL: ${f}`);
  console.log(`\nRESULT: FAIL (${failures.length} failure(s))`);
  process.exit(1);
}

console.log('\nRESULT: PASS');
process.exit(0);
