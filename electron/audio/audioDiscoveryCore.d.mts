// Type declarations for audioDiscoveryCore.mjs (pure decision core for
// per-side audio device discovery). Hand-written to give tsc real
// structural verification across the .mjs/.ts boundary: the .mjs's JSDoc
// return types are bare `object`, so without this file AudioDiscoveryCoordinator.ts
// would need unverified `as` casts on every reduceSide/initSide call site.
//
// This is the ONE source of truth for these shapes — AudioDiscoveryCoordinator.ts
// imports them from here rather than redeclaring its own copies, so a field
// renamed/dropped in the reducer (mjs) that no longer matches these
// declarations is still just this file to update, and any coordinator code
// built on the old shape fails to compile.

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

/**
 * Events accepted by reduceSide. nowMs is REQUIRED on 'energy' events: it
 * feeds firstConfirmMs, which handleConfirmTimeout uses for the
 * earliest-confirmer tie-break. A missing nowMs would silently corrupt
 * winner selection, so the reducer throws rather than defaulting it.
 */
export type DiscoveryEvent =
  | { type: 'start' }
  | { type: 'energy'; deviceId: string; level: number; frame: number; nowMs: number }
  | { type: 'confirmTimeout'; nowMs?: number }
  | { type: 'resolved'; resolvedId: string }
  | { type: 'winnerFailed' }
  | { type: 'pinnedMissing'; pinnedId?: string }
  | { type: 'candidateDropped'; deviceId: string }
  | { type: 'silence' }
  | { type: 'allCandidatesFailedToOpen' }
  | { type: 'neverProvenTimeout' };

/** Effect intents emitted by reduceSide. */
export type DiscoveryEffect =
  | { type: 'openCandidates'; candidateIds: string[] }
  | { type: 'teardownLosers'; keep: string | undefined }
  | { type: 'openStt'; deviceId?: string }
  | { type: 'persist'; value: string; follow: boolean }
  | { type: 'emitState'; phase: string; [key: string]: unknown }
  | { type: 'warn'; reason?: string };

export const DEFAULT_CONFIG: DiscoveryConfig;

export function initSide(opts?: { candidateIds?: string[]; pinnedId?: string }): SideState;

export function reduceSide(
  state: SideState,
  event: DiscoveryEvent,
  cfg?: DiscoveryConfig,
): { state: SideState; effects: DiscoveryEffect[] };

export function capCandidates(candidateIds: string[], cfg: DiscoveryConfig): string[];
