import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initSide, reduceSide, DEFAULT_CONFIG } from '../audioDiscoveryCore.mjs';

// --- Energy scale (Task "energy-polling loop"): DEFAULT_CONFIG.energyFloor
// must be on the SAME scale native-module/src/microphone.rs's/speaker/
// windows.rs's `energy_recent()` actually returns: RMS over the ring's f32
// samples, which are normalized to roughly [-1.0, 1.0] (raw i16 sample /
// 32768.0 -- see microphone.rs line ~406/818/824 and the rms() unit tests
// alongside energy_recent). A floor of literal 100 (the PRE-fix value) is
// unreachable on that scale -- real audio would never confirm and Auto mode
// would hang in ARMED forever even with a correct polling loop wired up.
test('DEFAULT_CONFIG.energyFloor is on the RMS [0,1] scale returned by probe.energyRecent(), not a raw int16 amplitude', () => {
  assert.ok(
    DEFAULT_CONFIG.energyFloor > 0 && DEFAULT_CONFIG.energyFloor < 1,
    `BUG: DEFAULT_CONFIG.energyFloor (${DEFAULT_CONFIG.energyFloor}) is not on the [0,1] RMS scale ` +
    `native-module's energy_recent() returns (f32 samples normalized to roughly [-1,1] via sample/32768.0, ` +
    `then RMS'd) -- a floor >= 1 can never be reached by real audio, so no candidate would ever confirm.`,
  );
});

const cfg = {
  ...DEFAULT_CONFIG,
  energyFloor: 100,
  sustainFrames: 3,
  tieBreakMs: 250,
  osDefaultId: 'mic-default',
};

test('ARMED opens candidates on init', () => {
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  assert.equal(side.phase, 'ARMED');
  assert.deepEqual(side.candidateIds, ['mic-usb', 'mic-default']);
  assert.equal(side.candidate, undefined);
  assert.equal(side.winner, undefined);
  assert.equal(side.proven, false);

  const { state, effects } = reduceSide(side, { type: 'start' }, cfg);

  assert.equal(state.phase, 'ARMED');
  const open = effects.find((e) => e.type === 'openCandidates');
  assert.ok(open, 'expected an openCandidates effect');
  // OS default is prioritized first, then the rest, capped to maxCandidates.
  assert.deepEqual(open.candidateIds, ['mic-default', 'mic-usb']);
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect');
  assert.equal(emit.phase, 'ARMED');
});

test('sustained energy above floor for sustainFrames -> CONFIRMING', () => {
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  const started = reduceSide(side, { type: 'start' }, cfg).state;

  // Frame 1: level 500 on mic-usb -> streak becomes 1, still ARMED.
  const r1 = reduceSide(started, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 1, nowMs: 1000 }, cfg);
  assert.equal(r1.state.phase, 'ARMED');
  assert.equal(r1.state.perDevice['mic-usb'].streak, 1);

  // Frame 2: level 500 again -> streak becomes 2, still ARMED.
  const r2 = reduceSide(r1.state, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 2, nowMs: 1010 }, cfg);
  assert.equal(r2.state.phase, 'ARMED');
  assert.equal(r2.state.perDevice['mic-usb'].streak, 2);

  // Frame 3: level 500 again -> streak reaches sustainFrames (3) -> CONFIRMING,
  // candidate set to mic-usb.
  const r3 = reduceSide(r2.state, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 3, nowMs: 1020 }, cfg);
  assert.equal(r3.state.phase, 'CONFIRMING');
  assert.equal(r3.state.candidate, 'mic-usb');
  const emit = r3.effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect on CONFIRMING');
  assert.equal(emit.phase, 'CONFIRMING');
});

test('single loud frame (transient) does not confirm', () => {
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  const started = reduceSide(side, { type: 'start' }, cfg).state;

  // Frame 1: very loud transient (level 5000) -> streak becomes 1, ARMED.
  const r1 = reduceSide(started, { type: 'energy', deviceId: 'mic-usb', level: 5000, frame: 1, nowMs: 1000 }, cfg);
  assert.equal(r1.state.phase, 'ARMED');
  assert.equal(r1.state.perDevice['mic-usb'].streak, 1);

  // Frame 2: silence (level 0) -> streak resets to 0.
  const r2 = reduceSide(r1.state, { type: 'energy', deviceId: 'mic-usb', level: 0, frame: 2, nowMs: 1010 }, cfg);
  assert.equal(r2.state.phase, 'ARMED');
  assert.equal(r2.state.perDevice['mic-usb'].streak, 0);

  // Frame 3: another loud frame -> streak only reaches 1 (0+1), not sustainFrames.
  const r3 = reduceSide(r2.state, { type: 'energy', deviceId: 'mic-usb', level: 5000, frame: 3, nowMs: 1020 }, cfg);
  assert.equal(r3.state.phase, 'ARMED');
  assert.equal(r3.state.perDevice['mic-usb'].streak, 1);
});

test('winner IS OS default -> latch default sentinel (follow mode)', () => {
  const side = { ...initSide({ candidateIds: ['mic-usb', 'mic-default'] }), phase: 'HANDOFF', winner: 'mic-default' };
  const { state, effects } = reduceSide(side, { type: 'resolved', resolvedId: 'mic-default' }, cfg);

  // Persist rule (design Section 5): resolvedId === osDefaultId -> persist { value: 'default', follow: true }
  const persist = effects.find((e) => e.type === 'persist');
  assert.ok(persist, 'expected a persist effect');
  assert.equal(persist.value, 'default');
  assert.equal(persist.follow, true);

  // Transition to LIVE, set proven=true, persistedValue=value.
  assert.equal(state.phase, 'LIVE');
  assert.equal(state.proven, true);
  assert.equal(state.persistedValue, 'default');

  // Emit emitState { phase: 'LIVE', resolvedId }.
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect');
  assert.equal(emit.phase, 'LIVE');
  assert.equal(emit.resolvedId, 'mic-default');
});

test('winner is NOT OS default -> latch concrete resolved id', () => {
  const side = { ...initSide({ candidateIds: ['mic-usb', 'mic-default'] }), phase: 'HANDOFF', winner: 'mic-usb' };
  // resolvedId is the concrete truth id from the native layer, NOT the requested winner id.
  const { state, effects } = reduceSide(side, { type: 'resolved', resolvedId: 'mic-usb-resolved' }, cfg);

  // Persist rule: resolvedId !== osDefaultId -> persist { value: resolvedId, follow: false }
  const persist = effects.find((e) => e.type === 'persist');
  assert.ok(persist, 'expected a persist effect');
  assert.equal(persist.value, 'mic-usb-resolved');
  assert.equal(persist.follow, false);

  // Transition to LIVE, set proven=true, persistedValue=value.
  assert.equal(state.phase, 'LIVE');
  assert.equal(state.proven, true);
  assert.equal(state.persistedValue, 'mic-usb-resolved');

  // Emit emitState { phase: 'LIVE', resolvedId }.
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect');
  assert.equal(emit.phase, 'LIVE');
  assert.equal(emit.resolvedId, 'mic-usb-resolved');
});

test('winner fails after latch -> re-arm from scratch, no persist', () => {
  // State forced: phase HANDOFF, winner 'b', candidateIds ['b','c'].
  // Losers (i.e. 'c') are already torn down by the host once a winner latched.
  // On winnerFailed we must re-arm from scratch: reset to ARMED, clear
  // winner/candidate/perDevice, and re-open a FRESH candidate set.
  const side = {
    ...initSide({ candidateIds: ['b', 'c'] }),
    phase: 'HANDOFF',
    winner: 'b',
    candidate: 'b',
    perDevice: { b: { streak: 3, lastFrame: 3 }, c: { streak: 0, lastFrame: 3 } },
  };

  const { state, effects } = reduceSide(side, { type: 'winnerFailed' }, cfg);

  // Phase reset to ARMED.
  assert.equal(state.phase, 'ARMED');
  // Winner / candidate / perDevice cleared.
  assert.equal(state.winner, undefined);
  assert.equal(state.candidate, undefined);
  assert.deepEqual(state.perDevice, {});

  // An openCandidates effect is present (re-open a fresh candidate set).
  const open = effects.find((e) => e.type === 'openCandidates');
  assert.ok(open, 'expected an openCandidates effect on winnerFailed');
  assert.ok(Array.isArray(open.candidateIds) && open.candidateIds.length > 0,
    'openCandidates should carry a fresh non-empty candidate set');

  // emitState { phase: 'ARMED' } present.
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect on winnerFailed');
  assert.equal(emit.phase, 'ARMED');

  // NO persist effect (design Section 3: not written until a winner survives to LIVE).
  const persist = effects.find((e) => e.type === 'persist');
  assert.equal(persist, undefined, 'winnerFailed must NOT emit a persist effect');
});

test('stale pinned device at start -> revert to Auto (re-arm)', () => {
  // A pinned device that no longer exists at meeting start should silently
  // revert to Auto (re-arm discovery) instead of falling back / warning.
  // Design Section 5: "If a pinned device is missing at meeting start, that
  // side silently reverts to Auto (re-arms discovery)."
  const side = initSide({ candidateIds: ['a', 'b'], pinnedId: 'gone' });
  assert.equal(side.pinnedId, 'gone');

  const { state, effects } = reduceSide(side, { type: 'pinnedMissing', pinnedId: 'gone' }, cfg);

  // Reverted to ARMED, pin cleared.
  assert.equal(state.phase, 'ARMED');
  assert.equal(state.pinnedId, undefined, 'pinnedId should be cleared on revert to Auto');

  // An openCandidates effect re-arms discovery.
  const open = effects.find((e) => e.type === 'openCandidates');
  assert.ok(open, 'pinnedMissing should re-arm discovery with an openCandidates effect');

  // An emitState effect with phase ARMED signals the pill flip back to Auto.
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'pinnedMissing should emit an emitState effect');
  assert.equal(emit.phase, 'ARMED');

  // No warn effect — reverting to Auto is silent.
  const warn = effects.find((e) => e.type === 'warn');
  assert.equal(warn, undefined, 'pinnedMissing must NOT emit a warn effect');
});

// warning truth table (design Section 5): failure-to-open warns; proven-silence never warns
test('proven side silence does NOT warn; open-failure DOES warn', () => {
  // Row: "Proven device (latched, or manual-and-once-sounded) goes silent -> No"
  // A side that is LIVE and proven true (latched by discovery, heard sound)
  // must NOT emit a warn effect on silence — quiet is normal.
  const provenLive = {
    ...initSide({ candidateIds: ['a', 'b'] }),
    phase: 'LIVE',
    proven: true,
    pinnedId: undefined,
    persistedValue: 'a',
  };
  {
    const { state, effects } = reduceSide(provenLive, { type: 'silence' }, cfg);
    const warn = effects.find((e) => e.type === 'warn');
    assert.equal(warn, undefined, 'silence on a proven (LIVE) side must NOT warn');
    // State unchanged.
    assert.equal(state.phase, 'LIVE');
    assert.equal(state.proven, true);
  }

  // Row: "Discovery exhausted — all candidates fail to OPEN -> Yes"
  // From ARMED, if every candidate failed to open, that's a genuine
  // hardware/permission failure -> warn effect.
  const armed = initSide({ candidateIds: ['a', 'b'] });
  {
    const { state, effects } = reduceSide(armed, { type: 'allCandidatesFailedToOpen' }, cfg);
    const warn = effects.find((e) => e.type === 'warn');
    assert.ok(warn, 'allCandidatesFailedToOpen from ARMED must emit a warn effect');
    // ARMED-in-progress is never warned EXCEPT failure-to-open; state stays ARMED.
    assert.equal(state.phase, 'ARMED');
  }

  // Row: "Manually-picked device that has NEVER produced any sound since
  // selection -> Yes". A manual pick is LIVE but proven false (never heard
  // sound). neverProvenTimeout must warn.
  const manualNeverProven = {
    ...initSide({ candidateIds: ['a', 'b'] }),
    phase: 'LIVE',
    proven: false,
    pinnedId: 'a',
    persistedValue: 'a',
  };
  {
    const { state, effects } = reduceSide(manualNeverProven, { type: 'neverProvenTimeout' }, cfg);
    const warn = effects.find((e) => e.type === 'warn');
    assert.ok(warn, 'neverProvenTimeout on a manual-pick (proven false) side must warn');
    assert.equal(state.phase, 'LIVE');
  }
});

test('non-consecutive frames do not accumulate streak', () => {
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  const started = reduceSide(side, { type: 'start' }, cfg).state;

  // Frame 1: level 500 -> streak becomes 1.
  const r1 = reduceSide(started, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 1, nowMs: 1000 }, cfg);
  assert.equal(r1.state.phase, 'ARMED');
  assert.equal(r1.state.perDevice['mic-usb'].streak, 1);

  // Frame 5: level 500 again, but gap (frames 2-4 missing) -> streak resets to 1, not 2.
  const r2 = reduceSide(r1.state, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 5, nowMs: 1040 }, cfg);
  assert.equal(r2.state.phase, 'ARMED');
  assert.equal(r2.state.perDevice['mic-usb'].streak, 1);
});

test('candidate set is capped at maxCandidates with OS default first', () => {
  const capCfg = { ...cfg, maxCandidates: 2, osDefaultId: 'd' };
  const side = initSide({ candidateIds: ['a', 'b', 'd', 'e'] });
  const { effects } = reduceSide(side, { type: 'start' }, capCfg);
  const open = effects.find((e) => e.type === 'openCandidates');
  assert.ok(open, 'expected an openCandidates effect');
  assert.equal(open.candidateIds.length, 2, 'capped to maxCandidates=2');
  assert.equal(open.candidateIds[0], 'd', 'OS default should be first');
});

test('mic and speaker sides are independent state objects', () => {
  const mic = initSide({ candidateIds: ['mic-a', 'mic-b'] });
  const spk = initSide({ candidateIds: ['spk-a', 'spk-b'] });

  // Two initSide() states share nothing.
  assert.notEqual(mic, spk, 'mic and spk must be different objects');
  assert.notEqual(mic.candidateIds, spk.candidateIds, 'candidateIds arrays must not be shared');

  // Reducing the mic side leaves spk phase ARMED unaffected.
  const micNext = reduceSide(mic, { type: 'energy', deviceId: 'mic-a', level: 500, frame: 1, nowMs: 1000 }, cfg).state;
  assert.equal(micNext.phase, 'ARMED');
  assert.equal(spk.phase, 'ARMED', 'spk phase must still be ARMED after mic reduce');
  assert.notEqual(micNext, spk, 'reduced mic state must not be the spk object');
});

test('energy event without numeric nowMs throws (prevents silent tie-break corruption)', () => {
  // nowMs is required on every energy event: firstConfirmMs feeds the
  // earliest-confirmer tie-break in handleConfirmTimeout, so silently
  // defaulting a missing nowMs to 0 would always win that race.
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  const started = reduceSide(side, { type: 'start' }, cfg).state;
  assert.throws(
    () => reduceSide(started, { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 1 }, cfg),
    /nowMs/,
    'energy event missing numeric nowMs must throw, not silently default'
  );
});

test('confirmTimeout while not CONFIRMING is a no-op', () => {
  const side = initSide({ candidateIds: ['mic-usb', 'mic-default'], pinnedId: undefined });
  const started = reduceSide(side, { type: 'start' }, cfg).state;
  assert.equal(started.phase, 'ARMED');
  const { state, effects } = reduceSide(started, { type: 'confirmTimeout', nowMs: 1000 }, cfg);
  assert.equal(state, started, 'state must be returned unchanged (same reference)');
  assert.deepEqual(effects, []);
});

test('energy event after HANDOFF is a no-op', () => {
  const side = {
    ...initSide({ candidateIds: ['mic-usb', 'mic-default'] }),
    phase: 'HANDOFF',
    winner: 'mic-usb',
  };
  const { state, effects } = reduceSide(
    side,
    { type: 'energy', deviceId: 'mic-usb', level: 500, frame: 1, nowMs: 1000 },
    cfg,
  );
  assert.equal(state, side, 'state must be returned unchanged (same reference)');
  assert.deepEqual(effects, []);
});

// --- Task 2.8: Winner selection + ~250ms tie-break -> OS default ---

test('first candidate to confirm becomes winner (no tie)', () => {
  let s = initSide({ candidateIds: ['mic-default', 'mic-usb'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  for (let f = 1; f <= 3; f++) s = reduceSide(s, { type: 'energy', deviceId: 'mic-usb', level: 400, frame: f, nowMs: 900 }, cfg).state;
  const r = reduceSide(s, { type: 'confirmTimeout', nowMs: 1000 }, cfg);
  assert.equal(r.state.phase, 'HANDOFF');
  assert.equal(r.state.winner, 'mic-usb');
});

test('two confirms within tieBreakMs -> OS default wins', () => {
  let s = initSide({ candidateIds: ['mic-default', 'mic-usb'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  for (let f = 1; f <= 3; f++) s = reduceSide(s, { type: 'energy', deviceId: 'mic-usb', level: 400, frame: f, nowMs: 1000 }, cfg).state;
  for (let f = 1; f <= 3; f++) s = reduceSide(s, { type: 'energy', deviceId: 'mic-default', level: 400, frame: f, nowMs: 1100 }, cfg).state;
  const r = reduceSide(s, { type: 'confirmTimeout', nowMs: 1300 }, cfg);
  assert.equal(r.state.winner, 'mic-default'); // tie-break to OS default
});

// --- Task 2.10: Loser teardown at latch + persist only at LIVE ---

test('teardownLosers fires at latch keeping only the winner', () => {
  let s = initSide({ candidateIds: ['a', 'b', 'c'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  for (let f = 1; f <= 3; f++) s = reduceSide(s, { type: 'energy', deviceId: 'b', level: 400, frame: f, nowMs: 100 }, cfg).state;
  const r = reduceSide(s, { type: 'confirmTimeout', nowMs: 400 }, cfg);
  const td = r.effects.find((e) => e.type === 'teardownLosers');
  assert.deepEqual(td.keep, 'b');
});

test('no persist effect before LIVE', () => {
  let s = initSide({ candidateIds: ['b'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  for (let f = 1; f <= 3; f++) s = reduceSide(s, { type: 'energy', deviceId: 'b', level: 400, frame: f, nowMs: 100 }, cfg).state;
  const r = reduceSide(s, { type: 'confirmTimeout', nowMs: 400 }, cfg);
  assert.ok(!r.effects.some((e) => e.type === 'persist'), 'persist must wait until resolved/LIVE');
});

// --- End-to-end transition through the reducer only (no manual state construction) ---

// --- Fix iteration 1 (Issue 1): 'candidateDropped' purges a failed
// candidate from perDevice/candidateIds so it cannot survive to win
// confirmTimeout after its probe has already died mid-race. ---

test('candidateDropped removes the device from candidateIds and perDevice (ARMED, non-candidate)', () => {
  let s = initSide({ candidateIds: ['a', 'b'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  // 'b' accumulates a streak but never confirms.
  s = reduceSide(s, { type: 'energy', deviceId: 'b', level: 400, frame: 1, nowMs: 100 }, cfg).state;
  assert.ok(s.perDevice['b'], 'perDevice should have an entry for b before drop');

  const { state, effects } = reduceSide(s, { type: 'candidateDropped', deviceId: 'b' }, cfg);

  assert.equal(state.phase, 'ARMED', 'phase unaffected when the dropped device was not the candidate');
  assert.deepEqual(state.candidateIds, ['a'], 'dropped device removed from candidateIds');
  assert.equal(state.perDevice['b'], undefined, 'perDevice entry for the dropped device must be purged');
  assert.ok(!effects.some((e) => e.type === 'warn'), 'no warn: another candidate (a) remains');
});

test('candidateDropped is a no-op outside ARMED/CONFIRMING (e.g. HANDOFF)', () => {
  const side = {
    ...initSide({ candidateIds: ['a', 'b'] }),
    phase: 'HANDOFF',
    winner: 'a',
  };
  const { state, effects } = reduceSide(side, { type: 'candidateDropped', deviceId: 'b' }, cfg);
  assert.equal(state, side, 'state must be returned unchanged (same reference)');
  assert.deepEqual(effects, []);
});

test('THE BUG: a dropped confirmer is purged from perDevice and cannot win confirmTimeout', () => {
  // Reproduces the reported failure mode: candidate 'a' confirms first
  // (becomes state.candidate), candidate 'b' also confirms within the
  // tie-break window, then 'a's probe dies (candidateDropped) BEFORE
  // confirmTimeout fires. Without the fix, 'a' survives in perDevice with
  // its recorded firstConfirmMs and can still win the tie-break/earliest-
  // confirmer race even though its probe is gone.
  let s = initSide({ candidateIds: ['a', 'b'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;

  // 'a' confirms first -> becomes state.candidate, phase CONFIRMING.
  for (let f = 1; f <= 3; f++) {
    s = reduceSide(s, { type: 'energy', deviceId: 'a', level: 400, frame: f, nowMs: 1000 }, cfg).state;
  }
  assert.equal(s.phase, 'CONFIRMING');
  assert.equal(s.candidate, 'a');

  // 'b' also confirms, within the tie-break window.
  for (let f = 1; f <= 3; f++) {
    s = reduceSide(s, { type: 'energy', deviceId: 'b', level: 400, frame: f, nowMs: 1050 }, cfg).state;
  }
  assert.ok(s.perDevice['b'].firstConfirmMs !== undefined, 'b should have confirmed too');

  // 'a's probe dies mid-race -- dropped BEFORE confirmTimeout fires.
  const dropped = reduceSide(s, { type: 'candidateDropped', deviceId: 'a' }, cfg);
  s = dropped.state;

  assert.equal(s.perDevice['a'], undefined, 'dropped candidate a must be purged from perDevice');
  assert.equal(s.candidateIds.includes('a'), false, 'dropped candidate a must be purged from candidateIds');
  // Re-evaluation: another confirmer (b) exists, so we stay CONFIRMING with
  // b as the new candidate rather than falling back to ARMED.
  assert.equal(s.phase, 'CONFIRMING', 'a remaining confirmer (b) keeps the side in CONFIRMING');
  assert.equal(s.candidate, 'b', 'b becomes the new candidate after a is dropped');

  // Now confirmTimeout fires: the winner must be 'b', NEVER the dropped 'a'.
  const r = reduceSide(s, { type: 'confirmTimeout', nowMs: 1400 }, cfg);
  assert.equal(r.state.phase, 'HANDOFF');
  assert.notEqual(r.state.winner, 'a', 'BUG: a dead/dropped candidate must never win confirmTimeout');
  assert.equal(r.state.winner, 'b');
});

test('candidateDropped: dropped candidate was the ONLY confirmer -> reverts to ARMED, clears candidate', () => {
  let s = initSide({ candidateIds: ['a', 'b'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  for (let f = 1; f <= 3; f++) {
    s = reduceSide(s, { type: 'energy', deviceId: 'a', level: 400, frame: f, nowMs: 1000 }, cfg).state;
  }
  assert.equal(s.phase, 'CONFIRMING');
  assert.equal(s.candidate, 'a');

  const { state, effects } = reduceSide(s, { type: 'candidateDropped', deviceId: 'a' }, cfg);

  assert.equal(state.phase, 'ARMED', 'no other confirmer exists -> revert to ARMED');
  assert.equal(state.candidate, undefined, 'candidate must be cleared');
  const emit = effects.find((e) => e.type === 'emitState');
  assert.ok(emit, 'expected an emitState effect signalling the phase change back to ARMED');
  assert.equal(emit.phase, 'ARMED');
  // Still one other (non-confirming) candidate left ('b'), so no exhaustion warn.
  assert.ok(!effects.some((e) => e.type === 'warn'), 'b is still a live candidate -- not exhausted');
});

test('candidateDropped: last remaining candidate dropped mid-race -> warn (discovery exhausted), stays ARMED', () => {
  let s = initSide({ candidateIds: ['a'] });
  s = reduceSide(s, { type: 'start' }, cfg).state;
  assert.deepEqual(s.candidateIds, ['a']);

  const { state, effects } = reduceSide(s, { type: 'candidateDropped', deviceId: 'a' }, cfg);

  assert.deepEqual(state.candidateIds, [], 'candidateIds must be empty -- the only candidate was dropped');
  assert.equal(state.phase, 'ARMED', 'ARMED with zero candidates rather than any other terminal phase');
  const warn = effects.find((e) => e.type === 'warn');
  assert.ok(warn, 'expected a warn effect -- discovery is exhausted mid-race, polling nothing forever otherwise');
});

test('end-to-end: ARMED -> CONFIRMING -> HANDOFF -> LIVE via reducer only', () => {
  let s = initSide({ candidateIds: ['mic-default', 'mic-usb'] });
  let r;

  // start -> ARMED with openCandidates + emitState.
  r = reduceSide(s, { type: 'start' }, cfg);
  s = r.state;
  assert.equal(s.phase, 'ARMED');
  assert.ok(r.effects.some((e) => e.type === 'openCandidates'));

  // sustained energy on mic-usb -> CONFIRMING (no longer jumps past it).
  for (let f = 1; f <= 3; f++) {
    r = reduceSide(s, { type: 'energy', deviceId: 'mic-usb', level: 400, frame: f, nowMs: 1000 }, cfg);
    s = r.state;
  }
  assert.equal(s.phase, 'CONFIRMING');
  assert.equal(s.candidate, 'mic-usb');
  // Still in CONFIRMING: no teardown/openStt/persist yet.
  assert.ok(!r.effects.some((e) => e.type === 'teardownLosers'));
  assert.ok(!r.effects.some((e) => e.type === 'openStt'));
  assert.ok(!r.effects.some((e) => e.type === 'persist'));

  // confirmTimeout (no competing confirm) -> HANDOFF, winner latched,
  // openStt + teardownLosers emitted, NO persist (persist waits for LIVE).
  r = reduceSide(s, { type: 'confirmTimeout', nowMs: 1500 }, cfg);
  s = r.state;
  assert.equal(s.phase, 'HANDOFF');
  assert.equal(s.winner, 'mic-usb');
  assert.ok(r.effects.some((e) => e.type === 'openStt'));
  const td = r.effects.find((e) => e.type === 'teardownLosers');
  assert.ok(td, 'expected teardownLosers at latch');
  assert.equal(td.keep, 'mic-usb');
  assert.ok(!r.effects.some((e) => e.type === 'persist'), 'persist must not fire at HANDOFF');

  // resolved (truth id matches winner) -> LIVE, persist fires, proven=true.
  r = reduceSide(s, { type: 'resolved', resolvedId: 'mic-usb-resolved' }, cfg);
  s = r.state;
  assert.equal(s.phase, 'LIVE');
  assert.equal(s.proven, true);
  const persist = r.effects.find((e) => e.type === 'persist');
  assert.ok(persist, 'expected persist at LIVE');
  assert.equal(persist.value, 'mic-usb-resolved');
  assert.equal(persist.follow, false);
});
