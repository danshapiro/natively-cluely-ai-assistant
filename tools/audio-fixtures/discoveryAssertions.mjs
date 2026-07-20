/**
 * Pure verification logic for a discovery-fixture smoke run (Task 4.7,
 * design doc Section 8's "fixture-smoke discovery scenario"). No I/O, no
 * process.exit -- verify-discovery-run.mjs is the thin CLI wrapper that
 * reads the JSONL and reports this function's result. Mirrors
 * verify-run.mjs's own "collect -> assert -> report" shape.
 *
 * Checks (design doc's three discovery-scenario assertions):
 *   (a) the correct candidate device id latched for each expected side
 *       (discovery_latched events -- electron/main.ts's persistDiscoveryLatch)
 *   (b) each expected channel's transcript contains its known opening
 *       phrase (pre-roll prepend proof -- see discoveryFixtureProbes.ts's
 *       HANDOFF-continuation doc comment for why this is a REAL test, not
 *       vacuously true)
 *   (c) no capture_issue_warning fired while a side was ARMED (design
 *       Section 1: "No intrusive popups while armed")
 *
 * @param {Array<Record<string, any>>} events - parsed JSONL events, in file order
 * @param {{
 *   expectedLatches?: Record<string, string>,          // side -> expected device id, e.g. { mic: '...', speaker: '...' }
 *   expectedOpeningPhrases?: Record<string, string>,    // transcript speaker label -> expected substring, e.g. { user: 'you see', interviewer: 'finally' }
 * }} [options]
 * @returns {{ failures: string[], warnings: string[], summary: Record<string, any> }}
 */
export function verifyDiscoveryRun(events, options = {}) {
  const expectedLatches = options.expectedLatches ?? {};
  const expectedOpeningPhrases = options.expectedOpeningPhrases ?? {};

  const failures = [];
  const warnings = [];

  // ── (a) correct latch per side ──────────────────────────────────────────
  const latches = {};
  for (const e of events) {
    if (e.type === 'discovery_latched') latches[e.side] = e.value;
  }
  for (const [side, expectedId] of Object.entries(expectedLatches)) {
    const actual = latches[side];
    if (actual === undefined) {
      failures.push(`no discovery_latched event for side "${side}" (expected latch to "${expectedId}")`);
    } else if (actual !== expectedId) {
      failures.push(`side "${side}" latched to "${actual}", expected "${expectedId}"`);
    }
  }

  // ── (b) opening phrase present per channel (case-insensitive substring) ─
  const openingPhraseFound = {};
  for (const [channel, phrase] of Object.entries(expectedOpeningPhrases)) {
    const needle = phrase.toLowerCase();
    const found = events.some(
      (e) => e.type === 'transcript' && e.speaker === channel && typeof e.text === 'string' && e.text.toLowerCase().includes(needle),
    );
    openingPhraseFound[channel] = found;
    if (!found) {
      failures.push(`channel "${channel}": opening phrase "${phrase}" not found in any transcript segment`);
    }
  }

  // ── (c) no capture_issue_warning during a side's ARMED window ───────────
  // Bounded by event ORDER (not wall-clock), per side: from the side's FIRST
  // 'ARMED' discovery_state line through its FIRST 'LIVE' line (exclusive of
  // LIVE -- a warning firing in the same tick LIVE is reported is not "during
  // ARMED"). A side that never reaches LIVE is bounded by the end of the log.
  const sidesSeen = new Set(
    events.filter((e) => e.type === 'discovery_state').map((e) => e.side),
  );
  for (const side of sidesSeen) {
    const armedIdx = events.findIndex((e) => e.type === 'discovery_state' && e.side === side && e.phase === 'ARMED');
    if (armedIdx === -1) continue; // side never armed -- nothing to bound
    let liveIdx = events.findIndex(
      (e, i) => i > armedIdx && e.type === 'discovery_state' && e.side === side && e.phase === 'LIVE',
    );
    if (liveIdx === -1) liveIdx = events.length;
    for (let i = armedIdx; i < liveIdx; i++) {
      const e = events[i];
      if (e.type === 'capture_issue_warning' && (e.channel === side || e.channel === (side === 'mic' ? 'mic' : 'system'))) {
        failures.push(`capture_issue_warning fired for "${side}" while ARMED (before latch/LIVE): ${e.message ?? '(no message)'}`);
      }
    }
  }

  return {
    failures,
    warnings,
    summary: { latches, openingPhraseFound },
  };
}
