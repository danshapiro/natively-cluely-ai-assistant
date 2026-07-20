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
  // Events deferred by dispatch() while a mutex was held, queued per side so
  // they are never silently dropped (fix iteration 1, Issue 1): a
  // winnerFailed/confirmTimeout that arrives while _systemAudioRecoveryInProgress
  // / _defaultOutputSwitchInProgress / _defaultInputSwitchInProgress happens
  // to be true would otherwise leave that side stuck (e.g. HANDOFF with a
  // dead winner, never re-arming) until some UNRELATED future dispatch()
  // call happened to arrive for the same side. Hosts that own those mutex
  // flags call retryDeferred(side) from the SAME `finally` block that clears
  // their flag, so the deferred event resumes as soon as the mutex-holder is
  // done; dispatch() also opportunistically flushes a pending event ahead of
  // whatever it's currently processing, as a second safety net.
  //
  // FIFO ARRAY, not a single slot (fix: energy-polling-loop task, review
  // advisory made load-bearing): a single-slot store meant a SECOND
  // mutex-deferred event arriving for the same side before the first had
  // flushed silently OVERWROTE it -- e.g. a queued confirmTimeout clobbered
  // by a subsequently-queued winnerFailed, or vice versa. Now that the
  // energy-polling loop actually dispatches confirmTimeout (previously
  // nothing did, so CONFIRMING hung forever), this collision is reachable in
  // practice. Every side always has an array (possibly empty) so callers
  // never need an existence check.
  private pendingDeferred: Record<Side, DiscoveryEvent[]> = { mic: [], speaker: [] };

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
   * -- QUEUED, not dropped (see `pendingDeferred`) -- while the recovery or
   * default-switch mutex is held. Every dispatch() call first opportunistically
   * flushes any already-pending deferred event for `side` once the mutex has
   * cleared, ahead of processing `event` itself, as a safety net alongside
   * the explicit retryDeferred() call hosts make from their mutex-clearing
   * `finally` blocks.
   */
  dispatch(side: Side, event: DiscoveryEvent): void {
    this.flushPendingDeferred(side);
    this.dispatchOne(side, event);
  }

  /**
   * Apply a single event to `side`'s state machine -- or queue it (FIFO,
   * appended to the back) if it is mutex-deferred and the mutex is held.
   * Split out from dispatch() so flushPendingDeferred() can apply each
   * queued event in turn WITHOUT re-triggering dispatch()'s own
   * flushPendingDeferred() call at the top (which would recurse into the
   * rest of the queue depth-first and apply events out of order -- the
   * queue must drain strictly FIFO, oldest first, each one fully applied
   * before the next is even looked at).
   */
  private dispatchOne(side: Side, event: DiscoveryEvent): void {
    if (
      MUTEX_DEFERRED_EVENTS.has(event.type) &&
      (this.deps.isRecoveryInProgress() || this.deps.isDefaultSwitchInProgress())
    ) {
      // Defer: appended to the back of pendingDeferred[side] (FIFO), replayed
      // via retryDeferred() (called by the host from the same finally block
      // that clears its mutex flag) or the next dispatch() for this side once
      // _systemAudioRecoveryInProgress / _defaultOutputSwitchInProgress /
      // _defaultInputSwitchInProgress clear. A depth-1 slot here would let a
      // second deferred event silently overwrite an earlier one still
      // waiting to be replayed -- see the FIFO-array doc comment on the
      // `pendingDeferred` field.
      this.pendingDeferred[side].push(event);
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
   * Replay a previously mutex-deferred event for `side`, if the mutex has
   * since cleared. Hosts that own the flags backing isRecoveryInProgress() /
   * isDefaultSwitchInProgress() (rebindSystemAudioCapture, rebindMicrophoneCapture,
   * the system-audio recovery handler) call this from the SAME `finally` block
   * that clears their flag, so a deferred winnerFailed/confirmTimeout is not
   * stranded waiting for some unrelated future dispatch() to happen to arrive
   * for this side. No-op if nothing is pending or the mutex is still held.
   */
  retryDeferred(side: Side): void {
    this.flushPendingDeferred(side);
  }

  /**
   * Convenience for hosts: isRecoveryInProgress()/isDefaultSwitchInProgress()
   * are GLOBAL getters (backed by _systemAudioRecoveryInProgress /
   * _defaultOutputSwitchInProgress / _defaultInputSwitchInProgress), not
   * per-side -- clearing any one of them can unblock a deferred event on
   * EITHER side, not just the side the clearing flow happened to be
   * operating on. Hosts call this instead of retryDeferred('mic') +
   * retryDeferred('speaker') by hand from every mutex-clearing finally block.
   */
  retryAllDeferred(): void {
    this.retryDeferred('mic');
    this.retryDeferred('speaker');
  }

  /**
   * Drain `side`'s pendingDeferred queue in strict FIFO order: shift the
   * oldest queued event off the front and fully apply it (dispatchOne, which
   * runs the pure reducer + effects) BEFORE looking at the next one. Stops
   * as soon as the mutex is (re-)held or the queue empties.
   *
   * Deliberately does NOT call dispatch()/dispatchOne() recursively into
   * "process the rest of the queue" -- an earlier version called
   * `this.dispatch(side, pending)` for the single deferred item, and
   * dispatch() itself calls flushPendingDeferred() at its own top. With a
   * multi-item queue that recursion pattern processes the REST of the queue
   * depth-first before the outer call's own item is applied -- i.e. LIFO,
   * not FIFO. The while-loop here shifts and applies one item at a time,
   * oldest first, which is the only order that composes correctly with the
   * reducer (e.g. a queued confirmTimeout must be applied before a
   * later-queued winnerFailed that only makes sense once the side has
   * reached HANDOFF).
   */
  private flushPendingDeferred(side: Side): void {
    // INVARIANT (energy-polling-loop fix iteration 1 review note): `queue`
    // caches the array reference at loop start. dispatchOne() below can run
    // arbitrary effect handlers (deps.emitState -> host code), and if any of
    // those ever re-entrantly call resetSide() for THIS side, resetSide
    // replaces this.pendingDeferred[side] with a brand-new empty array --
    // but this loop would keep draining the STALE `queue` object instead of
    // observing the fresh (empty) one, silently bypassing resetSide's intent
    // to discard stale deferred events. Not currently reachable (no known
    // effect handler calls resetSide synchronously), but re-read
    // `this.pendingDeferred[side]` fresh per iteration instead of caching it
    // in a local if that ever changes.
    const queue = this.pendingDeferred[side];
    while (queue.length > 0) {
      if (this.deps.isRecoveryInProgress() || this.deps.isDefaultSwitchInProgress()) return;
      const next = queue.shift() as DiscoveryEvent;
      this.dispatchOne(side, next);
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
    // Fix iteration 2: discard any stale mutex-deferred event queued for this
    // side BEFORE resetting. dispatch() opportunistically flushes
    // pendingDeferred[side] against whatever the CURRENT state happens to be
    // once the mutex clears -- a confirmTimeout/winnerFailed deferred during
    // a PRIOR arm (or left over from teardown) must not be replayed against
    // a LATER, unrelated arm's state (it could resolve a fresh CONFIRMING
    // phase prematurely, skipping the real tie-break window entirely).
    // resetSide is the only re-arm/teardown entry point, so it is the
    // correct place to drop it. Replace with a fresh empty array rather than
    // deleting the key -- pendingDeferred always holds an array per side
    // (see the field's FIFO-array doc comment), never absent/undefined.
    this.pendingDeferred[side] = [];
    this.configs[side] = { ...this.baseConfig, osDefaultId };
    this.sides[side] = initSide({ candidateIds, pinnedId }) as SideState;
  }
}
