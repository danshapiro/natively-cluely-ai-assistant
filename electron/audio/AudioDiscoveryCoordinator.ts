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
import type {
  PerDeviceState,
  SideState,
  DiscoveryConfig,
  DiscoveryEvent,
  DiscoveryEffect,
} from './audioDiscoveryCore.mjs';

/** A discovery side: mic and speaker are independent state machines. */
export type Side = 'mic' | 'speaker';

// PerDeviceState, SideState, DiscoveryConfig, DiscoveryEvent, and
// DiscoveryEffect are defined in audioDiscoveryCore.d.mts (the ONE source of
// truth for the .mjs reducer's shapes) and re-exported here so existing
// importers of this module are unaffected.
export type { PerDeviceState, SideState, DiscoveryConfig, DiscoveryEvent, DiscoveryEffect };

/**
 * Injected side-effect surface. The host (main.ts / AppState capture plumbing)
 * implements these; the coordinator never touches Electron or native modules
 * directly.
 */
export interface DiscoveryDeps {
  openCandidates(side: Side, deviceIds: string[]): void;
  teardownLosers(side: Side, keep: string | undefined): void;
  openStt(side: Side, winner: string | undefined): void;
  persist(side: Side, value: string, follow: boolean): void;
  emitState(side: Side, payload: DiscoveryEffect): void;
  warn(side: Side): void;
  /** backed by _systemAudioRecoveryInProgress */
  isRecoveryInProgress(): boolean;
  /** backed by _defaultOutputSwitchInProgress */
  isDefaultSwitchInProgress(): boolean;
}

/** Events that tear down / re-arm a side and so must defer to the mutex flags. */
const MUTEX_DEFERRED_EVENTS = new Set<DiscoveryEvent['type']>(['confirmTimeout', 'winnerFailed']);

export class AudioDiscoveryCoordinator {
  private readonly deps: DiscoveryDeps;
  // Shared threshold template (energyFloor / sustainFrames / tieBreakMs /
  // maxCandidates never vary per side). osDefaultId DOES vary per side (mic
  // default != speaker default) and is resolved fresh on every resetSide
  // call, so each side gets its own DiscoveryConfig derived from this base
  // rather than one object aliased across both sides.
  private readonly baseConfig: DiscoveryConfig;
  private configs: Record<Side, DiscoveryConfig>;
  private sides: Record<Side, SideState>;

  constructor(deps: DiscoveryDeps, config: DiscoveryConfig = DEFAULT_CONFIG) {
    this.deps = deps;
    this.baseConfig = config;
    this.configs = {
      mic: { ...config },
      speaker: { ...config },
    };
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
   */
  dispatch(side: Side, event: DiscoveryEvent): void {
    if (
      MUTEX_DEFERRED_EVENTS.has(event.type) &&
      (this.deps.isRecoveryInProgress() || this.deps.isDefaultSwitchInProgress())
    ) {
      // Defer: caller re-dispatches after _systemAudioRecoveryInProgress /
      // _defaultOutputSwitchInProgress clear.
      return;
    }

    const { state, effects } = reduceSide(this.sides[side], event, this.configs[side]) as {
      state: SideState;
      effects: DiscoveryEffect[];
    };
    this.sides[side] = state;
    for (const effect of effects) {
      this.runEffect(side, effect);
    }
  }

  /**
   * Execute a single effect intent via the injected deps. The pure core emits
   * intents; this is the only place they touch the real world.
   */
  runEffect(side: Side, effect: DiscoveryEffect): void {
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
   * osDefaultId is the CURRENT OS-default device id for this side, resolved
   * by the caller at arm time (mic and speaker have independent OS defaults,
   * so this cannot be a single shared constructor-time value -- see the
   * `configs` field doc). It is re-derived from `baseConfig` on every call
   * rather than merged into the side's existing config, so a re-arm always
   * reflects the FRESH default rather than leaking a stale value from a
   * previous arm (device defaults can change between meetings).
   */
  resetSide(side: Side, candidateIds: string[], pinnedId?: string, osDefaultId?: string): void {
    this.configs[side] = { ...this.baseConfig, osDefaultId };
    this.sides[side] = initSide({ candidateIds, pinnedId }) as SideState;
  }
}
