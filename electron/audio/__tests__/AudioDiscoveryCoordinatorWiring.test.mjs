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

const __dirname = dirname(fileURLToPath(import.meta.url));
const coordinatorPath = join(__dirname, '..', 'AudioDiscoveryCoordinator.ts');
const src = readFileSync(coordinatorPath, 'utf8');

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
