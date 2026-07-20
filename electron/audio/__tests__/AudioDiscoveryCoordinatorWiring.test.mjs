// Static wiring assertions for AudioDiscoveryCoordinator.ts
//
// The coordinator is a thin wrapper over the pure decision core
// (audioDiscoveryCore.mjs). It holds per-side state and executes effects via
// injected dependencies. This test reads the .ts source as a string and
// asserts the wiring that can't be exercised headless in WSL (no Electron /
// native modules):
//
//   1. decisions are delegated to the pure core (import + reduceSide call)
//   2. the coordinator composes with the existing teardown mutex discipline
//      (recovery / default-switch flags) so it does not race those flows
//   3. the coordinator holds NO decision-logic literals (energyFloor /
//      sustainFrames) — all thresholds live in the pure core / DEFAULT_CONFIG
//
// This mirrors the precedent of the other static source-assertion tests in
// this directory (e.g. MicRecoveryUsesCanonicalWiring.test.mjs).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioDiscoveryCoordinator } from '../AudioDiscoveryCoordinator.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const coordinatorPath = join(__dirname, '..', 'AudioDiscoveryCoordinator.ts');
const src = readFileSync(coordinatorPath, 'utf8');

/** Minimal fake DiscoveryDeps recording effects per side for assertions. */
function makeDeps() {
  const effects = { mic: [], speaker: [] };
  return {
    effects,
    openCandidates: (side, candidateIds) => effects[side].push({ type: 'openCandidates', candidateIds }),
    teardownLosers: (side, keep) => effects[side].push({ type: 'teardownLosers', keep }),
    openStt: (side, winner) => effects[side].push({ type: 'openStt', winner }),
    persist: (side, value, follow) => effects[side].push({ type: 'persist', value, follow }),
    emitState: () => {},
    warn: () => {},
    isRecoveryInProgress: () => false,
    isDefaultSwitchInProgress: () => false,
  };
}

test('coordinator delegates decisions to the pure core', () => {
  // The decision logic must live in audioDiscoveryCore.mjs, not here.
  // The coordinator imports initSide/reduceSide/DEFAULT_CONFIG from it and
  // calls reduceSide() to advance each side's state machine.
  const importsCore = /from '\.\/audioDiscoveryCore\.mjs'/.test(src);
  const callsReduceSide = /reduceSide\(/.test(src);
  if (!importsCore) {
    throw new Error("expected import from './audioDiscoveryCore.mjs'");
  }
  if (!callsReduceSide) {
    throw new Error('expected a reduceSide() call delegating decisions to the core');
  }
});

test('coordinator composes with existing teardown mutex discipline', () => {
  // Design Section 6: the coordinator must participate in the existing mutex
  // flags (_systemAudioRecoveryInProgress / _defaultOutputSwitchInProgress)
  // so loser teardown and winner latch do not race recovery / default-switch.
  // The injected deps surface these as isRecoveryInProgress() /
  // isDefaultSwitchInProgress(); both names AND the underlying flag names
  // must appear so the wiring is auditable from source.
  const required = [
    'isRecoveryInProgress',
    'isDefaultSwitchInProgress',
    '_systemAudioRecoveryInProgress',
    '_defaultOutputSwitchInProgress',
  ];
  const missing = required.filter((name) => !src.includes(name));
  if (missing.length > 0) {
    throw new Error(`missing mutex-discipline references: ${missing.join(', ')}`);
  }
});

// --- Per-side OS-default config threading ---
//
// Bug: DiscoveryConfig was a single object shared by BOTH sides, and
// osDefaultId was never assigned by anything -- the ~250ms tie-break's
// OS-default preference (design Section 2) and the follow-default persist
// rule (design Section 5) were dead code. resetSide must accept a per-side
// osDefaultId that reaches the pure core's reducer for THAT side only, so
// mic and speaker (which have independent OS defaults) never see each
// other's config.

test('resetSide threads a per-side osDefaultId into the tie-break decision -- mic and speaker do not share it', () => {
  const deps = makeDeps();
  const coordinator = new AudioDiscoveryCoordinator(deps);

  // Distinct OS defaults per side, on purpose: if the coordinator held one
  // shared config, arming speaker second would clobber mic's osDefaultId.
  coordinator.resetSide('mic', ['mic-default', 'mic-usb'], undefined, 'mic-default');
  coordinator.resetSide('speaker', ['spk-default', 'spk-usb'], undefined, 'spk-default');

  coordinator.dispatch('mic', { type: 'start' });
  coordinator.dispatch('speaker', { type: 'start' });

  // Tie both mic candidates within tieBreakMs -> mic's OWN osDefaultId (mic-default) must win.
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-usb', level: 400, frame: f, nowMs: 1000 });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-default', level: 400, frame: f, nowMs: 1100 });
  coordinator.dispatch('mic', { type: 'confirmTimeout', nowMs: 1300 });
  const micOpenStt = deps.effects.mic.find((e) => e.type === 'openStt');
  assert.ok(micOpenStt, 'expected an openStt effect on the mic side');
  assert.equal(micOpenStt.winner, 'mic-default', "mic tie-break must resolve to mic's OWN osDefaultId");

  // Tie both speaker candidates -> speaker's OWN osDefaultId (spk-default) must win,
  // proving speaker used its own config, not mic's (or none).
  for (let f = 1; f <= 3; f++) coordinator.dispatch('speaker', { type: 'energy', deviceId: 'spk-usb', level: 400, frame: f, nowMs: 1000 });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('speaker', { type: 'energy', deviceId: 'spk-default', level: 400, frame: f, nowMs: 1100 });
  coordinator.dispatch('speaker', { type: 'confirmTimeout', nowMs: 1300 });
  const spkOpenStt = deps.effects.speaker.find((e) => e.type === 'openStt');
  assert.ok(spkOpenStt, 'expected an openStt effect on the speaker side');
  assert.equal(spkOpenStt.winner, 'spk-default', "speaker tie-break must resolve to speaker's OWN osDefaultId");
});

test('resetSide osDefaultId drives the follow-default persist rule at LIVE', () => {
  const deps = makeDeps();
  const coordinator = new AudioDiscoveryCoordinator(deps);
  coordinator.resetSide('mic', ['mic-default'], undefined, 'mic-default');
  coordinator.dispatch('mic', { type: 'start' });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-default', level: 400, frame: f, nowMs: 100 });
  coordinator.dispatch('mic', { type: 'confirmTimeout', nowMs: 400 });
  coordinator.dispatch('mic', { type: 'resolved', resolvedId: 'mic-default' });

  const persist = deps.effects.mic.find((e) => e.type === 'persist');
  assert.ok(persist, 'expected a persist effect at LIVE');
  assert.equal(persist.value, 'default', 'resolvedId === osDefaultId must persist the default sentinel');
  assert.equal(persist.follow, true, 'resolvedId === osDefaultId must set follow=true');
});

test('resetSide refreshes osDefaultId at arm time (not a stale constructor-time snapshot)', () => {
  const deps = makeDeps();
  const coordinator = new AudioDiscoveryCoordinator(deps);

  // First arm: OS default is 'mic-a'.
  coordinator.resetSide('mic', ['mic-a', 'mic-b'], undefined, 'mic-a');
  coordinator.dispatch('mic', { type: 'start' });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-a', level: 400, frame: f, nowMs: 100 });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-b', level: 400, frame: f, nowMs: 150 });
  coordinator.dispatch('mic', { type: 'confirmTimeout', nowMs: 300 });
  const firstWinner = deps.effects.mic.find((e) => e.type === 'openStt').winner;
  assert.equal(firstWinner, 'mic-a', 'first arm: OS default mic-a should win the tie');

  // Re-arm (e.g. a later meeting): OS default has since changed to 'mic-b'
  // (simulates a Bluetooth headset swap between sessions). The stale
  // constructor-time value must NOT leak into this arm.
  deps.effects.mic.length = 0;
  coordinator.resetSide('mic', ['mic-a', 'mic-b'], undefined, 'mic-b');
  coordinator.dispatch('mic', { type: 'start' });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-a', level: 400, frame: f, nowMs: 100 });
  for (let f = 1; f <= 3; f++) coordinator.dispatch('mic', { type: 'energy', deviceId: 'mic-b', level: 400, frame: f, nowMs: 150 });
  coordinator.dispatch('mic', { type: 'confirmTimeout', nowMs: 300 });
  const secondWinner = deps.effects.mic.find((e) => e.type === 'openStt').winner;
  assert.equal(secondWinner, 'mic-b', 're-arm must use the FRESH osDefaultId, not the first arm\'s stale value');
});

test('coordinator holds no decision logic', () => {
  // No decision-logic literals may live in the wrapper. The energy floor and
  // sustained-frame count belong exclusively to the pure core's DEFAULT_CONFIG;
  // their presence here would mean the coordinator is making decisions instead
  // of delegating.
  const hasEnergyFloorLiteral = /energyFloor\s*[:=]\s*\d/.test(src);
  const hasSustainFramesLiteral = /sustainFrames\s*[:=]\s*\d/.test(src);
  if (hasEnergyFloorLiteral) {
    throw new Error('coordinator must not define an energyFloor numeric literal');
  }
  if (hasSustainFramesLiteral) {
    throw new Error('coordinator must not define a sustainFrames numeric literal');
  }
});
