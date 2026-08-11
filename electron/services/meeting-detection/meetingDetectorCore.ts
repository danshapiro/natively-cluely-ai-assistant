// Pure meeting-detection state machine (docs/designs/meeting-detection-ui.md §2/§5/§7,
// docs/research/meeting-detection.md §9 Phase 1).
//
// PURITY CONTRACT (docs/designs/audio-device-auto-selection.md §6 testing philosophy,
// electron/audio/audioDiscoveryCore.mjs precedent):
// - No I/O, no Electron, no Date.now(): every event carries nowMs; a missing nowMs THROWS.
// - Timers are effect intents: the reducer emits arm-timer/cancel-timer actions and receives
//   timer-fired events. The host (MeetingDetector.ts) owns real setTimeout handles.
// - reduceDetector never mutates its input state; it returns a new state + ordered actions.
//
// Suppression priority (§2f): active recording > ignore list > cooldown > mode (off/ask/auto).
// Cooldowns attach ONLY to user-independent expiry ('expired' via 30 s timeout), 'declined',
// and 'cancel-auto'. Retraction, replace-expiry, sleep-cancel, and manual-CTA races are not
// dismissals and start no cooldown (plan decision #6).
//
// OPTIMISTIC START (A10, validator V6 — deterministic race): emitting 'start-recording' marks
// the own session UNCONFIRMED. The host's AppState.startMeeting can await a previous
// teardown's drain for up to ~30 s before isMeetingActive flips true (main.ts:5810-5817), or
// throw before the flag flips (mic-permission-denied, main.ts:5835-5848). Therefore:
// - recording-changed{active:true} CONFIRMS the session;
// - a 'start-failed' event rolls the optimistic session back to idle (ledger outcome
//   'start-failed', NO cooldown — a start failure is not a user dismissal);
// - while unconfirmed, recording-changed{active:false} is IGNORED — it must never be read as
//   an external stop (realistic trigger: auto-end → same-app re-acquire → auto-start while
//   the previous teardown drains).

import type {
    DetectionOutcome, MeetingAppCategory, MeetingDetectionResolvedSettings,
    MeetingDetectionSnapshot, MeetingPromptPayload, PromptAction,
} from './types';

export type DetectorConfig = MeetingDetectionResolvedSettings & {
    /** Host poll cadence (ms), injected by MeetingDetector — feeds the scan-freshness gate
     * on mic-released grace finalization (review round 3, P1). Optional so pure tests can
     * omit it; the fallback matches the host's POLL_INTERVAL_MS. */
    pollIntervalMs?: number;
};

export interface Candidate {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    /** LastUsedTimeStart (epoch ms) of the mic entry behind this candidate — feeds the
     * start-credit dwell. Optional: absent means no credit (full dwell). */
    lastStartMs?: number;
}

export type TimerId = 'dwell' | 'prompt-timeout' | 'countdown-tick' | 'grace-tick';

// Start-credit dwell trust bound: for a TRANSITION-OBSERVED acquisition the leaf just went
// not-in-use → in-use between polls, so nowMs - lastStartMs should be ≈ camsvc write
// latency + one poll interval (a few seconds). An elapsed hold beyond this bound on a
// "fresh" transition means the Start timestamp is not what it claims (stale duplicate
// path, clock weirdness) — fall back to the full dwell rather than credit it.
export const MAX_DWELL_CREDIT_ELAPSED_MS = 60_000;

// Scan health for a poll event (compliance fix R7): 'ok' (default) = trustworthy results
// (possibly empty); 'failed' = the reg scan errored, results are UNUSABLE; 'denied' = the
// Windows mic privacy toggle denies usage recording — detection is blind. failed/denied
// polls must never be read as "every app released the mic".
export type ScanHealth = 'ok' | 'failed' | 'denied';

export type DetectorEvent =
    | { type: 'poll'; nowMs: number; candidates: Candidate[]; coldStart?: boolean; scanHealth?: ScanHealth }
    | { type: 'timer-fired'; nowMs: number; timerId: TimerId }
    | { type: 'user-response'; nowMs: number; action: PromptAction; detectionId?: string; appId?: string }
    | { type: 'recording-changed'; nowMs: number; active: boolean }
    // startMeeting rejected in the host (e.g. code 'mic-permission-denied') — rolls the
    // optimistic own session back (see OPTIMISTIC START above).
    | { type: 'start-failed'; nowMs: number; reason?: string }
    | { type: 'config-changed'; nowMs: number; config: DetectorConfig }
    // Seam (plan decision + spec): 15-min silence timeout is OMITTED from Phase 1 — the audio
    // pipeline will emit this event in a later phase. Fully handled + tested here.
    | { type: 'silence-timeout'; nowMs: number }
    | { type: 'system-suspend'; nowMs: number }
    | { type: 'system-resume'; nowMs: number };

export type DetectorAction =
    | { type: 'arm-timer'; id: TimerId; delayMs: number }
    | { type: 'cancel-timer'; id: TimerId }
    | { type: 'show-prompt'; payload: MeetingPromptPayload }
    | { type: 'close-prompt'; detectionId: string }
    | { type: 'countdown-tick'; detectionId: string; secondsLeft: number }
    | { type: 'start-recording'; detectionId: string; appId: string; appName: string }
    | { type: 'record-outcome'; at: number; appId: string; appName: string; outcome: DetectionOutcome }
    | { type: 'ignore-app'; appId: string }
    | { type: 'end-recording'; detectionId: string; reason: 'grace-timeout' | 'end-now' | 'sleep' | 'silence' }
    | { type: 'grace-started'; detectionId: string; appName: string; secondsLeft: number; kind: 'mic-released' | 'silence' }
    | { type: 'grace-tick'; detectionId: string; secondsLeft: number }
    | { type: 'grace-cancelled'; detectionId: string; silent: boolean }
    | { type: 'show-toast'; toast: 'T8' | 'T9'; appName: string; durationMs?: number }
    // R7: detection health flipped — the host surfaces it (tray "unavailable" line, settings
    // hint) and emits 'scan-failed'/'scan-recovered'.
    | { type: 'detection-health-changed'; health: 'ok' | 'cannot-detect'; reason?: 'scan-failed' | 'consent-denied' };

interface HoldingApp {
    appName: string;
    category: MeetingAppCategory;
    firstSeenMs: number;
    coldStart: boolean;
}

// Consecutive failed scans before detection health flips to cannot-detect (R7). One or two
// failures are transient (subprocess hiccup); a sustained run means the mechanism is broken
// (camsvc stopped, reg.exe unavailable — addenda 3.1e failure-mode catalog).
export const SCAN_FAILURE_THRESHOLD = 3;

// Scan-freshness gate (review round 3, P1): mic-released grace finalization requires a
// healthy poll within this many poll intervals. Belt-and-braces against any timeout/grace
// numerology — no matter how long a scan wedges (latch held, no poll of ANY health reaching
// the core), grace-timeout can never end a recording on stale information.
export const POLL_STALENESS_FACTOR = 3;
// Fallback when the host omits pollIntervalMs (pure tests); matches MeetingDetector's
// POLL_INTERVAL_MS.
const FALLBACK_POLL_INTERVAL_MS = 1500;

export interface DetectorState {
    config: DetectorConfig;
    phase: MeetingDetectionSnapshot['detectorState'];
    /** R7 three-outcome rule: 'cannot-detect' = scans failing or privacy toggle Deny. */
    detectionHealth: 'ok' | 'cannot-detect';
    consecutiveScanFailures: number;
    /** nowMs of the last HEALTHY poll — feeds the mic-released grace freshness gate. */
    lastGoodPollMs: number | null;
    /** Known+eligible apps currently holding the mic, keyed by appId. */
    holding: Record<string, HoldingApp>;
    candidate: { detectionId: string; appId: string; appName: string; category: MeetingAppCategory; coldStart: boolean } | null;
    prompt: (MeetingPromptPayload & { deadlineMs: number }) | null;
    session: {
        detectionId: string; appId: string; appName: string; category: MeetingAppCategory;
        startedAtMs: number; kept: boolean; disarmed: boolean;
        /** OPTIMISTIC START: false until a recording-changed{active:true} is observed after
         * our start-recording action. Unconfirmed sessions are never externally stopped and
         * are rolled back by 'start-failed'. */
        confirmed: boolean;
    } | null;
    graceDeadlineMs: number | null;
    graceKind: 'mic-released' | 'silence' | null;
    cooldowns: Record<string, { appName: string; untilMs: number }>;
    pendingWakeToast: { appName: string } | null;
    /** ANY recording active (manual, calendar, or this detector's own). */
    recordingActive: boolean;
    /** The active recording was started by this detector. */
    ownRecording: boolean;
}

export function createInitialState(config: DetectorConfig): DetectorState {
    return {
        config,
        phase: 'idle',
        detectionHealth: 'ok',
        consecutiveScanFailures: 0,
        lastGoodPollMs: null,
        holding: {},
        candidate: null,
        prompt: null,
        session: null,
        graceDeadlineMs: null,
        graceKind: null,
        cooldowns: {},
        pendingWakeToast: null,
        recordingActive: false,
        ownRecording: false,
    };
}

interface Ctx { s: DetectorState; actions: DetectorAction[]; nowMs: number; }

function clone(state: DetectorState): DetectorState {
    return {
        ...state,
        holding: { ...state.holding },
        cooldowns: { ...state.cooldowns },
        candidate: state.candidate ? { ...state.candidate } : null,
        prompt: state.prompt ? { ...state.prompt } : null,
        session: state.session ? { ...state.session } : null,
        pendingWakeToast: state.pendingWakeToast ? { ...state.pendingWakeToast } : null,
    };
}

function outcome(ctx: Ctx, appId: string, appName: string, o: DetectionOutcome): void {
    ctx.actions.push({ type: 'record-outcome', at: ctx.nowMs, appId, appName, outcome: o });
}

function startCooldown(ctx: Ctx, appId: string, appName: string): void {
    ctx.s.cooldowns[appId] = { appName, untilMs: ctx.nowMs + ctx.s.config.cooldownMin * 60 * 1000 };
}

function dropCandidate(ctx: Ctx): void {
    if (!ctx.s.candidate) return;
    ctx.s.candidate = null;
    ctx.actions.push({ type: 'cancel-timer', id: 'dwell' });
    if (ctx.s.phase === 'evaluating') ctx.s.phase = 'idle';
}

/** Close + resolve the live prompt/countdown. Cooldown only when the outcome is a dismissal. */
function resolvePrompt(ctx: Ctx, o: DetectionOutcome, withCooldown: boolean): void {
    const p = ctx.s.prompt;
    if (!p) return;
    ctx.actions.push({ type: 'close-prompt', detectionId: p.detectionId });
    ctx.actions.push({ type: 'cancel-timer', id: 'prompt-timeout' });
    ctx.actions.push({ type: 'cancel-timer', id: 'countdown-tick' });
    outcome(ctx, p.appId, p.appName, o);
    if (withCooldown) startCooldown(ctx, p.appId, p.appName);
    ctx.s.prompt = null;
    if (ctx.s.phase === 'prompting' || ctx.s.phase === 'countdown') {
        ctx.s.phase = ctx.s.candidate ? 'evaluating' : 'idle';
    }
}

function startRecordingFromPrompt(ctx: Ctx): void {
    const p = ctx.s.prompt;
    if (!p) return;
    ctx.actions.push({ type: 'close-prompt', detectionId: p.detectionId });
    ctx.actions.push({ type: 'cancel-timer', id: 'prompt-timeout' });
    ctx.actions.push({ type: 'cancel-timer', id: 'countdown-tick' });
    outcome(ctx, p.appId, p.appName, 'recorded');
    ctx.actions.push({ type: 'start-recording', detectionId: p.detectionId, appId: p.appId, appName: p.appName });
    ctx.s.session = {
        detectionId: p.detectionId, appId: p.appId, appName: p.appName, category: p.category,
        // UNCONFIRMED until the host observes recordingActive===true; 'start-failed' rolls back.
        startedAtMs: ctx.nowMs, kept: false, disarmed: false, confirmed: false,
    };
    ctx.s.prompt = null;
    ctx.s.candidate = null;
    ctx.s.phase = 'recording-auto';
    ctx.s.recordingActive = true;
    ctx.s.ownRecording = true;
}

function enterGrace(ctx: Ctx, kind: 'mic-released' | 'silence'): void {
    const { s } = ctx;
    if (!s.session || s.phase !== 'recording-auto') return;
    s.phase = 'ending-grace';
    s.graceKind = kind;
    s.graceDeadlineMs = ctx.nowMs + s.config.endGraceSec * 1000;
    ctx.actions.push({
        type: 'grace-started', detectionId: s.session.detectionId,
        appName: s.session.appName, secondsLeft: s.config.endGraceSec, kind,
    });
    ctx.actions.push({ type: 'arm-timer', id: 'grace-tick', delayMs: 1000 });
}

function cancelGrace(ctx: Ctx, silent: boolean): void {
    const { s } = ctx;
    if (s.phase !== 'ending-grace' || !s.session) return;
    s.phase = 'recording-auto';
    s.graceDeadlineMs = null;
    s.graceKind = null;
    ctx.actions.push({ type: 'cancel-timer', id: 'grace-tick' });
    ctx.actions.push({ type: 'grace-cancelled', detectionId: s.session.detectionId, silent });
}

/** Finalize the auto session. reason 'external-stop' means endMeeting already ran (overlay Stop). */
function finalizeSession(ctx: Ctx, reason: 'grace-timeout' | 'end-now' | 'sleep' | 'silence' | 'external-stop'): void {
    const { s } = ctx;
    const sess = s.session;
    if (!sess) return;
    ctx.actions.push({ type: 'cancel-timer', id: 'grace-tick' });
    if (reason !== 'external-stop') {
        ctx.actions.push({ type: 'end-recording', detectionId: sess.detectionId, reason });
    }
    outcome(ctx, sess.appId, sess.appName, 'ended');
    if (reason === 'sleep') {
        // No UI possible during suspend; T9 is queued for wake (§2c.5) — emitted in Task 6.
        s.pendingWakeToast = { appName: sess.appName };
    } else {
        ctx.actions.push({ type: 'show-toast', toast: 'T8', appName: sess.appName, durationMs: ctx.nowMs - sess.startedAtMs });
    }
    s.session = null;
    s.phase = 'idle';
    s.graceDeadlineMs = null;
    s.graceKind = null;
    s.ownRecording = false;
    s.recordingActive = false;
}

// Scan-freshness check for the P1 gate (review round 3): true when no healthy poll has been
// seen within POLL_STALENESS_FACTOR poll intervals — the scan pipeline is wedged/latched and
// "the mic is still released" is stale information.
function pollsAreStale(s: DetectorState, nowMs: number): boolean {
    const interval = s.config.pollIntervalMs ?? FALLBACK_POLL_INTERVAL_MS;
    return s.lastGoodPollMs === null || nowMs - s.lastGoodPollMs > POLL_STALENESS_FACTOR * interval;
}

function onGraceTick(ctx: Ctx): void {
    const { s } = ctx;
    if (s.phase !== 'ending-grace' || !s.session || s.graceDeadlineMs === null) return;
    const secondsLeft = Math.max(0, Math.ceil((s.graceDeadlineMs - ctx.nowMs) / 1000));
    if (secondsLeft <= 0) {
        // P1 gate (review round 3): mic-released finalization depends on scan truth — grace
        // timers are independent setTimeouts, so they fire even while a wedged scan holds
        // the host's scanInFlight latch and NO poll of any health reaches the core. With
        // stale polls, do NOT finalize: keep the session alive, keep ticking, and let the
        // pending scan outcome decide — a scanFailed poll suspends grace (F1), a good poll
        // with the mic still free lets the NEXT timer fire finalize, a re-acquire
        // flap-cancels. Silence-kind grace keeps existing semantics (ungated): it is not
        // derived from scan truth.
        if (s.graceKind === 'mic-released' && pollsAreStale(s, ctx.nowMs)) {
            ctx.actions.push({ type: 'arm-timer', id: 'grace-tick', delayMs: 1000 });
            return;
        }
        finalizeSession(ctx, 'grace-timeout');
        return;
    }
    ctx.actions.push({ type: 'grace-tick', detectionId: s.session.detectionId, secondsLeft });
    ctx.actions.push({ type: 'arm-timer', id: 'grace-tick', delayMs: 1000 });
}

// R7 — a failed/blind scan carries NO release information. LOAD-BEARING RULE: while a
// session is active, a failed scan must NEVER be interpreted as mic-released. An in-flight
// mic-released grace is SUSPENDED (cancelled silently) rather than allowed to finalize on
// stale information — if the release is real, the state-based auto-end check re-enters
// grace on the next successful poll.
function onScanUnavailable(ctx: Ctx, health: 'failed' | 'denied'): void {
    const { s } = ctx;
    if (health === 'failed') s.consecutiveScanFailures += 1;
    if (s.phase === 'ending-grace' && s.graceKind === 'mic-released') cancelGrace(ctx, true);
    const blind = health === 'denied' || s.consecutiveScanFailures >= SCAN_FAILURE_THRESHOLD;
    if (blind && s.detectionHealth === 'ok') {
        s.detectionHealth = 'cannot-detect';
        ctx.actions.push({
            type: 'detection-health-changed', health: 'cannot-detect',
            reason: health === 'denied' ? 'consent-denied' : 'scan-failed',
        });
    }
}

function onScanRecovered(ctx: Ctx): void {
    const { s } = ctx;
    s.consecutiveScanFailures = 0;
    if (s.detectionHealth === 'cannot-detect') {
        s.detectionHealth = 'ok';
        ctx.actions.push({ type: 'detection-health-changed', health: 'ok' });
    }
}

function detectionSuppressed(ctx: Ctx, appId: string, appName: string): boolean {
    const { s } = ctx;
    if (s.recordingActive) { outcome(ctx, appId, appName, 'suppressed-recording'); return true; }
    if (s.config.ignoredApps.includes(appId)) { outcome(ctx, appId, appName, 'suppressed-ignored'); return true; }
    if (s.cooldowns[appId] && s.cooldowns[appId].untilMs > ctx.nowMs) {
        outcome(ctx, appId, appName, 'suppressed-cooldown'); return true;
    }
    if (!s.config.enabled || s.config.mode === 'off') return true; // silent, no ledger row
    return false;
}

function onPoll(ctx: Ctx, candidates: Candidate[], coldStart: boolean): void {
    const { s } = ctx;
    // Cooldowns store absolute end timestamps (§7): prune lazily against nowMs.
    for (const id of Object.keys(s.cooldowns)) {
        if (s.cooldowns[id].untilMs <= ctx.nowMs) delete s.cooldowns[id];
    }
    const present = new Set(candidates.map((c) => c.appId));

    // Releases.
    for (const id of Object.keys(s.holding)) {
        if (present.has(id)) continue;
        delete s.holding[id];
        if (s.candidate && s.candidate.appId === id) dropCandidate(ctx);
        if (s.prompt && s.prompt.appId === id) {
            // Retraction (§2e.4 / §7 flapping): mic released mid-prompt tears the prompt down.
            // Not a dismissal — no cooldown.
            resolvePrompt(ctx, 'expired', false);
        }
        // Session-app release: ENDING_GRACE entry is deliberately NOT handled here on the
        // release transition — see the state-based check after the acquisition loop. A
        // transition-only check would fire exactly once; released at age < minSessionSec it
        // would be suppressed and never re-evaluated (the app is gone from `holding`),
        // leaving the recording running unattended forever. §2c.6's blip rule must DELAY
        // auto-end, never disable it.
    }

    // Acquisitions.
    for (const c of candidates) {
        if (s.holding[c.appId]) continue;
        s.holding[c.appId] = { appName: c.appName, category: c.category, firstSeenMs: ctx.nowMs, coldStart };
        if (s.session && s.session.appId === c.appId) {
            // §2c.7 flap protection: same app re-acquiring during grace cancels it silently.
            if (s.phase === 'ending-grace' && s.graceKind === 'mic-released') cancelGrace(ctx, true);
            continue;
        }
        if (detectionSuppressed(ctx, c.appId, c.appName)) continue;
        // One candidate at a time. A new acquisition may become candidate while another app's
        // prompt is live (§5 replace rule fires when its dwell elapses).
        if (!s.candidate && (s.phase === 'idle' || s.phase === 'prompting')) {
            s.candidate = { detectionId: `${c.appId}-${ctx.nowMs}`, ...c, coldStart };
            if (s.phase === 'idle') s.phase = 'evaluating';
            // Start-credit dwell: the requirement is "app has held the mic ≥ dwellSec", and
            // the ConsentStore's LastUsedTimeStart proves how long it has ALREADY held it —
            // arming the full dwell at observation time would stack the detection pipeline
            // latency (camsvc write ~1.5 s + poll cadence) on top. Credit the elapsed hold
            // for TRANSITION-OBSERVED acquisitions only:
            // - coldStart/baseline candidates get NO credit (full dwell) — stale Start
            //   timestamps are exactly the zombie danger the baseline guard exists for;
            // - negative elapsed (clock skew) or elapsed beyond the trust bound (a leaf we
            //   supposedly just saw transition cannot have been held for minutes) falls
            //   back to the full dwell.
            const dwellMs = s.config.dwellSec * 1000;
            let delayMs = dwellMs;
            if (!coldStart && c.lastStartMs !== undefined) {
                const elapsed = ctx.nowMs - c.lastStartMs;
                if (elapsed >= 0 && elapsed <= MAX_DWELL_CREDIT_ELAPSED_MS) {
                    delayMs = Math.max(0, dwellMs - elapsed);
                }
            }
            ctx.actions.push({ type: 'arm-timer', id: 'dwell', delayMs });
        }
    }

    // §2c mic-released auto-end — STATE-based, re-evaluated every poll: the session app is
    // not currently holding the mic AND the session has reached the minimum age. Covers both
    // the release-transition poll (age >= min) and a permanent release during the §2c.6 blip
    // window (grace then enters on the first poll at/after minSessionSec). Kept/disarmed
    // sessions (§2c.2) are exempt; the `recording-auto` phase guard makes this a no-op while
    // ENDING_GRACE is live (no duplicate grace-started, deadline never reset) — same-app
    // re-acquire is handled above in the acquisition loop (§2c.7 flap cancel) and puts the
    // app back in `present`, so it never re-enters grace on the same poll.
    if (s.session && s.phase === 'recording-auto' && !s.session.disarmed
        && !present.has(s.session.appId)
        && ctx.nowMs - s.session.startedAtMs >= s.config.minSessionSec * 1000) {
        enterGrace(ctx, 'mic-released');
    }
}

function onDwellFired(ctx: Ctx): void {
    const { s } = ctx;
    const cand = s.candidate;
    if (!cand) return;
    s.candidate = null;
    if (!s.holding[cand.appId]) { // released between polls
        if (s.phase === 'evaluating') s.phase = 'idle';
        return;
    }
    if (detectionSuppressed(ctx, cand.appId, cand.appName)) {
        if (s.phase === 'evaluating') s.phase = 'idle';
        return;
    }
    if (s.prompt) {
        // §5 replace-live-prompt: older prompt resolves expired (no cooldown); both ledger rows kept.
        resolvePrompt(ctx, 'expired', false);
    }
    const base = {
        detectionId: cand.detectionId, appId: cand.appId, appName: cand.appName,
        category: cand.category, coldStart: cand.coldStart,
    };
    if (s.config.mode === 'auto') {
        const payload: MeetingPromptPayload = { ...base, mode: 'auto', countdownSeconds: s.config.countdownSec };
        s.prompt = { ...payload, deadlineMs: ctx.nowMs + s.config.countdownSec * 1000 };
        s.phase = 'countdown';
        ctx.actions.push({ type: 'show-prompt', payload });
        ctx.actions.push({ type: 'countdown-tick', detectionId: payload.detectionId, secondsLeft: s.config.countdownSec });
        ctx.actions.push({ type: 'arm-timer', id: 'countdown-tick', delayMs: 1000 });
    } else {
        const payload: MeetingPromptPayload = { ...base, mode: 'ask' };
        s.prompt = { ...payload, deadlineMs: ctx.nowMs + 30_000 };
        s.phase = 'prompting';
        ctx.actions.push({ type: 'show-prompt', payload });
        ctx.actions.push({ type: 'arm-timer', id: 'prompt-timeout', delayMs: 30_000 });
    }
}

function onCountdownTick(ctx: Ctx): void {
    const { s } = ctx;
    if (s.phase !== 'countdown' || !s.prompt) return;
    if (s.recordingActive) {
        // §7 countdown races / §2b.2: auto-start never fires while any recording is active.
        resolvePrompt(ctx, 'cancelled', false);
        return;
    }
    const secondsLeft = Math.max(0, Math.ceil((s.prompt.deadlineMs - ctx.nowMs) / 1000));
    if (secondsLeft <= 0) {
        startRecordingFromPrompt(ctx);
        return;
    }
    ctx.actions.push({ type: 'countdown-tick', detectionId: s.prompt.detectionId, secondsLeft });
    ctx.actions.push({ type: 'arm-timer', id: 'countdown-tick', delayMs: 1000 });
}

function onUserResponse(ctx: Ctx, action: PromptAction, detectionId?: string, appId?: string): void {
    const { s } = ctx;
    const promptMatches = !!s.prompt && (detectionId === undefined || detectionId === s.prompt.detectionId);
    switch (action) {
        case 'start':
        case 'start-now':
            if (!promptMatches) return;
            if (s.recordingActive) return; // manual recording won the race: strict no-op
            startRecordingFromPrompt(ctx);
            return;
        case 'not-a-meeting':
            if (!promptMatches || s.phase !== 'prompting') return;
            resolvePrompt(ctx, 'declined', true);
            return;
        case 'cancel-auto':
            if (!promptMatches || s.phase !== 'countdown') return;
            resolvePrompt(ctx, 'cancelled', true);
            return;
        case 'ignore-always': {
            const target = appId ?? s.prompt?.appId;
            if (!target) return;
            ctx.actions.push({ type: 'ignore-app', appId: target });
            delete s.cooldowns[target];
            if (s.prompt && s.prompt.appId === target) resolvePrompt(ctx, 'expired', false);
            if (s.candidate && s.candidate.appId === target) dropCandidate(ctx);
            return;
        }
        case 'undo-cooldown':
            if (appId) delete s.cooldowns[appId];
            return;
        case 'keep-recording':
            if (s.phase !== 'ending-grace' || !s.session) return;
            outcome(ctx, s.session.appId, s.session.appName, 'kept-recording');
            s.session.kept = true;
            s.session.disarmed = true;
            cancelGrace(ctx, false);
            return;
        case 'end-now':
            if (s.phase !== 'ending-grace' || !s.session) return;
            finalizeSession(ctx, 'end-now');
            return;
        default:
            return;
    }
}

function onRecordingChanged(ctx: Ctx, active: boolean): void {
    const { s } = ctx;
    if (!active && s.ownRecording && s.session && !s.session.confirmed) {
        // OPTIMISTIC START window (A10/V6): startMeeting may drain a previous teardown for up
        // to ~30 s before isMeetingActive flips true (main.ts:5810-5817), or throw before the
        // flag (mic-permission-denied, main.ts:5835-5848 — surfaced as 'start-failed', never
        // as a recording-changed). active:false here is NOT an external stop; the optimistic
        // state stands. Realistic trigger: auto-end → same-app re-acquire → auto-start during
        // the drain.
        return;
    }
    s.recordingActive = active;
    if (active && s.ownRecording && s.session && !s.session.confirmed) {
        s.session.confirmed = true; // startMeeting completed — the own session is now real
    }
    if (active && !s.ownRecording) {
        // External (manual/calendar) recording started: §2f strict no-op posture.
        if (s.phase === 'countdown' && s.prompt) resolvePrompt(ctx, 'cancelled', false);
        else if (s.phase === 'prompting' && s.prompt) resolvePrompt(ctx, 'expired', false);
        dropCandidate(ctx);
    }
    if (!active && s.ownRecording && !s.session) {
        s.ownRecording = false; // our own finalize completed
    }
    if (!active && s.ownRecording && s.session) {
        // The user stopped OUR auto session from the overlay/IPC: endMeeting already ran.
        // Only reachable for a CONFIRMED session: while the optimistic start is unconfirmed
        // (startMeeting still draining a previous teardown, main.ts:5810-5817, or about to
        // throw mic-permission-denied, main.ts:5835-5848 — validator V6), active:false is
        // swallowed by the guard at the top of onRecordingChanged and MUST NOT finalize.
        finalizeSession(ctx, 'external-stop');
    }
}

function onStartFailed(ctx: Ctx): void {
    const { s } = ctx;
    if (!s.session || !s.ownRecording || s.session.confirmed) return; // stale/no-op
    // Roll the optimistic start back: no recording ever existed. NOT a user dismissal —
    // no cooldown (decision #6 posture); the app may re-prompt on the next detection.
    outcome(ctx, s.session.appId, s.session.appName, 'start-failed');
    s.session = null;
    s.ownRecording = false;
    s.recordingActive = false;
    s.phase = 'idle';
}

function onConfigChanged(ctx: Ctx, config: DetectorConfig): void {
    const { s } = ctx;
    s.config = config;
    if (!config.enabled || config.mode === 'off') {
        if (s.prompt) resolvePrompt(ctx, s.phase === 'countdown' ? 'cancelled' : 'expired', false);
        dropCandidate(ctx);
        if (s.session) {
            s.session.disarmed = true; // freeze: keep recording, stop auto-end
            if (s.phase === 'ending-grace') cancelGrace(ctx, true);
        }
        return;
    }
    if (s.prompt && config.ignoredApps.includes(s.prompt.appId)) resolvePrompt(ctx, 'expired', false);
    if (s.candidate && config.ignoredApps.includes(s.candidate.appId)) dropCandidate(ctx);
}

function onSuspend(ctx: Ctx): void {
    const { s } = ctx;
    dropCandidate(ctx);
    if (s.phase === 'prompting' && s.prompt) resolvePrompt(ctx, 'expired', false);
    if (s.phase === 'countdown' && s.prompt) resolvePrompt(ctx, 'cancelled', false);
    if (s.session && (s.phase === 'recording-auto' || s.phase === 'ending-grace')) {
        finalizeSession(ctx, 'sleep');
    }
}

function onResume(ctx: Ctx): void {
    const { s } = ctx;
    // Re-baseline held apps (addenda 3.1b: transition trust re-arms at system resume). Apps
    // still holding the mic after wake are re-observed as fresh acquisitions on the next poll
    // — eligible to prompt again (banner divergence D2). The host (Task 9) marks that next
    // poll as a baseline scan, so the stale-Start zombie guard and cold-start copy apply.
    s.holding = {};
    if (s.pendingWakeToast) {
        ctx.actions.push({ type: 'show-toast', toast: 'T9', appName: s.pendingWakeToast.appName });
        s.pendingWakeToast = null;
    }
}

export function reduceDetector(
    state: DetectorState,
    event: DetectorEvent,
): { state: DetectorState; actions: DetectorAction[] } {
    if (typeof (event as { nowMs?: unknown }).nowMs !== 'number' || !Number.isFinite(event.nowMs)) {
        throw new Error(`[meetingDetectorCore] event '${event.type}' is missing nowMs — the clock is injected, never defaulted`);
    }
    const ctx: Ctx = { s: clone(state), actions: [], nowMs: event.nowMs };
    switch (event.type) {
        case 'poll': {
            const health = event.scanHealth ?? 'ok';
            if (health !== 'ok') {
                // R7: failed/blind scans carry NO information — never process releases or
                // acquisitions from them.
                onScanUnavailable(ctx, health);
            } else {
                ctx.s.lastGoodPollMs = event.nowMs; // feeds the mic-released grace freshness gate
                onScanRecovered(ctx);
                onPoll(ctx, event.candidates, event.coldStart === true);
            }
            break;
        }
        case 'timer-fired':
            if (event.timerId === 'dwell') onDwellFired(ctx);
            else if (event.timerId === 'prompt-timeout') { if (ctx.s.phase === 'prompting') resolvePrompt(ctx, 'expired', true); }
            else if (event.timerId === 'countdown-tick') onCountdownTick(ctx);
            else if (event.timerId === 'grace-tick') onGraceTick(ctx);
            break;
        case 'user-response': onUserResponse(ctx, event.action, event.detectionId, event.appId); break;
        case 'recording-changed': onRecordingChanged(ctx, event.active); break;
        case 'start-failed': onStartFailed(ctx); break;
        case 'config-changed': onConfigChanged(ctx, event.config); break;
        case 'silence-timeout':
            // Applies even to kept/disarmed sessions (§2c.2: only silence timeout or explicit
            // stop ends a kept session).
            if (ctx.s.phase === 'recording-auto' && ctx.s.session) enterGrace(ctx, 'silence');
            break;
        case 'system-suspend': onSuspend(ctx); break;
        case 'system-resume': onResume(ctx); break;
    }
    return { state: ctx.s, actions: ctx.actions };
}

export function buildSnapshot(s: DetectorState): MeetingDetectionSnapshot {
    const snap: MeetingDetectionSnapshot = {
        detectorState: s.phase,
        detectionHealth: s.detectionHealth,
        cooldowns: Object.entries(s.cooldowns).map(([appId, c]) => ({
            appId, appName: c.appName, until: c.untilMs,
        })),
    };
    if (s.prompt) {
        const { deadlineMs: _deadline, ...payload } = s.prompt;
        snap.activePrompt = payload;
    }
    if (s.session) {
        snap.session = {
            detectionId: s.session.detectionId, appId: s.session.appId,
            appName: s.session.appName, kept: s.session.kept,
        };
    }
    return snap;
}
