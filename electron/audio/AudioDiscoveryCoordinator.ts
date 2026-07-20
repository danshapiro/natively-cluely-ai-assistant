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

/** A discovery side: mic and speaker are independent state machines. */
export type Side = 'mic' | 'speaker';

/**
 * Per-device sustained-energy tracking, as produced by the pure core's
 * reducer (audioDiscoveryCore.mjs perDevice entries).
 */
export interface PerDeviceState {
  streak: number;
  lastFrame: number | undefined;
  firstConfirmMs: number | undefined;
}

/** Per-side state, as produced/consumed by initSide/reduceSide. */
export interface SideState {
  phase: 'ARMED' | 'CONFIRMING' | 'HANDOFF' | 'LIVE';
  candidateIds: string[];
  pinnedId: string | undefined;
  candidate: string | undefined;
  winner: string | undefined;
  perDevice: Record<string, PerDeviceState>;
  proven: boolean;
  persistedValue: string | undefined;
}

/** Decision-core thresholds. The coordinator holds none of these as literals. */
export interface DiscoveryConfig {
  energyFloor: number;
  sustainFrames: number;
  tieBreakMs: number;
  maxCandidates: number;
  osDefaultId: string | undefined;
}

/** Events accepted by reduceSide (audioDiscoveryCore.mjs). */
export type DiscoveryEvent =
  | { type: 'start' }
  | { type: 'energy'; deviceId: string; level: number; frame: number; nowMs?: number }
  | { type: 'confirmTimeout'; nowMs?: number }
  | { type: 'resolved'; resolvedId: string }
  | { type: 'winnerFailed' }
  | { type: 'pinnedMissing'; pinnedId?: string }
  | { type: 'silence' }
  | { type: 'allCandidatesFailedToOpen' }
  | { type: 'neverProvenTimeout' };

/** Effect intents emitted by reduceSide (audioDiscoveryCore.mjs). */
export type DiscoveryEffect =
  | { type: 'openCandidates'; candidateIds: string[] }
  | { type: 'teardownLosers'; keep: string | undefined }
  | { type: 'openStt'; deviceId?: string }
  | { type: 'persist'; value: string; follow: boolean }
  | { type: 'emitState'; phase: string; [key: string]: unknown }
  | { type: 'warn'; reason?: string };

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
  private readonly config: DiscoveryConfig;
  private sides: Record<Side, SideState>;

  constructor(deps: DiscoveryDeps, config: DiscoveryConfig = DEFAULT_CONFIG as DiscoveryConfig) {
    this.deps = deps;
    this.config = config;
    this.sides = {
      mic: initSide({ candidateIds: [] }) as SideState,
      speaker: initSide({ candidateIds: [] }) as SideState,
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

    const { state, effects } = reduceSide(this.sides[side], event, this.config) as {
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
   */
  resetSide(side: Side, candidateIds: string[], pinnedId?: string): void {
    this.sides[side] = initSide({ candidateIds, pinnedId }) as SideState;
  }
}
