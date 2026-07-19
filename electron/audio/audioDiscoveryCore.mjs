// Pure decision core for per-side audio device discovery.
//
// This module is a dependency-free reducer (mirrors the precedent of
// systemAudioHealthClassifier.mjs): no Electron/native handles. Side effects
// are returned as an array of intents for the host to execute.
//
// State machine (per side — mic and speaker are independent):
//   ARMED      -> candidates open, rolling buffers, listening for sustained energy
//   CONFIRMING -> a candidate passed the sustained-energy gate; awaiting latch
//   HANDOFF    -> winner latched; STT stream opening with pre-roll
//   LIVE       -> normal streaming; discovery machinery torn down
//
// This file implements the ARMED -> CONFIRMING transition only (Task 2.6).

const DEFAULT_CONFIG = Object.freeze({
  energyFloor: 100,
  sustainFrames: 3,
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
 *   (future: openStt, teardownLosers, persist)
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
    case 'resolved':
      return handleResolved(state, event, cfg);
    case 'winnerFailed':
      return handleWinnerFailed(state, cfg);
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

function handleEnergy(state, event, cfg) {
  if (state.phase !== 'ARMED') {
    return { state, effects: [] };
  }
  const { deviceId, level, frame } = event;
  const floor = cfg.energyFloor ?? DEFAULT_CONFIG.energyFloor;
  const sustainFrames = cfg.sustainFrames ?? DEFAULT_CONFIG.sustainFrames;

  const prev = state.perDevice[deviceId] || { streak: 0, lastFrame: undefined };

  let streak;
  if (level >= floor && prev.lastFrame != null && frame === prev.lastFrame + 1) {
    streak = prev.streak + 1;
  } else if (level >= floor) {
    streak = 1;
  } else {
    streak = 0;
  }

  const perDevice = {
    ...state.perDevice,
    [deviceId]: { streak, lastFrame: frame },
  };

  if (streak >= sustainFrames) {
    return {
      state: { ...state, phase: 'CONFIRMING', candidate: deviceId, perDevice },
      effects: [{ type: 'emitState', phase: 'CONFIRMING', candidate: deviceId }],
    };
  }

  return {
    state: { ...state, phase: 'ARMED', perDevice },
    effects: [],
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

export { DEFAULT_CONFIG, capCandidates };
