// Static source-assertion test for the two-branch discovery latch write path
// (Task 3.5, design Section 5).
//
// The persist DiscoveryDeps callback fires once the pure core's HANDOFF ->
// LIVE 'resolved' transition has already computed value/follow from the
// RESOLVED (truth) device id -- never the requested one
// (SystemAudioCapture.ts:90's resolved_device / getResolvedDeviceId truth
// pattern). This test pins:
//   1. the truth-id source is actually referenced somewhere in main.ts
//      (getResolvedDeviceId / resolved_device / resolvedDeviceId), and
//   2. a discovery-latch persist path exists that is distinct from the
//      bare 'default' sentinel handling already present elsewhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

test('latch write uses the resolved (truth) device id, not the requested id', () => {
  assert.match(src, /getResolvedDeviceId|get_resolved_device_id|resolved_device|resolvedDeviceId/);
});

test('latch write is two-branch: default sentinel vs concrete id', () => {
  assert.match(src, /'default'/);
  assert.match(src, /discovery.*latch|latch.*persist|persistPreference/i);
});

test('discoveryOpenStt dispatches the resolved event with the truth id (never the requested one)', () => {
  const i = src.indexOf('private discoveryOpenStt');
  assert.notEqual(i, -1, 'discoveryOpenStt method not found');
  // Fix iteration 3 widened this window (was 3000): the leak-1/2/3 fix added
  // substantial doc comments and per-side named status handlers ahead of the
  // dispatchResolved definition, pushing it further from the method start.
  // Task 4.6 widened it again (was 6000): discovery-fixture mode's HANDOFF
  // continuation bridge (setPendingFixtureStartOffsetBytes/
  // setPendingFixtureResolvedDeviceId, doc-commented in place) added more
  // text ahead of dispatchResolved too.
  // Task 6 widened it again (was 7500): the debug meeting-audio recorder's
  // plan-mandated pre-roll rate stamp (Task 3) added ~450 chars inside
  // discoveryOpenStt ahead of the dispatchResolved definition.
  const slice = src.slice(i, i + 9500);
  assert.match(slice, /getResolvedDeviceId/);
  assert.match(slice, /type:\s*'resolved'/);
});

test('persistDiscoveryLatch broadcasts a discovery-latched event carrying { side, value, follow }', () => {
  const i = src.indexOf('private persistDiscoveryLatch');
  assert.notEqual(i, -1, 'persistDiscoveryLatch method not found');
  // Task 4.7 widened this window (was 1200): the fixtureLog('discovery_latched', ...)
  // call (design Section 8's fixture-smoke discovery scenario) added a doc
  // comment + line ahead of the sendToSettingsSurfaces('discovery-latched', ...) call.
  const slice = src.slice(i, i + 1800);
  assert.match(slice, /discovery-latched/);
  assert.match(slice, /side,\s*value,\s*follow/);
});
