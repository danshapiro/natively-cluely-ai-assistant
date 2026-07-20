// Pure/executable tests for discoveryPollPlanner.mjs -- the poll-tick
// bookkeeping half of the energy-polling loop (docs/designs/
// audio-device-auto-selection.md Sections 2/3). main.ts owns the timers and
// native probe I/O (setInterval/energyRecent/dispatch); this module owns the
// per-candidate monotonic frame counters and the pure scheduling decisions
// that don't need Electron/native handles -- mirroring the audioDiscoveryCore.mjs
// precedent (a dependency-free reducer the host wraps).
//
// Why frame counters matter: audioDiscoveryCore.mjs's handleEnergy requires
// CONSECUTIVE frames (frame === lastFrame + 1) at level >= energyFloor to
// accumulate a sustained-energy streak. Every poll tick must increment EVERY
// tracked candidate's frame counter, even silent ones -- a candidate that
// goes quiet must still get frame N+1 (at a low level) so a later loud frame
// N+2 correctly resets its streak via the reducer's own consecutive-frame
// accounting, rather than the frame counter itself silently stalling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initPollPlannerState,
  resetSide,
  dropCandidate,
  tick,
  activeCandidates,
  confirmTimeoutDelayMs,
  CONFIRM_TIMEOUT_EPSILON_MS,
  POLL_INTERVAL_MS,
  ENERGY_WINDOW_SAMPLES,
} from '../discoveryPollPlanner.mjs';

test('resetSide initializes a fresh candidate set at frame 0 (first tick produces frame 1)', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a', 'mic-b']);
  assert.deepEqual(activeCandidates(state, 'mic').sort(), ['mic-a', 'mic-b']);

  const levels = new Map([['mic-a', 0.5], ['mic-b', 0.0]]);
  const { events } = tick(state, 'mic', levels, 1000);
  const a = events.find((e) => e.deviceId === 'mic-a');
  const b = events.find((e) => e.deviceId === 'mic-b');
  assert.equal(a.frame, 1);
  assert.equal(b.frame, 1);
});

test('tick assigns nowMs and the exact level supplied to every energy event', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a']);
  const { events } = tick(state, 'mic', new Map([['mic-a', 0.37]]), 42000);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: 'energy', deviceId: 'mic-a', level: 0.37, frame: 1, nowMs: 42000 });
});

test('frame counters increment consecutively across successive ticks for a stable candidate set', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a']);

  let r = tick(state, 'mic', new Map([['mic-a', 0.5]]), 100);
  state = r.state;
  assert.equal(r.events[0].frame, 1);

  r = tick(state, 'mic', new Map([['mic-a', 0.0]]), 200);
  state = r.state;
  assert.equal(r.events[0].frame, 2, 'a silent tick must still advance the frame counter (consecutive-frame accounting)');

  r = tick(state, 'mic', new Map([['mic-a', 0.5]]), 300);
  state = r.state;
  assert.equal(r.events[0].frame, 3);
});

test('a candidate missing from the levels map (still tracked) defaults to level 0, not a skipped tick', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a']);
  const { events } = tick(state, 'mic', new Map(), 100);
  assert.equal(events.length, 1);
  assert.equal(events[0].level, 0);
  assert.equal(events[0].frame, 1, 'the frame counter must still advance even with no reading');
});

test('dropCandidate stops future ticks from producing events for that device without disturbing others', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a', 'mic-b']);
  let r = tick(state, 'mic', new Map([['mic-a', 0.5], ['mic-b', 0.5]]), 100);
  state = r.state;
  assert.equal(r.events.length, 2);

  state = dropCandidate(state, 'mic', 'mic-a');
  assert.deepEqual(activeCandidates(state, 'mic'), ['mic-b']);

  r = tick(state, 'mic', new Map([['mic-b', 0.5]]), 200);
  state = r.state;
  assert.equal(r.events.length, 1, 'dropped candidate must not produce a further energy event');
  assert.equal(r.events[0].deviceId, 'mic-b');
  assert.equal(r.events[0].frame, 2, 'the surviving candidate\'s frame counter must be unaffected by the drop');
});

test('resetSide on re-arm produces FRESH frame counters, not a resume of stale counts', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a']);
  let r = tick(state, 'mic', new Map([['mic-a', 0.5]]), 100);
  r = tick(r.state, 'mic', new Map([['mic-a', 0.5]]), 200);
  assert.equal(r.events[0].frame, 2);

  // Re-arm: a fresh candidate set (even the same device id) must restart at frame 1.
  state = resetSide(r.state, 'mic', ['mic-a']);
  const fresh = tick(state, 'mic', new Map([['mic-a', 0.5]]), 9999);
  assert.equal(fresh.events[0].frame, 1, 'BUG: re-arm must not leak stale frame counters across arms');
});

test('mic and speaker planner states are independent', () => {
  let state = initPollPlannerState();
  state = resetSide(state, 'mic', ['mic-a']);
  state = resetSide(state, 'speaker', ['spk-a']);

  const micTick = tick(state, 'mic', new Map([['mic-a', 0.5]]), 100);
  assert.equal(micTick.events[0].frame, 1);
  // Speaker side must be completely untouched by ticking mic.
  assert.deepEqual(activeCandidates(micTick.state, 'speaker'), ['spk-a']);
  const spkTick = tick(micTick.state, 'speaker', new Map([['spk-a', 0.5]]), 100);
  assert.equal(spkTick.events[0].frame, 1, 'speaker frame counters must start fresh, unaffected by mic ticks');
});

test('confirmTimeoutDelayMs adds the epsilon to config.tieBreakMs', () => {
  const cfg = { tieBreakMs: 250 };
  assert.equal(confirmTimeoutDelayMs(cfg), 250 + CONFIRM_TIMEOUT_EPSILON_MS);
});

test('POLL_INTERVAL_MS and ENERGY_WINDOW_SAMPLES are positive named constants', () => {
  assert.equal(typeof POLL_INTERVAL_MS, 'number');
  assert.ok(POLL_INTERVAL_MS > 0);
  assert.equal(typeof ENERGY_WINDOW_SAMPLES, 'number');
  assert.ok(ENERGY_WINDOW_SAMPLES > 0);
  assert.equal(typeof CONFIRM_TIMEOUT_EPSILON_MS, 'number');
  assert.ok(CONFIRM_TIMEOUT_EPSILON_MS > 0);
});

test('activeCandidates on a side never reset returns an empty list (no phantom candidates)', () => {
  const state = initPollPlannerState();
  assert.deepEqual(activeCandidates(state, 'mic'), []);
  assert.deepEqual(activeCandidates(state, 'speaker'), []);
});
