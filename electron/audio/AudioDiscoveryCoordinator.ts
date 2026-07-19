// AudioDiscoveryCoordinator — host-side wrapper over the pure decision core.
//
// Design Section 6: the coordinator owns the per-side state machines
// (ARMED -> CONFIRMING -> HANDOFF -> LIVE) and executes the effects the pure
// reducer returns. It contains NO decision logic: every threshold
// (energyFloor, sustainFrames, tieBreakMs, ...) lives exclusively in
// audioDiscoveryCore.mjs's DEFAULT_CONFIG. Side effects (open/close/persist)
// are injected via DiscoveryDeps so the decision path has no direct
// Electron/native imports.
//
// Teardown mutex composition (design Section 6): loser teardown and winner
// latch must not race the existing recovery / default-switch flows. The host
// surfaces those mutex flags via isRecoveryInProgress() /
// isDefaultSwitchInProgress() (backed by _systemAudioRecoveryInProgress /
// _defaultOutputSwitchInProgress in main.ts). Events that would tear down or
// re-arm a side (confirmTimeout / winnerFailed) are deferred while either mutex
// is held; the caller re-dispatches after the mutex clears.

import { initSide, reduceSide, DEFAULT_CONFIG } from './audioDiscoveryCore.mjs';

/**
 * Injected side-effect surface. The host (main.ts / AppState capture plumbing)
 * implements these; the coordinator never touches Electron or native modules
 * directly.
 *
 * @typedef {Object} DiscoveryDeps
 * @property {(side: 'mic'|'speaker', deviceIds: string[]) => void} openCandidates
 * @property {(side: 'mic'|'speaker', keep: string|undefined) => void} teardownLosers
 * @property {(side: 'mic'|'speaker', winner: string|undefined) => void} openStt
 * @property {(side: 'mic'|'speaker', value: string, follow: boolean) => void} persist
 * @property {(side: 'mic'|'speaker', payload: object) => void} emitState
 * @property {(side: 'mic'|'speaker') => void} warn
 * @property {() => boolean} isRecoveryInProgress  // backed by _systemAudioRecoveryInProgress
 * @property {() => boolean} isDefaultSwitchInProgress // backed by _defaultOutputSwitchInProgress
 */

/** Events that tear down / re-arm a side and so must defer to the mutex flags. */
const MUTEX_DEFERRED_EVENTS = new Set(['confirmTimeout', 'winnerFailed']);

export class AudioDiscoveryCoordinator {
  /**
   * @param {DiscoveryDeps} deps
   * @param {object} [config]
   */
  constructor(deps, config = DEFAULT_CONFIG) {
    this.deps = deps;
    this.config = config;
    /** @type {Record<'mic'|'speaker', ReturnType<typeof initSide>>} */
    this.sides = {
      mic: initSide({ candidateIds: [] }),
      speaker: initSide({ candidateIds: [] }),
    };
  }

  /**
   * Advance one side's state machine. Effects returned by the pure reducer are
   * executed via the injected deps. confirmTimeout / winnerFailed are deferred
   * (returned without advancing) while the recovery or default-switch mutex is
   * held; the caller re-dispatches once the mutex clears.
   *
   * @param {'mic'|'speaker'} side
   * @param {{type: string}} event
   * @returns {void}
   */
  dispatch(side, event) {
    if (
      MUTEX_DEFERRED_EVENTS.has(event.type) &&
      (this.deps.isRecoveryInProgress() || this.deps.isDefaultSwitchInProgress())
    ) {
      // Defer: caller re-dispatches after _systemAudioRecoveryInProgress /
      // _defaultOutputSwitchInProgress clear.
      return;
    }

    const { state, effects } = reduceSide(this.sides[side], event, this.config);
    this.sides[side] = state;
    for (const effect of effects) {
      this.runEffect(side, effect);
    }
  }

  /**
   * Execute a single effect intent via the injected deps. The pure core emits
   * intents; this is the only place they touch the real world.
   *
   * @param {'mic'|'speaker'} side
   * @param {object} effect
   * @returns {void}
   */
  runEffect(side, effect) {
    switch (effect.type) {
      case 'openCandidates':
        this.deps.openCandidates(side, effect.candidateIds);
        break;
      case 'teardownLosers':
        this.deps.teardownLosers(side, effect.keep);
        break;
      case 'openStt':
        // The reducer's resolved/winner id lives on the side state; fall back
        // to it when the effect does not carry an explicit deviceId.
        this.deps.openStt(side, effect.deviceId ?? this.sides[side].winner);
        break;
      case 'persist':
        this.deps.persist(side, effect.value, effect.follow);
        break;
      case 'emitState':
        this.deps.emitState(side, effect);
        break;
      case 'warn':
        this.deps.warn(side);
        break;
      default:
        // Unknown intents are intentionally ignored: the coordinator makes no
        // decisions, so an unrecognised effect is a no-op rather than a guess.
        break;
    }
  }

  /**
   * Re-initialize a side (e.g. on meeting start or after a hard reset).
   *
   * @param {'mic'|'speaker'} side
   * @param {string[]} candidateIds
   * @param {string|undefined} [pinnedId]
   * @returns {void}
   */
  resetSide(side, candidateIds, pinnedId) {
    this.sides[side] = initSide({ candidateIds, pinnedId });
  }
}
