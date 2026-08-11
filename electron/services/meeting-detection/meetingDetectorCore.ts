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

export type DetectorConfig = MeetingDetectionResolvedSettings;

export interface Candidate {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
}

export type TimerId = 'dwell' | 'prompt-timeout' | 'countdown-tick' | 'grace-tick';

export type DetectorEvent =
    | { type: 'poll'; nowMs: number; candidates: Candidate[]; coldStart?: boolean }
    | { type: 'timer-fired'; nowMs: number; timerId: TimerId }
    | { type: 'user-response'; nowMs: number; action: PromptAction; detectionId?: string; appId?: string }
    | { type: 'recording-changed'; nowMs: number; active: boolean }
    // startMeeting rejected in the host (e.g. code 'mic-permission-denied') — rolls the
    // optimistic own session back (see OPTIMISTIC START above).
    | { type: 'start-failed'; nowMs: number; reason?: string }
    | { type: 'config-changed'; nowMs: number; config: DetectorConfig };

export type DetectorAction =
    | { type: 'arm-timer'; id: TimerId; delayMs: number }
    | { type: 'cancel-timer'; id: TimerId }
    | { type: 'show-prompt'; payload: MeetingPromptPayload }
    | { type: 'close-prompt'; detectionId: string }
    | { type: 'countdown-tick'; detectionId: string; secondsLeft: number }
    | { type: 'start-recording'; detectionId: string; appId: string; appName: string }
    | { type: 'record-outcome'; at: number; appId: string; appName: string; outcome: DetectionOutcome }
    | { type: 'ignore-app'; appId: string };

interface HoldingApp {
    appName: string;
    category: MeetingAppCategory;
    firstSeenMs: number;
    coldStart: boolean;
}

export interface DetectorState {
    config: DetectorConfig;
    phase: MeetingDetectionSnapshot['detectorState'];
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
        // Session-app release (ENDING_GRACE entry) is added in Task 5.
    }

    // Acquisitions.
    for (const c of candidates) {
        if (s.holding[c.appId]) continue;
        s.holding[c.appId] = { appName: c.appName, category: c.category, firstSeenMs: ctx.nowMs, coldStart };
        if (s.session && s.session.appId === c.appId) continue; // own session app (flap handling: Task 5)
        if (detectionSuppressed(ctx, c.appId, c.appName)) continue;
        // One candidate at a time. A new acquisition may become candidate while another app's
        // prompt is live (§5 replace rule fires when its dwell elapses).
        if (!s.candidate && (s.phase === 'idle' || s.phase === 'prompting')) {
            s.candidate = { detectionId: `${c.appId}-${ctx.nowMs}`, ...c, coldStart };
            if (s.phase === 'idle') s.phase = 'evaluating';
            ctx.actions.push({ type: 'arm-timer', id: 'dwell', delayMs: s.config.dwellSec * 1000 });
        }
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
        default:
            // 'keep-recording' / 'end-now' are ENDING_GRACE actions — branches added in Task 5.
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
    // External stop of an in-flight (confirmed) own session is handled in Task 5.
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
        // Freezing must never kill a recording: session freeze semantics land in Task 6.
        return;
    }
    if (s.prompt && config.ignoredApps.includes(s.prompt.appId)) resolvePrompt(ctx, 'expired', false);
    if (s.candidate && config.ignoredApps.includes(s.candidate.appId)) dropCandidate(ctx);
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
        case 'poll': onPoll(ctx, event.candidates, event.coldStart === true); break;
        case 'timer-fired':
            if (event.timerId === 'dwell') onDwellFired(ctx);
            else if (event.timerId === 'prompt-timeout') { if (ctx.s.phase === 'prompting') resolvePrompt(ctx, 'expired', true); }
            else if (event.timerId === 'countdown-tick') onCountdownTick(ctx);
            // 'grace-tick' handled from Task 5.
            break;
        case 'user-response': onUserResponse(ctx, event.action, event.detectionId, event.appId); break;
        case 'recording-changed': onRecordingChanged(ctx, event.active); break;
        case 'start-failed': onStartFailed(ctx); break;
        case 'config-changed': onConfigChanged(ctx, event.config); break;
    }
    return { state: ctx.s, actions: ctx.actions };
}
