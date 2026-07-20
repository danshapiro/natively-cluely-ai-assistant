// Static source-assertion tests for the per-side discovery generation guard
// (fix iteration 1, Issue 2 -- energy-polling-loop task, quality review of
// commits 6e9613b/59221b6). discoveryOpenStt's speaker branch awaits
// waitForResolvedDeviceTruth for up to 10s with NO cycle identity, unlike the
// rest of main.ts (which guards every async meeting-lifecycle continuation
// with _meetingGeneration / isCurrentMeeting()). A meeting end or re-arm
// during that window lands a stale async dispatch (resolved/winnerFailed) on
// whatever the CURRENT side state happens to be, because the pure core's
// reducer only gates on phase, not on WHICH discovery cycle produced the
// event.
//
// Strategy (matches this directory's existing precedent -- e.g.
// DiscoveryEnergyPollingWiring.test.mjs): brace-matched extraction of
// individual method bodies from the real electron/main.ts source, then
// regex/string assertions on just that method's body -- main.ts cannot be
// imported/instantiated headless.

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
  const sigRe = new RegExp(`(?:private|public)\\s+${methodName}\\s*\\([^)]*\\)\\s*:\\s*[\\w<>\\[\\], |]+\\s*\\{`);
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

test('_discoveryGeneration field exists, per-side, initialized to 0/0 (mirrors _discoveryProbes precedent)', () => {
  assert.match(
    src,
    /private\s+(?:readonly\s+)?_discoveryGeneration\s*:\s*Record<Side,\s*number>\s*=\s*\{\s*mic:\s*0\s*,\s*speaker:\s*0\s*\}/,
    'expected a per-side _discoveryGeneration counter field, initialized to { mic: 0, speaker: 0 }',
  );
});

test('armAudioDiscovery increments _discoveryGeneration[side] on every (re-)arm -- covers both the start and pinnedMissing dispatch paths', () => {
  const body = extractMethodBody(src, 'armAudioDiscovery');
  assert.match(
    body,
    /this\._discoveryGeneration\[side\]\s*(?:\+\+|=\s*this\._discoveryGeneration\[side\]\s*\+\s*1)/,
    'armAudioDiscovery must increment this side\'s generation counter -- it is the single re-arm entry point for both "start" and "pinnedMissing", so incrementing once here covers both',
  );
});

test('stopDiscoveryProbes increments _discoveryGeneration for every torn-down side', () => {
  const body = extractMethodBody(src, 'stopDiscoveryProbes');
  assert.match(
    body,
    /this\._discoveryGeneration\[s\]\s*(?:\+\+|=\s*this\._discoveryGeneration\[s\]\s*\+\s*1)/,
    'stopDiscoveryProbes must increment the generation counter for every side it tears down (meeting-end / app-quit teardown), so any still-in-flight async continuation from THIS cycle is recognized as stale',
  );
});

test('discoveryOpenStt captures the side\'s generation at entry', () => {
  const body = extractMethodBody(src, 'discoveryOpenStt');
  assert.match(
    body,
    /const\s+generation\s*=\s*this\._discoveryGeneration\[side\]/,
    'discoveryOpenStt must snapshot this._discoveryGeneration[side] at entry so later async continuations (mic .then/.catch, speaker .then/.catch/await) can detect a stale cycle',
  );
});

test('dispatchResolved and dispatchWinnerFailed (the only dispatch sites in discoveryOpenStt, reached by every async continuation) are generation-guarded', () => {
  const body = extractMethodBody(src, 'discoveryOpenStt');

  const dispatchResolvedMatch = /const\s+dispatchResolved\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\n {4}\};/.exec(body);
  assert.ok(dispatchResolvedMatch, 'could not locate dispatchResolved body in discoveryOpenStt');
  assert.match(
    dispatchResolvedMatch[1],
    /this\._discoveryGeneration\[side\]\s*!==\s*generation/,
    'dispatchResolved must bail if this._discoveryGeneration[side] has moved on since discoveryOpenStt captured `generation` -- otherwise a stale async resolution can land on (and wrongly resolve/persist for) a later discovery cycle',
  );

  const dispatchWinnerFailedMatch = /const\s+dispatchWinnerFailed\s*=\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\n {4}\};/.exec(body);
  assert.ok(dispatchWinnerFailedMatch, 'could not locate dispatchWinnerFailed body in discoveryOpenStt');
  assert.match(
    dispatchWinnerFailedMatch[1],
    /this\._discoveryGeneration\[side\]\s*!==\s*generation/,
    'dispatchWinnerFailed must bail if this._discoveryGeneration[side] has moved on since discoveryOpenStt captured `generation` -- otherwise a stale async failure can wrongly re-arm/unwind a LATER, unrelated discovery cycle',
  );
});

test('every async dispatch site in discoveryOpenStt (mic .then/.catch, speaker .then/.catch) routes through the generation-guarded dispatchResolved/dispatchWinnerFailed, not a raw coordinator.dispatch', () => {
  const body = extractMethodBody(src, 'discoveryOpenStt');
  // Every dispatch into the coordinator from an async continuation must go
  // through dispatchResolved()/dispatchWinnerFailed(...) -- the only two
  // functions gated on `generation`. A raw `this.audioDiscoveryCoordinator.dispatch(`
  // call elsewhere in the method body would bypass the guard entirely.
  const rawDispatchCalls = [...body.matchAll(/this\.audioDiscoveryCoordinator\.dispatch\(/g)];
  // dispatchResolved/dispatchWinnerFailed themselves each contain exactly one
  // raw dispatch call -- that's fine, those two are the guarded choke point.
  // Assert there are no OTHER raw dispatch calls outside those two functions
  // by counting: exactly 2 raw dispatch() calls total in the whole method.
  assert.equal(
    rawDispatchCalls.length,
    2,
    'expected exactly 2 raw coordinator.dispatch(...) calls in discoveryOpenStt -- one inside dispatchResolved, one inside dispatchWinnerFailed -- ' +
    `every other continuation must route through those two guarded functions (found ${rawDispatchCalls.length})`,
  );
});
