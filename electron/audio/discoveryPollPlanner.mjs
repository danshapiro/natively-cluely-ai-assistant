// Pure poll-tick bookkeeping for audio device auto-selection discovery
// (docs/designs/audio-device-auto-selection.md Sections 2/3, "energy-polling
// loop" task).
//
// This module owns the deterministic, dependency-free HALF of the polling
// loop: per-candidate monotonically-incrementing frame counters and the
// scheduling math for the confirmTimeout tie-break window. main.ts owns the
// I/O half: the setInterval/setTimeout timers themselves, calling
// probe.energyRecent(ENERGY_WINDOW_SAMPLES) on each open native probe, and
// dispatching the events this module produces into AudioDiscoveryCoordinator.
// Mirrors the audioDiscoveryCore.mjs precedent (a pure reducer the host wraps
// with real timers/native handles).
//
// Why frame counters are load-bearing: audioDiscoveryCore.mjs's handleEnergy
// only accumulates a sustained-energy streak across CONSECUTIVE frames
// (`frame === lastFrame + 1`). Every poll tick must therefore advance EVERY
// tracked candidate's frame counter -- including silent ones -- so a later
// loud frame correctly resets that candidate's streak via the reducer's own
// consecutive-frame accounting, rather than the counter itself stalling and
// making every subsequent frame look "consecutive" no matter how much real
// time passed in between.

/** Poll cadence for the discovery energy-polling loop (design Section 2/3). */
export const POLL_INTERVAL_MS = 100;

/**
 * Number of most-recent native samples averaged per poll tick via
 * probe.energyRecent(ENERGY_WINDOW_SAMPLES) (native-module/src/microphone.rs
 * / speaker/windows.rs's `energy_recent(frames: usize)` -- an RMS over the
 * probe ring's most recent `frames` samples). Sized for ~100ms of audio at
 * the ~48kHz native rate native-module's own PROBE_RING_BUFFER_SAMPLES sizing
 * assumes (native-module/src/audio_config.rs: "96_000; // ~2.0s @ 48kHz").
 * POC-TUNABLE: real devices can run at other native rates (e.g. Bluetooth
 * HFP mics at 8/16kHz) -- untuned against real hardware yet (design Section 7
 * / Open Questions).
 */
export const ENERGY_WINDOW_SAMPLES = 4800;

/**
 * Small buffer added on top of config.tieBreakMs before scheduling the
 * one-shot confirmTimeout dispatch, so the timer never races a same-
 * millisecond competing confirmation that arrived right at the tie-break
 * boundary (the reducer's own tie-break math in audioDiscoveryCore.mjs's
 * handleConfirmTimeout uses `<=` against firstConfirmMs deltas, so firing the
 * dispatch a few ms late costs nothing but firing it early could exclude a
 * genuine tied confirmer).
 */
export const CONFIRM_TIMEOUT_EPSILON_MS = 20;

/**
 * Fresh, empty planner state for both sides. Shape: { mic: Map<deviceId,
 * frame>, speaker: Map<deviceId, frame> }. The stored number is the LAST
 * frame dispatched for that candidate (0 before any tick has run).
 * @returns {{mic: Map<string, number>, speaker: Map<string, number>}}
 */
export function initPollPlannerState() {
  return { mic: new Map(), speaker: new Map() };
}

/**
 * Re-arm a side's candidate set: replaces its frame-counter map with a FRESH
 * one (every listed candidate starts at frame 0 -- the next tick() produces
 * frame 1). Used both on initial arm (armAudioDiscovery -> discoveryOpenCandidates)
 * and re-arm (winnerFailed / pinnedMissing), matching audioDiscoveryCore.mjs's
 * own "re-arm re-opens a FRESH candidate set" semantics -- stale counters from
 * a prior arm must never leak into a new one.
 * @param {{mic: Map<string, number>, speaker: Map<string, number>}} plannerState
 * @param {'mic'|'speaker'} side
 * @param {string[]} candidateIds
 * @returns {{mic: Map<string, number>, speaker: Map<string, number>}}
 */
export function resetSide(plannerState, side, candidateIds) {
  const map = new Map();
  for (const id of candidateIds) map.set(id, 0);
  return { ...plannerState, [side]: map };
}

/**
 * Drop a single candidate from a side's tracked set (e.g. its native probe
 * threw on energyRecent() -- design Section 3: "a candidate fails -> dropped
 * silently"). Future ticks no longer produce an energy event for it, and its
 * removal does not disturb any other candidate's frame counter.
 * @param {{mic: Map<string, number>, speaker: Map<string, number>}} plannerState
 * @param {'mic'|'speaker'} side
 * @param {string} deviceId
 * @returns {{mic: Map<string, number>, speaker: Map<string, number>}}
 */
export function dropCandidate(plannerState, side, deviceId) {
  const map = new Map(plannerState[side]);
  map.delete(deviceId);
  return { ...plannerState, [side]: map };
}

/**
 * Current candidate device ids tracked for a side (in insertion order).
 * @param {{mic: Map<string, number>, speaker: Map<string, number>}} plannerState
 * @param {'mic'|'speaker'} side
 * @returns {string[]}
 */
export function activeCandidates(plannerState, side) {
  return [...plannerState[side].keys()];
}

/**
 * Advance one poll tick for `side`: every tracked candidate's frame counter
 * increments by 1 (even ones missing from `levels` -- treated as level 0,
 * the same as real silence would read), producing one
 * `{type:'energy', deviceId, level, frame, nowMs}` event per tracked
 * candidate, ready to dispatch into AudioDiscoveryCoordinator.
 * @param {{mic: Map<string, number>, speaker: Map<string, number>}} plannerState
 * @param {'mic'|'speaker'} side
 * @param {Map<string, number>} levels - deviceId -> energyRecent() reading for this tick
 * @param {number} nowMs
 * @returns {{state: {mic: Map<string, number>, speaker: Map<string, number>}, events: object[]}}
 */
export function tick(plannerState, side, levels, nowMs) {
  const prevMap = plannerState[side];
  const nextMap = new Map();
  const events = [];
  for (const [deviceId, prevFrame] of prevMap) {
    const frame = prevFrame + 1;
    nextMap.set(deviceId, frame);
    const level = levels.has(deviceId) ? levels.get(deviceId) : 0;
    events.push({ type: 'energy', deviceId, level, frame, nowMs });
  }
  return { state: { ...plannerState, [side]: nextMap }, events };
}

/**
 * Delay (ms) after which to schedule the one-shot confirmTimeout dispatch
 * once a side enters CONFIRMING, per design Section 2's ~250ms tie-break
 * window plus CONFIRM_TIMEOUT_EPSILON_MS.
 * @param {{tieBreakMs: number}} cfg
 * @returns {number}
 */
export function confirmTimeoutDelayMs(cfg) {
  return cfg.tieBreakMs + CONFIRM_TIMEOUT_EPSILON_MS;
}
