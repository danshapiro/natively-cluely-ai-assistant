// Pure decision core for per-side audio device discovery.
//
// This module is a dependency-free reducer (mirrors the precedent of
// systemAudioHealthClassifier.mjs): no Electron/native handles. Side effects
// are returned as an array of intents for the host to execute.
//
// State machine (per side — mic and speaker are independent):
//   ARMED      -> candidates open, rolling buffers, listening for sustained energy
//   CONFIRMING -> one or more candidates passed the sustained-energy gate;
//                 competing confirmations keep accumulating (each records its
//                 own firstConfirmMs) until confirmTimeout picks a winner
//   HANDOFF    -> winner latched; losers torn down; STT stream opening with pre-roll
//   LIVE       -> normal streaming; discovery machinery torn down
//
// This file implements the full ARMED -> CONFIRMING -> HANDOFF -> LIVE path
// (Tasks 2.6-2.10): sustained-energy confirmation, the confirmTimeout event
// that resolves CONFIRMING -> HANDOFF (winner selection + ~250ms tie-break to
// the OS default, per-side loser teardown), and the resolved event that
// resolves HANDOFF -> LIVE (persist + proven).

const DEFAULT_CONFIG = Object.freeze({
  // Energy scale (Task "energy-polling loop", design Open Questions): this
  // MUST match the scale native-module's probe.energyRecent(frames) actually
  // returns -- RMS over the probe ring's f32 samples, which are normalized to
  // roughly [-1.0, 1.0] (raw i16 sample / 32768.0 -- see
  // native-module/src/microphone.rs's capture callback and its `rms()` unit
  // tests, mirrored in speaker/windows.rs). 0.02 is a conservative starting
  // floor (real speech typically RMS's well above this; true silence/noise
  // floor typically well below it) -- NOT yet tuned against real hardware.
  // POC-TUNABLE: adjust once Windows POC gates 1/3 exercise real mic/loopback
  // hardware (design Section 7 / Open Questions). The prior value (100) was
  // on the WRONG scale entirely (raw int16 amplitude, ~0..32767) and could
  // never be reached by an RMS of samples in [-1,1] -- no candidate would
  // ever confirm, so Auto mode would hang in ARMED forever regardless of how
  // the polling loop dispatching 'energy' events was wired.
  energyFloor: 0.02,
  // sustainFrames * the ~100ms poll cadence (discoveryPollPlanner.mjs's
  // POLL_INTERVAL_MS) = ~300ms minimum sustained energy before a candidate
  // confirms -- long enough to reject a single click/keyboard transient/pop
  // (design Section 2: "sustained, not clicks"), short enough not to delay
  // real speech noticeably.
  sustainFrames: 3,
  // ~250ms tie-break -> OS default (design Section 2).
  tieBreakMs: 250,
  maxCandidates: 4,
  osDefaultId: undefined,
});

/**
 * Initialize per-side discovery state.
 * @param {{candidateIds?: string[], pinnedId?: string}} [opts]
 * @returns {object}
 */
export function initSide(opts = {}) {
  const candidateIds = Array.isArray(opts.candidateIds) ? [...opts.candidateIds] : [];
  return {
    phase: 'ARMED',
    candidateIds,
    pinnedId: opts.pinnedId,
    candidate: undefined,
    winner: undefined,
    perDevice: {},
    proven: false,
    persistedValue: undefined,
  };
}

/**
 * Prioritized cap on the candidate set: OS default first, then the rest,
 * sliced to maxCandidates (design Section 2).
 * @param {string[]} candidateIds
 * @param {object} cfg
 * @returns {string[]}
 */
function capCandidates(candidateIds, cfg) {
  const cap = cfg.maxCandidates ?? DEFAULT_CONFIG.maxCandidates;
  const osDefaultId = cfg.osDefaultId;
  if (!osDefaultId || !candidateIds.includes(osDefaultId)) {
    return candidateIds.slice(0, cap);
  }
  const rest = candidateIds.filter((id) => id !== osDefaultId);
  return [osDefaultId, ...rest].slice(0, cap);
}

/**
 * Pure reducer. Returns { state, effects } where effects is an array of intents:
 *   { type: 'openCandidates', candidateIds }
 *   { type: 'emitState', phase, candidate?, winner? }
 *   { type: 'openStt' }
 *   { type: 'teardownLosers', keep }
 *   { type: 'persist', value, follow }
 *
 * @param {object} state
 * @param {{type: string}} event
 * @param {object} cfg
 * @returns {{state: object, effects: object[]}}
 */
export function reduceSide(state, event, cfg = DEFAULT_CONFIG) {
  switch (event.type) {
    case 'start':
      return handleStart(state, cfg);
    case 'energy':
      return handleEnergy(state, event, cfg);
    case 'confirmTimeout':
      return handleConfirmTimeout(state, event, cfg);
    case 'resolved':
      return handleResolved(state, event, cfg);
    case 'winnerFailed':
      return handleWinnerFailed(state, cfg);
    case 'pinnedMissing':
      return handlePinnedMissing(state, cfg);
    case 'candidateDropped':
      return handleCandidateDropped(state, event, cfg);
    case 'silence':
      return handleSilence(state, cfg);
    case 'allCandidatesFailedToOpen':
      return handleAllCandidatesFailedToOpen(state, cfg);
    case 'neverProvenTimeout':
      return handleNeverProvenTimeout(state, cfg);
    default:
      return { state, effects: [] };
  }
}

function handleStart(state, cfg) {
  if (state.phase !== 'ARMED') {
    return { state, effects: [] };
  }
  const candidateIds = capCandidates(state.candidateIds, cfg);
  return {
    state: { ...state, phase: 'ARMED' },
    effects: [
      { type: 'openCandidates', candidateIds },
      { type: 'emitState', phase: 'ARMED' },
    ],
  };
}

/**
 * Energy event: accumulates a per-device sustained-energy streak. Runs in
 * BOTH ARMED and CONFIRMING — once one candidate confirms (ARMED ->
 * CONFIRMING), competing candidates keep accumulating their own streaks and
 * may register their own firstConfirmMs while CONFIRMING is in progress, so
 * confirmTimeout can later apply the ~250ms tie-break (design Section 2).
 * The first-ever confirmer becomes `state.candidate`; later confirmers during
 * CONFIRMING do not change it (they only add themselves to the confirm set).
 */
function handleEnergy(state, event, cfg) {
  if (state.phase !== 'ARMED' && state.phase !== 'CONFIRMING') {
    return { state, effects: [] };
  }
  const { deviceId, level, frame, nowMs } = event;
  if (typeof nowMs !== 'number') {
    // firstConfirmMs (below) feeds the earliest-confirmer tie-break in
    // handleConfirmTimeout. Silently defaulting a missing nowMs to 0 would
    // always win that race, bypassing the tie-break entirely. Fail loudly
    // instead of corrupting winner selection.
    throw new Error(
      `energy event requires a numeric nowMs (deviceId=${deviceId}, got ${JSON.stringify(nowMs)})`,
    );
  }
  const floor = cfg.energyFloor ?? DEFAULT_CONFIG.energyFloor;
  const sustainFrames = cfg.sustainFrames ?? DEFAULT_CONFIG.sustainFrames;

  const prev = state.perDevice[deviceId] || { streak: 0, lastFrame: undefined, firstConfirmMs: undefined };

  let streak;
  if (level >= floor && prev.lastFrame != null && frame === prev.lastFrame + 1) {
    streak = prev.streak + 1;
  } else if (level >= floor) {
    streak = 1;
  } else {
    streak = 0;
  }

  const alreadyConfirmed = prev.firstConfirmMs !== undefined;
  const justConfirmed = streak >= sustainFrames && !alreadyConfirmed;
  const firstConfirmMs = alreadyConfirmed ? prev.firstConfirmMs : justConfirmed ? nowMs : undefined;

  const perDevice = {
    ...state.perDevice,
    [deviceId]: { streak, lastFrame: frame, firstConfirmMs },
  };

  if (justConfirmed && state.phase === 'ARMED') {
    // First-ever confirmer: latch phase + candidate, emit the CONFIRMING transition.
    return {
      state: { ...state, phase: 'CONFIRMING', candidate: deviceId, perDevice },
      effects: [{ type: 'emitState', phase: 'CONFIRMING', candidate: deviceId }],
    };
  }

  // Already CONFIRMING (or this device confirmed but wasn't first): keep
  // accumulating state for confirmTimeout's tie-break, no phase/effect change.
  return {
    state: { ...state, perDevice },
    effects: [],
  };
}

/**
 * confirmTimeout event: resolves CONFIRMING -> HANDOFF (design Section 2/3).
 *
 * Winner selection: among all devices that reached firstConfirmMs, the
 * earliest confirmer wins outright UNLESS a second device also confirmed
 * within cfg.tieBreakMs (~250ms) of the earliest — in that tie case, the OS
 * default device wins if it is among the tied confirmers, else the earliest
 * confirmer stands. A single confirmer always resolves without a tie-break.
 *
 * Latches state.winner, transitions to HANDOFF, and emits openStt +
 * teardownLosers { keep: winner } (design Section 3: losers torn down
 * immediately at latch) + emitState. No persist here — persistence only
 * happens once the winner survives to LIVE via the resolved event.
 */
function handleConfirmTimeout(state, _event, cfg) {
  if (state.phase !== 'CONFIRMING') {
    return { state, effects: [] };
  }
  const tieBreakMs = cfg.tieBreakMs ?? DEFAULT_CONFIG.tieBreakMs;
  const osDefaultId = cfg.osDefaultId ?? DEFAULT_CONFIG.osDefaultId;

  const confirmed = Object.entries(state.perDevice)
    .filter(([, v]) => v.firstConfirmMs !== undefined)
    .map(([id, v]) => ({ id, firstConfirmMs: v.firstConfirmMs }))
    .sort((a, b) => a.firstConfirmMs - b.firstConfirmMs);

  // Defensive fallback: no device has confirmed yet (confirmTimeout fired
  // before any sustained energy was seen). Fall back to state.candidate
  // (may itself be undefined) rather than leaving winner unset.
  let winner = state.candidate;
  if (confirmed.length > 0) {
    const first = confirmed[0];
    const tied = confirmed.filter((c) => c.firstConfirmMs - first.firstConfirmMs <= tieBreakMs);
    if (tied.length > 1) {
      const defaultAmongTied = tied.find((c) => c.id === osDefaultId);
      winner = defaultAmongTied ? defaultAmongTied.id : first.id;
    } else {
      winner = first.id;
    }
  }

  return {
    state: { ...state, phase: 'HANDOFF', winner },
    effects: [
      { type: 'openStt' },
      { type: 'teardownLosers', keep: winner },
      { type: 'emitState', phase: 'HANDOFF', winner },
    ],
  };
}

/**
 * Resolve event: fired once the STT stream is live and the native
 * resolved_device truth id is known.
 *
 * Persist rule (design Section 5):
 *   if event.resolvedId === cfg.osDefaultId -> persist { value:'default', follow:true }
 *   else                                     -> persist { value: resolvedId, follow:false }
 *
 * ALWAYS uses the resolved (truth) id, never the requested (winner) id.
 * Transition to LIVE, set proven=true, persistedValue=value.
 * Emit emitState { phase:'LIVE', resolvedId }.
 */
function handleResolved(state, event, cfg) {
  if (state.phase !== 'HANDOFF') {
    return { state, effects: [] };
  }
  const { resolvedId } = event;
  const osDefaultId = cfg.osDefaultId ?? DEFAULT_CONFIG.osDefaultId;

  const isDefault = resolvedId === osDefaultId;
  const value = isDefault ? 'default' : resolvedId;
  const follow = isDefault;

  return {
    state: {
      ...state,
      phase: 'LIVE',
      proven: true,
      persistedValue: value,
    },
    effects: [
      { type: 'persist', value, follow },
      { type: 'emitState', phase: 'LIVE', resolvedId },
    ],
  };
}

/**
 * Winner-failed-after-latch: the STT stream for the latched winner failed to
 * come up. Re-arm the discovery from scratch.
 *
 * By the time we reach HANDOFF, the host has already torn down the losing
 * candidates' rolling buffers/streams (they were discarded once the winner
 * latched). Re-arming therefore must re-open a FRESH candidate set rather
 * than resume stale per-device streaks — those are gone.
 *
 * Reset phase to ARMED, clear winner/candidate/perDevice, and emit
 * openCandidates (fresh set) + emitState { phase:'ARMED' }.
 *
 * No persist effect: per design Section 3 the persisted value is not written
 * until a winner survives all the way to LIVE. A failed winner has not
 * survived, so we leave persistence untouched.
 */
function handleWinnerFailed(state, cfg) {
  if (state.phase !== 'HANDOFF') {
    return { state, effects: [] };
  }
  const candidateIds = capCandidates(state.candidateIds, cfg);
  return {
    state: {
      ...state,
      phase: 'ARMED',
      winner: undefined,
      candidate: undefined,
      perDevice: {},
    },
    effects: [
      { type: 'openCandidates', candidateIds },
      { type: 'emitState', phase: 'ARMED' },
    ],
  };
}

/**
 * candidateDropped event (fix iteration 1, Issue 1): a candidate's native
 * probe died mid-race (pollDiscoveryEnergy's catch block -- energyRecent()
 * threw). Valid in ARMED and CONFIRMING only -- once HANDOFF/LIVE has
 * claimed a winner, the losing probes are already torn down via
 * teardownLosers, so a late-arriving drop for an already-decided race is a
 * no-op (falls through to the default `return { state, effects: [] }` in
 * reduceSide).
 *
 * Without this event, a candidate that had already confirmed (recorded a
 * firstConfirmMs in perDevice) but whose probe then died BEFORE
 * confirmTimeout fires would survive in perDevice and could still WIN the
 * earliest-confirmer/tie-break race in handleConfirmTimeout, even though
 * nothing is left to hand off to (discoveryOpenStt would then find no probe
 * for the "winner" and have to burn a full winnerFailed self-heal cycle) --
 * contrary to the design's "a candidate fails -> dropped silently".
 *
 * Always purges the dropped device from BOTH candidateIds and perDevice.
 * Two additional re-evaluations layer on top of that baseline purge:
 *
 * 1. If the dropped device was CONFIRMING's `state.candidate` (the
 *    first-ever confirmer), re-evaluate who should hold that role: if
 *    another device has ALSO confirmed (has a firstConfirmMs in the
 *    post-purge perDevice), the earliest remaining confirmer becomes the
 *    new candidate and the side stays in CONFIRMING (emitState signals the
 *    pill update to the renderer). If no other confirmer exists, the race
 *    has nothing left to confirm on, so the side reverts to ARMED (clearing
 *    `candidate`) -- emitState's phase:'ARMED' effect is what drives
 *    handleDiscoveryPhaseForEnergyPolling's cancelDiscoveryConfirmTimeout()
 *    in main.ts, so the pending confirmTimeout timer for the now-abandoned
 *    CONFIRMING window is correctly cancelled rather than firing later
 *    against a state that has already moved on.
 * 2. If purging emptied candidateIds entirely (the dropped device was the
 *    LAST candidate left, mid-race, before anything else could even be
 *    opened/confirmed), that is a genuine "discovery exhausted" condition --
 *    NOT a normal single-candidate drop. Leaving the side ARMED with zero
 *    candidates would otherwise poll nothing, forever, with no visible
 *    signal. This reuses the same warn effect handleAllCandidatesFailedToOpen
 *    emits (design Section 5's "Discovery exhausted -- all candidates fail
 *    to OPEN -> Yes" row) rather than inventing a second warn reason for
 *    what is, from the user's perspective, the identical failure mode.
 *    Deliberately scoped to "candidateIds became empty", not "any drop
 *    during ARMED/CONFIRMING" -- a drop that still leaves other live
 *    candidates is the NORMAL, silent case design Section 3 describes.
 */
function handleCandidateDropped(state, event, cfg) {
  if (state.phase !== 'ARMED' && state.phase !== 'CONFIRMING') {
    return { state, effects: [] };
  }
  const { deviceId } = event;

  const candidateIds = state.candidateIds.filter((id) => id !== deviceId);
  const perDevice = { ...state.perDevice };
  delete perDevice[deviceId];

  let phase = state.phase;
  let candidate = state.candidate;
  const effects = [];

  if (state.phase === 'CONFIRMING' && state.candidate === deviceId) {
    const remainingConfirmers = Object.entries(perDevice)
      .filter(([, v]) => v.firstConfirmMs !== undefined)
      .map(([id, v]) => ({ id, firstConfirmMs: v.firstConfirmMs }))
      .sort((a, b) => a.firstConfirmMs - b.firstConfirmMs);

    if (remainingConfirmers.length > 0) {
      candidate = remainingConfirmers[0].id;
      effects.push({ type: 'emitState', phase: 'CONFIRMING', candidate });
    } else {
      phase = 'ARMED';
      candidate = undefined;
      effects.push({ type: 'emitState', phase: 'ARMED' });
    }
  }

  if (candidateIds.length === 0) {
    // Discovery exhausted mid-race (see doc comment above) -- warn rather
    // than silently polling nothing forever.
    effects.push({ type: 'warn', reason: 'allCandidatesFailedToOpen' });
  }

  return {
    state: { ...state, phase, candidate, candidateIds, perDevice },
    effects,
  };
}

/**
 * Stale-pinned device on later launch (design Section 5): if a pinned device
 * is missing at meeting start, that side silently reverts to Auto (re-arms
 * discovery) instead of showing a fallback banner. The pill visibly flips
 * back to "Auto".
 *
 * Revert to ARMED, clear the pin, emit openCandidates (re-open candidates)
 * + emitState { phase:'ARMED' }. NO warn effect — reverting to Auto is
 * silent.
 */
function handlePinnedMissing(state, cfg) {
  const candidateIds = capCandidates(state.candidateIds, cfg);
  return {
    state: {
      ...state,
      phase: 'ARMED',
      pinnedId: undefined,
      candidate: undefined,
      winner: undefined,
      perDevice: {},
    },
    effects: [
      { type: 'openCandidates', candidateIds },
      { type: 'emitState', phase: 'ARMED' },
    ],
  };
}

// warning truth table (design Section 5): failure-to-open warns; proven-silence never warns
//
// | Condition                                             | Warns? | Handler                  |
// |-------------------------------------------------------|--------|--------------------------|
// | Discovery exhausted — all candidates fail to OPEN     | Yes    | handleAllCandidatesFailed|
// | Pinned/latched device fails to OPEN                   | Yes    | (failure-to-open)        |
// | Manually-picked device, NEVER produced sound          | Yes    | handleNeverProvenTimeout |
// | Proven device goes silent                             | No     | handleSilence (suppressed)|
// | Side is ARMED (discovery in progress)                 | No     | (no path except fail-open)|

/**
 * Silence event on a LIVE side. Per the truth table, a PROVEN device going
 * silent NEVER warns — people mute themselves and meetings go quiet all the
 * time. The warn effect is explicitly suppressed when s.proven is true.
 *
 * Returns the state unchanged with no effects.
 */
function handleSilence(state, _cfg) {
  if (state.phase !== 'LIVE') {
    return { state, effects: [] };
  }
  // Proven device silence is explicitly suppressed — no warn effect.
  return { state, effects: [] };
}

/**
 * Discovery exhausted: every candidate failed to OPEN (design Section 5).
 * Genuine hardware/permission failure -> warn effect. The side stays ARMED
 * (the host may choose to surface the warning and/or retry).
 */
function handleAllCandidatesFailedToOpen(state, _cfg) {
  return {
    state,
    effects: [{ type: 'warn', reason: 'allCandidatesFailedToOpen' }],
  };
}

/**
 * Never-proven timeout on a manually-picked device (design Section 5): a
 * manually-picked device that has NEVER produced any sound since selection
 * triggers the "never-proven" warning. The existing classifier timings
 * apply only pre-first-sound (until proven).
 *
 * Only warns when proven is false. A proven device going silent is handled
 * by handleSilence (no warn).
 */
function handleNeverProvenTimeout(state, _cfg) {
  if (state.phase !== 'LIVE') {
    return { state, effects: [] };
  }
  if (state.proven) {
    // Already proven — silence is normal, no warn.
    return { state, effects: [] };
  }
  return {
    state,
    effects: [{ type: 'warn', reason: 'neverProven' }],
  };
}

export { DEFAULT_CONFIG, capCandidates };
