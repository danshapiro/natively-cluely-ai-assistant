// Type declarations for discoveryPollPlanner.mjs (pure poll-tick bookkeeping
// for the audio-device-auto-selection energy-polling loop). Hand-written for
// the same reason audioDiscoveryCore.d.mts exists: the .mjs's JSDoc return
// types are bare `object`, so without this file main.ts would need
// unverified `as` casts on every tick/resetSide/dropCandidate call site.

/** Per-side frame-counter map: deviceId -> last frame number dispatched. */
export type PollPlannerState = {
  mic: Map<string, number>;
  speaker: Map<string, number>;
};

/** One energy event ready to dispatch into AudioDiscoveryCoordinator. */
export interface PollEnergyEvent {
  type: 'energy';
  deviceId: string;
  level: number;
  frame: number;
  nowMs: number;
}

export const POLL_INTERVAL_MS: number;
export const ENERGY_WINDOW_SAMPLES: number;
export const CONFIRM_TIMEOUT_EPSILON_MS: number;

export function initPollPlannerState(): PollPlannerState;

export function resetSide(
  plannerState: PollPlannerState,
  side: 'mic' | 'speaker',
  candidateIds: string[],
): PollPlannerState;

export function dropCandidate(
  plannerState: PollPlannerState,
  side: 'mic' | 'speaker',
  deviceId: string,
): PollPlannerState;

export function activeCandidates(plannerState: PollPlannerState, side: 'mic' | 'speaker'): string[];

export function tick(
  plannerState: PollPlannerState,
  side: 'mic' | 'speaker',
  levels: Map<string, number>,
  nowMs: number,
): { state: PollPlannerState; events: PollEnergyEvent[] };

export function confirmTimeoutDelayMs(cfg: { tieBreakMs: number }): number;
