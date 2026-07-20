// Static source-assertion tests for the energy-polling loop wired into
// electron/main.ts (docs/designs/audio-device-auto-selection.md Sections
// 2/3, "energy-polling loop" task). This is the last main-process piece of
// Phase 3: before this task, nothing dispatched 'energy' or 'confirmTimeout'
// events into AudioDiscoveryCoordinator, so Auto mode's ARMED/CONFIRMING
// phases could never advance.
//
// Strategy (matches this directory's existing precedent -- e.g.
// MicRecoveryUsesCanonicalWiring.test.mjs, AudioDiscoveryCoordinatorWiring.test.mjs):
// brace-matched extraction of individual method bodies from the real
// electron/main.ts source, then regex/string assertions on just that method's
// body -- main.ts cannot be imported/instantiated headless (it wires up
// Electron, native modules, the DB, IPC, etc. at module scope). The pure
// bookkeeping half (frame counters, event shape, scheduling math) is covered
// by real executable tests in DiscoveryPollPlanner.test.mjs; this file only
// asserts the I/O wiring that can't be exercised in WSL.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainTsPath = path.resolve(__dirname, '../../../electron/main.ts');
const src = readFileSync(mainTsPath, 'utf8');

/** Brace-matched extraction of a class method body, by name. */
function extractMethodBody(source, methodName) {
  const sigRe = new RegExp(`(?:private|public)\\s+${methodName}\\s*\\([^)]*\\)\\s*:\\s*\\w+\\s*\\{`);
  const m = sigRe.exec(source);
  assert.ok(m, `could not locate ${methodName} signature in main.ts`);
  let i = m.index + m[0].length;
  let depth = 1;
  const start = i;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  assert.equal(depth, 0, `unbalanced braces while extracting ${methodName}`);
  return source.slice(start, i - 1);
}

test('main.ts imports the pure discoveryPollPlanner.mjs helper (frame counters + scheduling math live there, not inline)', () => {
  assert.match(src, /from '\.\/audio\/discoveryPollPlanner\.mjs'/);
  for (const name of [
    'initPollPlannerState',
    'resetSide as resetPollPlannerSide',
    'dropCandidate as dropPollPlannerCandidate',
    'tick as tickPollPlanner',
    'confirmTimeoutDelayMs',
    'POLL_INTERVAL_MS as DISCOVERY_POLL_INTERVAL_MS',
    'ENERGY_WINDOW_SAMPLES as DISCOVERY_ENERGY_WINDOW_SAMPLES',
  ]) {
    assert.ok(src.includes(name), `expected main.ts to import '${name}' from discoveryPollPlanner.mjs`);
  }
});

test('startDiscoveryPolling schedules on the named interval constant and unrefs the timer', () => {
  const body = extractMethodBody(src, 'startDiscoveryPolling');
  assert.match(
    body,
    /setInterval\(\s*\(\)\s*=>\s*this\.pollDiscoveryEnergy\(side\)\s*,\s*DISCOVERY_POLL_INTERVAL_MS\s*\)/,
    'expected setInterval(..., DISCOVERY_POLL_INTERVAL_MS) polling pollDiscoveryEnergy(side)',
  );
  assert.match(body, /\.unref\?\.\(\)/, 'the poll timer must be unref\'d so an indefinitely-armed side never blocks process exit');
  assert.match(body, /this\.stopDiscoveryPolling\(side\)/, 'must stop any existing timer first -- a re-arm must get a FRESH loop, not a second overlapping interval');
});

test('pollDiscoveryEnergy reads energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES), stamps nowMs, and dispatches through the pure tick planner', () => {
  const body = extractMethodBody(src, 'pollDiscoveryEnergy');
  assert.match(body, /probe\.energyRecent\(DISCOVERY_ENERGY_WINDOW_SAMPLES\)/, 'must poll each candidate with the named energy-window constant');
  assert.match(body, /Date\.now\(\)/, 'must stamp the tick with a real nowMs (required by the reducer\'s energy event)');
  assert.match(body, /tickPollPlanner\(/, 'per-candidate frame counters must be advanced via the pure planner, not inline math');
  assert.match(body, /this\.audioDiscoveryCoordinator\.dispatch\(side,\s*event\)/, 'must dispatch each produced energy event into the coordinator');
});

test('pollDiscoveryEnergy drops a candidate whose energyRecent() call throws, without crashing the tick', () => {
  const body = extractMethodBody(src, 'pollDiscoveryEnergy');
  assert.match(body, /catch\s*\(err\)\s*\{[\s\S]*probes\.delete\(deviceId\)/, 'a failed candidate must be removed from the native probe map');
  assert.match(body, /dropPollPlannerCandidate\(/, 'a failed candidate must also be dropped from the planner\'s frame counters');
});

// Fix iteration 1 (Issue 1): pollDiscoveryEnergy's catch block used to remove
// a failed candidate from the NATIVE probe map and the poll planner but
// dispatched NOTHING into AudioDiscoveryCoordinator -- the pure core's
// perDevice[deviceId] (including a recorded firstConfirmMs) survived, so a
// dead candidate could still win handleConfirmTimeout's tie-break.
test('pollDiscoveryEnergy dispatches candidateDropped into the coordinator for a candidate whose energyRecent() call throws', () => {
  const body = extractMethodBody(src, 'pollDiscoveryEnergy');
  assert.match(
    body,
    /catch\s*\(err\)\s*\{[\s\S]*this\.audioDiscoveryCoordinator\.dispatch\(side,\s*\{\s*type:\s*'candidateDropped',\s*deviceId\s*\}\)/,
    'a candidate dropped due to a failed energyRecent() call must be purged from the pure core via a candidateDropped dispatch, ' +
    'not just removed from the native probe map / poll planner -- otherwise it can survive in perDevice and still win confirmTimeout',
  );
});

test('scheduleDiscoveryConfirmTimeout is idempotent, uses confirmTimeoutDelayMs, dispatches confirmTimeout with nowMs, and unrefs', () => {
  const body = extractMethodBody(src, 'scheduleDiscoveryConfirmTimeout');
  assert.match(body, /if\s*\(\s*this\._discoveryConfirmTimers\[side\]\s*\)\s*return/, 'must be a no-op if already scheduled -- a later confirmer during the same CONFIRMING window must not reset the tie-break window');
  assert.match(body, /confirmTimeoutDelayMs\(DISCOVERY_DEFAULT_CONFIG\)/, 'the delay must come from the pure confirmTimeoutDelayMs helper, not an inline literal');
  assert.match(body, /setTimeout\(/);
  assert.match(body, /type:\s*'confirmTimeout'\s*,\s*nowMs:\s*Date\.now\(\)/, 'must dispatch confirmTimeout with a real nowMs (the reducer requires it on energy events; confirmTimeout should carry one too for consistency/logging)');
  assert.match(body, /\.unref\?\.\(\)/, 'the confirm timer must be unref\'d');
});

test('cancelDiscoveryConfirmTimeout clears the pending timer', () => {
  const body = extractMethodBody(src, 'cancelDiscoveryConfirmTimeout');
  assert.match(body, /clearTimeout\(/);
  assert.match(body, /this\._discoveryConfirmTimers\[side\]\s*=\s*null/);
});

test('emitDiscoveryState wires CONFIRMING -> schedule, everything else -> cancel, HANDOFF/LIVE -> stop polling', () => {
  const emitBody = extractMethodBody(src, 'emitDiscoveryState');
  assert.match(
    emitBody,
    /this\.handleDiscoveryPhaseForEnergyPolling\(side,\s*raw\.phase as string\)/,
    'emitDiscoveryState must forward the phase transition to the energy-polling lifecycle handler',
  );

  const handlerBody = extractMethodBody(src, 'handleDiscoveryPhaseForEnergyPolling');
  assert.match(handlerBody, /phase === 'CONFIRMING'/);
  assert.match(handlerBody, /this\.scheduleDiscoveryConfirmTimeout\(side\)/);
  assert.match(handlerBody, /this\.cancelDiscoveryConfirmTimeout\(side\)/);
  assert.match(handlerBody, /phase === 'HANDOFF'\s*\|\|\s*phase === 'LIVE'/);
  assert.match(handlerBody, /this\.stopDiscoveryPolling\(side\)/);
});

test('discoveryOpenCandidates (re-)arms the poll planner with the opened probe ids and starts polling', () => {
  const body = extractMethodBody(src, 'discoveryOpenCandidates');
  assert.match(
    body,
    /resetPollPlannerSide\(this\._discoveryPollState,\s*side,\s*\[\.\.\.probes\.keys\(\)\]\)/,
    'must reset the planner with exactly the probes that ACTUALLY opened (probes.keys()), not the originally-requested deviceIds',
  );
  assert.match(body, /this\.startDiscoveryPolling\(side\)/);
});

test('stopDiscoveryProbes stops polling and cancels the confirm timer for every torn-down side (no timer leaks)', () => {
  const body = extractMethodBody(src, 'stopDiscoveryProbes');
  assert.match(body, /this\.stopDiscoveryPolling\(s\)/, 'must stop the poll interval in the same place probes are torn down');
  assert.match(body, /this\.cancelDiscoveryConfirmTimeout\(s\)/, 'must cancel any pending confirmTimeout timer in the same place probes are torn down');
});

test('DISCOVERY_POLL_INTERVAL_MS / DISCOVERY_ENERGY_WINDOW_SAMPLES / DISCOVERY_DEFAULT_CONFIG are imported, not redefined as separate literals in main.ts', () => {
  // The energy/confirm-timeout thresholds must live in ONE place
  // (discoveryPollPlanner.mjs / audioDiscoveryCore.mjs's DEFAULT_CONFIG), not
  // be re-declared as a second, potentially-drifting literal in main.ts.
  assert.doesNotMatch(src, /const\s+DISCOVERY_POLL_INTERVAL_MS\s*=\s*\d/);
  assert.doesNotMatch(src, /const\s+DISCOVERY_ENERGY_WINDOW_SAMPLES\s*=\s*\d/);
});
