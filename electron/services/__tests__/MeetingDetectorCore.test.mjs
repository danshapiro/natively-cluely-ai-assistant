import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { createInitialState, reduceDetector } = await load('meetingDetectorCore.js');

const CFG = {
    enabled: true, mode: 'ask', countdownSec: 10, promptSurface: 'window', ignoredApps: [],
    endGraceSec: 25, minSessionSec: 120, cooldownMin: 10, dwellSec: 12,
};
const ZOOM = { appId: 'zoom', appName: 'Zoom', category: 'meeting' };
const SLACK = { appId: 'slack', appName: 'Slack', category: 'huddle' };

const boot = (over = {}) => createInitialState({ ...CFG, ...over });
const poll = (nowMs, candidates = [], coldStart = false) => ({ type: 'poll', nowMs, candidates, coldStart });
const timer = (nowMs, timerId) => ({ type: 'timer-fired', nowMs, timerId });
const respond = (nowMs, action, extra = {}) => ({ type: 'user-response', nowMs, action, ...extra });
const recording = (nowMs, active) => ({ type: 'recording-changed', nowMs, active });

function run(state, ...events) {
    const actions = [];
    for (const ev of events) {
        const r = reduceDetector(state, ev);
        state = r.state;
        actions.push(...r.actions);
    }
    return { state, actions };
}
const find = (actions, type) => actions.filter((a) => a.type === type);

// Canonical path: Zoom appears at t=0, dwell (12 s) fires at t=12000.
const toPrompting = (over = {}) => run(boot(over), poll(0, [ZOOM]), timer(12000, 'dwell'));

// ── clock discipline ─────────────────────────────────────────────────────────────────────────────

test('reducer throws on a missing nowMs', () => {
    assert.throws(() => reduceDetector(boot(), { type: 'poll', candidates: [] }), /nowMs/);
});

// ── §2a ask flow ─────────────────────────────────────────────────────────────────────────────────

test('known app acquiring the mic arms the dwell timer and enters evaluating', () => {
    const { state, actions } = run(boot(), poll(0, [ZOOM]));
    assert.equal(state.phase, 'evaluating');
    const arm = find(actions, 'arm-timer');
    assert.deepEqual(arm, [{ type: 'arm-timer', id: 'dwell', delayMs: 12000 }]);
});

test('dwell uses the configured dwellSec', () => {
    const { actions } = run(boot({ dwellSec: 30 }), poll(0, [ZOOM]));
    assert.equal(find(actions, 'arm-timer')[0].delayMs, 30000);
});

test('dwell elapsing in ask mode shows the prompt with a 30 s lifetime', () => {
    const { state, actions } = toPrompting();
    assert.equal(state.phase, 'prompting');
    const shows = find(actions, 'show-prompt');
    assert.equal(shows.length, 1);
    assert.equal(shows[0].payload.appName, 'Zoom');
    assert.equal(shows[0].payload.category, 'meeting');
    assert.equal(shows[0].payload.mode, 'ask');
    assert.equal(shows[0].payload.coldStart, false);
    assert.ok(find(actions, 'arm-timer').some((a) => a.id === 'prompt-timeout' && a.delayMs === 30000));
});

test('mic released during dwell returns to idle without a prompt or ledger row', () => {
    const { state, actions } = run(boot(), poll(0, [ZOOM]), poll(3000, []), timer(12000, 'dwell'));
    assert.equal(state.phase, 'idle');
    assert.equal(find(actions, 'show-prompt').length, 0);
    assert.equal(find(actions, 'record-outcome').length, 0);
});

test('Start on the prompt records: outcome recorded, start-recording action, recording-auto', () => {
    let r = toPrompting();
    const detectionId = r.state.prompt.detectionId;
    r = run(r.state, respond(15000, 'start', { detectionId }));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.appName, 'Zoom');
    assert.equal(r.state.session.kept, false);
    const starts = find(r.actions, 'start-recording');
    assert.deepEqual(starts, [{ type: 'start-recording', detectionId, appId: 'zoom', appName: 'Zoom' }]);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
    assert.ok(find(r.actions, 'close-prompt').length === 1);
});

test('prompt timeout resolves expired and starts the per-app cooldown', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'].untilMs, 42000 + 10 * 60 * 1000);
});

test('Not a meeting resolves declined and starts the cooldown', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['declined']);
    assert.ok(r.state.cooldowns['zoom']);
    assert.equal(r.state.phase, 'idle');
});

test('stale responses (wrong detectionId, or no live prompt) are no-ops', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'start', { detectionId: 'zoom-999999' }));
    assert.equal(r.state.phase, 'prompting');
    assert.equal(find(r.actions, 'start-recording').length, 0);
    r = run(boot(), respond(100, 'not-a-meeting', {}));
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

// ── optimistic start: confirmation + start-failed (A10 race, validator V6) ──────────────────────

test('own session starts UNCONFIRMED; recordingActive:false during the startMeeting drain does not clear it', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.session.confirmed, false);
    // Host pull-sync observes isRecordingActive() === false while startMeeting drains a
    // previous teardown for up to ~30 s (main.ts:5810-5817) — NOT an external stop.
    r = run(r.state, recording(18000, false));
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session, 'the optimistic session must survive the drain window');
    assert.equal(r.state.recordingActive, true, 'optimistic recordingActive stands until confirm/start-failed');
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

test('recordingActive:true confirms the own session', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, recording(21000, true));
    assert.equal(r.state.session.confirmed, true);
});

test('start-failed rolls the optimistic session back: ledger start-failed, NO cooldown, idle', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, { type: 'start-failed', nowMs: 16000, reason: 'mic-permission-denied' });
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.equal(r.state.ownRecording, false);
    assert.equal(r.state.recordingActive, false);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['start-failed']);
    assert.equal(r.state.cooldowns['zoom'], undefined, 'start failure is not a user dismissal');
});

test('start-failed after confirmation is a no-op', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, recording(21000, true));
    r = run(r.state, { type: 'start-failed', nowMs: 22000 });
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

// ── §2d dismissal ladder + §2f suppression priority ───────────────────────────────────────────

test('detection during cooldown is silent with a suppressed-cooldown ledger row', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    // Zoom re-acquires the mic during the cooldown (release, then re-acquire).
    r = run(r.state, poll(30000, []), poll(33000, [ZOOM]));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-cooldown']);
    assert.equal(find(r.actions, 'show-prompt').length, 0);
});

test('cooldown expires by absolute timestamp: detection after untilMs prompts again', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    const after = 20000 + 10 * 60 * 1000 + 1;
    r = run(r.state, poll(30000, []), poll(after, [ZOOM]));
    assert.equal(r.state.phase, 'evaluating');
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('ignored app never prompts: suppressed-ignored ledger row', () => {
    const { state, actions } = run(boot({ ignoredApps: ['zoom'] }), poll(0, [ZOOM]));
    assert.equal(state.phase, 'idle');
    assert.deepEqual(find(actions, 'record-outcome').map((a) => a.outcome), ['suppressed-ignored']);
});

test('detection during an active manual recording is a strict no-op with suppressed-recording row', () => {
    let r = run(boot(), recording(0, true), poll(3000, [ZOOM]));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-recording']);
    assert.equal(find(r.actions, 'arm-timer').length, 0);
});

test('suppression priority: recording beats ignore beats cooldown', () => {
    let s = boot({ ignoredApps: ['zoom'] });
    s.cooldowns['zoom'] = { appName: 'Zoom', untilMs: 999999999 };
    let r = run(s, recording(0, true), poll(3000, [ZOOM]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-recording']);
    // without recording: ignore wins over cooldown
    let s2 = boot({ ignoredApps: ['zoom'] });
    s2.cooldowns['zoom'] = { appName: 'Zoom', untilMs: 999999999 };
    r = run(s2, poll(0, [ZOOM]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-ignored']);
});

test('mode off: no prompt and no ledger row', () => {
    const { state, actions } = run(boot({ mode: 'off' }), poll(0, [ZOOM]));
    assert.equal(state.phase, 'idle');
    assert.equal(actions.length, 0);
});

test('ignore-always emits ignore-app, clears the app cooldown, and closes its live prompt', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'ignore-always', { appId: 'zoom' }));
    assert.deepEqual(find(r.actions, 'ignore-app'), [{ type: 'ignore-app', appId: 'zoom' }]);
    assert.equal(r.state.prompt, null);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('undo-cooldown clears the cooldown without ignoring', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    assert.ok(r.state.cooldowns['zoom']);
    r = run(r.state, respond(50000, 'undo-cooldown', { appId: 'zoom' }));
    assert.equal(r.state.cooldowns['zoom'], undefined);
    assert.deepEqual(find(r.actions, 'ignore-app'), []);
});

// ── §5 replace-live-prompt ───────────────────────────────────────────────────────────────────────

test('a second detection replaces the live prompt; the older resolves expired without a cooldown', () => {
    let r = toPrompting();
    const oldId = r.state.prompt.detectionId;
    r = run(r.state, poll(20000, [ZOOM, SLACK]), timer(32000, 'dwell'));
    assert.equal(r.state.phase, 'prompting');
    assert.equal(r.state.prompt.appId, 'slack');
    const outcomes = find(r.actions, 'record-outcome');
    assert.deepEqual(outcomes.map((a) => [a.appId, a.outcome]), [['zoom', 'expired']]);
    assert.equal(r.state.cooldowns['zoom'], undefined, 'replace-expiry is not a dismissal');
    assert.ok(find(r.actions, 'close-prompt').some((a) => a.detectionId === oldId));
});

// ── §2e cold start ───────────────────────────────────────────────────────────────────────────────

test('cold-start scan flags the prompt payload coldStart for T4 copy', () => {
    const r = run(boot(), poll(0, [ZOOM], true), timer(12000, 'dwell'));
    assert.equal(find(r.actions, 'show-prompt')[0].payload.coldStart, true);
});

test('cold-start retraction: mic released while the prompt is pending retracts it as expired, no cooldown', () => {
    let r = run(boot(), poll(0, [ZOOM], true), timer(12000, 'dwell'));
    r = run(r.state, poll(15000, []));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
    assert.equal(find(r.actions, 'close-prompt').length, 1);
});

test('if the user already clicked Start, a later mic release does not retract the recording (min-session covers blips)', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, poll(18000, []));
    assert.equal(r.state.phase, 'recording-auto', 'recording stands; §2c auto-end rules own this from here');
});

// ── §2b auto countdown ───────────────────────────────────────────────────────────────────────────

const toCountdown = () => run(boot({ mode: 'auto' }), poll(0, [ZOOM]), timer(12000, 'dwell'));

test('auto mode enters countdown with ticking and the configured duration', () => {
    const { state, actions } = toCountdown();
    assert.equal(state.phase, 'countdown');
    const show = find(actions, 'show-prompt')[0];
    assert.equal(show.payload.mode, 'auto');
    assert.equal(show.payload.countdownSeconds, 10);
    assert.deepEqual(find(actions, 'countdown-tick').map((a) => a.secondsLeft), [10]);
    assert.ok(find(actions, 'arm-timer').some((a) => a.id === 'countdown-tick' && a.delayMs === 1000));
});

test('countdown ticks decrement and reaching zero starts the recording', () => {
    let r = toCountdown();
    r = run(r.state, timer(13000, 'countdown-tick'));
    assert.deepEqual(find(r.actions, 'countdown-tick').map((a) => a.secondsLeft), [9]);
    r = run(r.state, timer(22000, 'countdown-tick'));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'start-recording').length, 1);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
});

test('Cancel during countdown is a dismissal: outcome cancelled plus cooldown', () => {
    let r = toCountdown();
    r = run(r.state, respond(15000, 'cancel-auto', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.ok(r.state.cooldowns['zoom']);
});

test('Start now skips the remainder and records', () => {
    let r = toCountdown();
    r = run(r.state, respond(15000, 'start-now', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
});

test('manual recording starting mid-countdown cancels it without a cooldown (§7 countdown races)', () => {
    let r = toCountdown();
    r = run(r.state, recording(15000, true));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('auto-start never fires while any recording is active (checked again at tick zero)', () => {
    let r = toCountdown();
    // recording flag flips between the last tick and zero without a tick in between
    r.state.recordingActive = true;
    r = run(r.state, timer(22000, 'countdown-tick'));
    assert.equal(find(r.actions, 'start-recording').length, 0);
    assert.equal(r.state.phase, 'idle');
});

// ── config changes mid-flight ────────────────────────────────────────────────────────────────────

test('disabling detection retracts a live prompt without a cooldown', () => {
    let r = toPrompting();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.prompt, null);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('ignoring an app from settings retracts its live prompt', () => {
    let r = toPrompting();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, ignoredApps: ['zoom'] } });
    assert.equal(r.state.prompt, null);
});

// ────── §2c auto session lifecycle ────────────────────────────────────────────────────────────────────────────

// Recording started via prompt at t=15000 (session.startedAtMs === 15000).
const toRecording = () => {
    let r = toPrompting();
    return run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
};

test('mic release before the minimum session age is ignored (§2c.6 blips)', () => {
    let r = toRecording();
    r = run(r.state, poll(15000 + 60_000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('permanent release during the blip window still auto-ends at the minimum age (§2c.6)', () => {
    // Fresheyes r2 regression: the app releases at 60 s and NEVER re-acquires. The blip rule
    // may only DELAY auto-end — a transition-only release check fires exactly once (age < min
    // → suppressed) and never again, leaving the recording running unattended forever.
    let r = toRecording();
    r = run(r.state, poll(15000 + 60_000, []), poll(15000 + 90_000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
    r = run(r.state, poll(15000 + 120_000, []));
    assert.equal(r.state.phase, 'ending-grace');
    assert.deepEqual(find(r.actions, 'grace-started').map((a) => a.kind), ['mic-released']);
    // Idempotent while grace is live: later polls add no duplicate grace-started and never
    // reset the deadline.
    const deadline = r.state.graceDeadlineMs;
    r = run(r.state, poll(15000 + 123_000, []));
    assert.equal(find(r.actions, 'grace-started').length, 0);
    assert.equal(r.state.graceDeadlineMs, deadline);
});

test('mic release after the minimum session age enters ENDING_GRACE with ticking', () => {
    let r = toRecording();
    const t = 15000 + 130_000;
    r = run(r.state, poll(t, []));
    assert.equal(r.state.phase, 'ending-grace');
    const started = find(r.actions, 'grace-started');
    assert.deepEqual(started, [{
        type: 'grace-started', detectionId: r.state.session.detectionId,
        appName: 'Zoom', secondsLeft: 25, kind: 'mic-released',
    }]);
    assert.ok(find(r.actions, 'arm-timer').some((a) => a.id === 'grace-tick' && a.delayMs === 1000));
});

test('grace respects the configured endGraceSec and minSessionSec', () => {
    let r = run(boot({ endGraceSec: 60, minSessionSec: 30, mode: 'ask' }), poll(0, [ZOOM]), timer(12000, 'dwell'));
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, poll(15000 + 31_000, []));
    assert.equal(find(r.actions, 'grace-started')[0].secondsLeft, 60);
});

test('grace timeout finalizes: end-recording, outcome ended, T8 toast with duration', () => {
    let r = toRecording();
    // A fresh poll precedes the final timer fire (round-3 P1 gate: mic-released finalize
    // requires a healthy poll within 3 poll intervals — the realistic steady-state shape).
    r = run(r.state, poll(145000, []), poll(145000 + 24_000, []), timer(145000 + 25_000, 'grace-tick'));
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['grace-timeout']);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    const toast = find(r.actions, 'show-toast');
    assert.equal(toast.length, 1);
    assert.equal(toast[0].toast, 'T8');
    assert.equal(toast[0].durationMs, 145000 + 25_000 - 15000);
});

test('End now finalizes immediately', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'end-now'));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['end-now']);
});

test('Keep recording disarms auto-end for the session (§2c.2)', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'keep-recording'));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.kept, true);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['kept-recording']);
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [false]);
    // later mic releases are ignored
    r = run(r.state, poll(300000, []), poll(400000, [ZOOM]), poll(500000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('flap protection: same app re-acquiring the mic cancels grace silently (§2c.7)', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, poll(148000, [ZOOM]));
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

test('grace ticks report seconds left', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, timer(145000 + 10_000, 'grace-tick'));
    assert.deepEqual(find(r.actions, 'grace-tick').map((a) => a.secondsLeft), [15]);
});

test('silence-timeout seam enters grace with kind silence, even for kept sessions', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'keep-recording'));
    r = run(r.state, { type: 'silence-timeout', nowMs: 200000 });
    assert.equal(r.state.phase, 'ending-grace');
    assert.deepEqual(find(r.actions, 'grace-started').map((a) => a.kind), ['silence']);
});

test('external stop of the CONFIRMED auto session (overlay Stop) finalizes without an end-recording action', () => {
    let r = toRecording();
    r = run(r.state, recording(20000, true)); // startMeeting completed → session confirmed
    r = run(r.state, recording(200000, false));
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.equal(find(r.actions, 'end-recording').length, 0, 'endMeeting already ran; do not call it again');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T8']);
});

test('no external-stop finalize while the own session is UNCONFIRMED (startMeeting drain window)', () => {
    // A10/V6: realistic trigger — auto-end → same app re-acquires → auto-start dispatched
    // while the previous teardown drains (up to ~30 s); polls read isMeetingActive() === false.
    let r = toRecording();
    r = run(r.state, recording(18000, false), recording(21000, false));
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session, 'no spurious external-stop during the drain');
    assert.equal(find(r.actions, 'end-recording').length, 0);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
    assert.equal(find(r.actions, 'show-toast').length, 0, 'no spurious T8');
    // Teardown resolves → recording actually starts → confirmation…
    r = run(r.state, recording(30000, true));
    assert.equal(r.state.session.confirmed, true);
    // …after which a REAL external stop follows the normal path.
    r = run(r.state, recording(200000, false));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T8']);
});

test('detections of OTHER apps during an auto session are suppressed-recording', () => {
    let r = toRecording();
    r = run(r.state, poll(20000, [ZOOM, SLACK]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => [a.appId, a.outcome]), [['slack', 'suppressed-recording']]);
});

const { buildSnapshot } = await load('meetingDetectorCore.js');
const suspend = (nowMs) => ({ type: 'system-suspend', nowMs });
const resume = (nowMs) => ({ type: 'system-resume', nowMs });

// ────── system sleep (§2c.5, §7) ────────────────────────────────────────────────────────────────

test('suspend during an auto session ends it immediately and queues T9 for wake', () => {
    let r = toRecording();
    r = run(r.state, suspend(200000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['sleep']);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.equal(find(r.actions, 'show-toast').length, 0, 'no UI during suspend');
    r = run(r.state, resume(260000));
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T9']);
    // T9 fires once
    r = run(r.state, resume(270000));
    assert.equal(find(r.actions, 'show-toast').length, 0);
});

test('suspend during a countdown cancels it without a cooldown (§7)', () => {
    let r = toCountdown();
    r = run(r.state, suspend(15000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('suspend during a prompt retracts it without a cooldown', () => {
    let r = toPrompting();
    r = run(r.state, suspend(20000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('suspend during ENDING_GRACE finalizes immediately', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, suspend(150000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['sleep']);
});

test('cooldowns survive sleep by absolute timestamp — wake after expiry allows prompting', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    // resume re-baselines `holding` (addenda 3.1b), so the still-present app is re-observed
    // as a fresh acquisition; the cooldown expired by absolute time, so it prompts again.
    r = run(r.state, suspend(50000), resume(42000 + 10 * 60 * 1000 + 1));
    r = run(r.state, poll(42000 + 10 * 60 * 1000 + 2, [ZOOM]));
    assert.equal(r.state.phase, 'evaluating');
});

// ────── freeze semantics (master toggle / mode off mid-session) ──────────────────────────

test('disabling detection mid-session keeps recording but disarms auto-end', () => {
    let r = toRecording();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.disarmed, true);
    r = run(r.state, poll(15000 + 130_000, []));
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('disabling detection during ENDING_GRACE cancels grace silently and keeps recording', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, { type: 'config-changed', nowMs: 150000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
});

// ────── snapshot builder ────────────────────────────────────────────────────────────────────────

test('buildSnapshot exposes state, prompt, cooldowns, and session', () => {
    let r = toPrompting();
    let snap = buildSnapshot(r.state);
    assert.equal(snap.detectorState, 'prompting');
    assert.equal(snap.activePrompt.appName, 'Zoom');
    assert.deepEqual(snap.cooldowns, []);
    assert.equal(snap.session, undefined);

    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    snap = buildSnapshot(r.state);
    assert.equal(snap.detectorState, 'recording-auto');
    assert.equal(snap.activePrompt, undefined);
    assert.deepEqual(snap.session, {
        detectionId: r.state.session.detectionId, appId: 'zoom', appName: 'Zoom', kept: false,
    });
});

test('buildSnapshot lists cooldowns with absolute until timestamps', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    const snap = buildSnapshot(r.state);
    assert.deepEqual(snap.cooldowns, [{ appId: 'zoom', appName: 'Zoom', until: 42000 + 600000 }]);
});

// ────── R7 scan health: failed/denied polls carry no release information ──────────────────

const failedPoll = (nowMs) => ({ type: 'poll', nowMs, candidates: [], coldStart: false, scanHealth: 'failed' });
const deniedPoll = (nowMs) => ({ type: 'poll', nowMs, candidates: [], coldStart: false, scanHealth: 'denied' });

test('R7 LOAD-BEARING: a failed scan during recording-auto is never read as mic-released', () => {
    let r = toRecording();
    // Way past minSessionSec — a normal empty poll here WOULD enter grace.
    r = run(r.state, failedPoll(15000 + 300_000));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
    assert.equal(find(r.actions, 'end-recording').length, 0);
    assert.ok(r.state.session, 'session survives the failed scan');
});

test('R7: a failed scan suspends an in-flight mic-released grace instead of finalizing on stale info', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));           // real release → grace
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, failedPoll(148000));         // scan breaks mid-grace
    assert.equal(r.state.phase, 'recording-auto', 'grace suspended, recording kept');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
    // A grace-tick timer racing in after the cancel must not finalize.
    r = run(r.state, timer(145000 + 25_000, 'grace-tick'));
    assert.equal(find(r.actions, 'end-recording').length, 0);
    // Recovery with the app still absent: the state-based auto-end re-enters grace.
    r = run(r.state, poll(180000, []));
    assert.equal(r.state.phase, 'ending-grace');
    assert.deepEqual(find(r.actions, 'grace-started').map((a) => a.kind), ['mic-released']);
});

test('R7: silence grace is NOT suspended by a failed scan (it is not scan-derived)', () => {
    let r = toRecording();
    r = run(r.state, { type: 'silence-timeout', nowMs: 200000 });
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, failedPoll(201000));
    assert.equal(r.state.phase, 'ending-grace');
    assert.equal(find(r.actions, 'grace-cancelled').length, 0);
});

test('R7: three consecutive failures flip detectionHealth to cannot-detect; recovery flips back', () => {
    let r = run(boot(), failedPoll(0), failedPoll(1500));
    assert.equal(r.state.detectionHealth, 'ok', 'one or two failures are transient');
    assert.equal(find(r.actions, 'detection-health-changed').length, 0);
    r = run(r.state, failedPoll(3000));
    assert.equal(r.state.detectionHealth, 'cannot-detect');
    assert.deepEqual(find(r.actions, 'detection-health-changed'),
        [{ type: 'detection-health-changed', health: 'cannot-detect', reason: 'scan-failed' }]);
    assert.equal(buildSnapshot(r.state).detectionHealth, 'cannot-detect');
    // No duplicate action while it stays broken.
    r = run(r.state, failedPoll(4500));
    assert.equal(find(r.actions, 'detection-health-changed').length, 0);
    // Recovery: one successful scan restores health and normal tracking.
    r = run(r.state, poll(6000, [ZOOM]));
    assert.equal(r.state.detectionHealth, 'ok');
    assert.deepEqual(find(r.actions, 'detection-health-changed'),
        [{ type: 'detection-health-changed', health: 'ok' }]);
    assert.equal(r.state.phase, 'evaluating', 'recovery resumes normal candidate tracking');
    assert.ok(find(r.actions, 'arm-timer').some((a) => a.id === 'dwell'));
});

test('R7: an intervening successful scan resets the consecutive-failure count', () => {
    let r = run(boot(), failedPoll(0), failedPoll(1500), poll(3000, []), failedPoll(4500), failedPoll(6000));
    assert.equal(r.state.detectionHealth, 'ok');
});

test('R7: consent Deny flips to cannot-detect immediately (privacy toggle off)', () => {
    const r = run(boot(), deniedPoll(0));
    assert.equal(r.state.detectionHealth, 'cannot-detect');
    assert.deepEqual(find(r.actions, 'detection-health-changed'),
        [{ type: 'detection-health-changed', health: 'cannot-detect', reason: 'consent-denied' }]);
});

test('R7: failed scans do not fake acquisitions or prune state', () => {
    // Candidate armed, then the scan breaks: the candidate and holding stay frozen (no
    // retraction from a blind poll) — dwell may still resolve against last-known state.
    let r = run(boot(), poll(0, [ZOOM]), failedPoll(1500));
    assert.equal(r.state.phase, 'evaluating');
    assert.ok(r.state.holding['zoom'], 'holding is not pruned by a failed scan');
    assert.ok(r.state.candidate);
});

// ────── R9: steady-state polls are action-free (host short-circuits side effects) ─────────

test('R9: steady-state polls yield zero actions (idle, held-candidate, and recording)', () => {
    // Idle, nothing held.
    let r = run(boot(), poll(0, []), poll(1500, []), poll(3000, []));
    assert.equal(r.actions.length, 0);
    // Candidate held, dwell armed once — repeat polls with the same candidate add nothing.
    r = run(boot(), poll(0, [ZOOM]));
    r = run(r.state, poll(1500, [ZOOM]), poll(3000, [ZOOM]));
    assert.equal(r.actions.length, 0);
    // Recording with the app still holding: no actions per poll.
    let rec = toRecording();
    rec = run(rec.state, poll(20000, [ZOOM]));
    const steady = run(rec.state, poll(21500, [ZOOM]), poll(23000, [ZOOM]));
    assert.equal(steady.actions.length, 0);
});

// ────── P1 (round 3): scan-freshness gate on mic-released grace finalization ──────────────

test('grace timer fires with stale polls → no end-recording; subsequent good poll with mic still free → grace completes and finalizes', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));            // real release → grace; last good poll = 145000
    assert.equal(r.state.phase, 'ending-grace');
    // The scan wedges (latch held: NO poll of any health reaches the core). The independent
    // grace-tick setTimeout still fires at the 25 s deadline — 25 s > 3 × 1.5 s poll
    // interval, so polls are stale → must NOT finalize on stale information.
    r = run(r.state, timer(170000, 'grace-tick'));
    assert.equal(r.state.phase, 'ending-grace', 'session stays alive under stale polls');
    assert.ok(r.state.session);
    assert.equal(find(r.actions, 'end-recording').length, 0);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
    assert.ok(find(r.actions, 'arm-timer').some((a) => a.id === 'grace-tick'),
        'keeps ticking, waiting for scan truth');
    // Scan recovers: a good poll shows the mic STILL free → the next timer fire is fresh
    // and finalizes normally.
    r = run(r.state, poll(171000, []));
    assert.equal(r.state.phase, 'ending-grace', 'good poll alone does not finalize');
    r = run(r.state, timer(172000, 'grace-tick'));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['grace-timeout']);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
});

test('grace timer fires with fresh good polls → finalizes as before', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []), poll(145000 + 24_000, []));
    r = run(r.state, timer(145000 + 25_000, 'grace-tick')); // 1 s after the last good poll
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['grace-timeout']);
});

test('P1 gate resolution via scan outcome: re-acquire flap-cancels; scanFailed suspends (existing F1 path)', () => {
    // Stale-gated grace + the app RE-ACQUIRES on the recovering poll → flap-cancel, no end.
    let r = toRecording();
    r = run(r.state, poll(145000, []), timer(170000, 'grace-tick'));
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, poll(171000, [ZOOM]));
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
    // Stale-gated grace + the wedge resolves as scanFailed → grace suspended (F1), no end.
    let r2 = toRecording();
    r2 = run(r2.state, poll(145000, []), timer(170000, 'grace-tick'));
    r2 = run(r2.state, failedPoll(171000));
    assert.equal(r2.state.phase, 'recording-auto');
    assert.equal(find(r2.actions, 'end-recording').length, 0);
});

test('silence-kind grace finalization is deliberately ungated by scan freshness', () => {
    // Silence grace is not derived from scan truth — a stale-poll timer fire still finalizes.
    let r = toRecording();
    r = run(r.state, { type: 'silence-timeout', nowMs: 200000 });
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, timer(200000 + 25_000, 'grace-tick')); // last good poll was at t=0 → stale
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['grace-timeout']);
});

test('the freshness bound respects an injected pollIntervalMs', () => {
    // pollIntervalMs 10_000 → bound 30 s: a fire 25 s after the last good poll is FRESH.
    let r = run(boot({ pollIntervalMs: 10_000 }), poll(0, [ZOOM]), timer(12000, 'dwell'));
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, poll(145000, []));
    r = run(r.state, timer(170000, 'grace-tick'));
    assert.equal(r.state.phase, 'idle', '25 s staleness is within 3 × 10 s — finalizes');
});

// ────── start-credit dwell (dwell measured from LastUsedTimeStart, not observation) ───────

test('transition-observed acquisition credits the elapsed hold against the dwell', () => {
    // dwellSec 12 explicit; the app provably acquired the mic 2.5 s before the observing
    // poll (camsvc write + poll cadence) → arm 12000 - 2500 = 9500 ms, not the full 12000.
    const { actions } = run(boot({ dwellSec: 12 }),
        poll(10_000, [{ ...ZOOM, lastStartMs: 7_500 }]));
    assert.deepEqual(find(actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 9_500 }]);
});

test('hold already ≥ dwellSec at observation clamps the dwell delay to 0 (timer still armed)', () => {
    // lastStartMs = nowMs - dwellSec*1000 - 500 → elapsed exceeds the dwell → arm with 0
    // (minimal behavior change: the firing path is unchanged, it just fires immediately).
    const nowMs = 100_000;
    const r = run(boot({ dwellSec: 12 }),
        poll(nowMs, [{ ...ZOOM, lastStartMs: nowMs - 12_000 - 500 }]));
    assert.deepEqual(find(r.actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 0 }]);
    // The zero-delay timer flows through the normal dwell-fired path.
    const fired = run(r.state, timer(nowMs, 'dwell'));
    assert.equal(fired.state.phase, 'prompting');
});

test('coldStart candidates get NO start credit — full dwell even with an old lastStartMs', () => {
    // Stale Start timestamps on baseline scans are exactly the zombie danger the baseline
    // guard exists for; credit is transition-observed-only.
    const nowMs = 100_000;
    const { actions } = run(boot({ dwellSec: 12 }),
        poll(nowMs, [{ ...ZOOM, lastStartMs: nowMs - 10_000 }], true));
    assert.deepEqual(find(actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 12_000 }]);
});

test('untrustworthy elapsed holds fall back to the full dwell (future Start; >60 s on a fresh transition)', () => {
    const nowMs = 1_000_000;
    // Clock skew: Start in the future → negative elapsed → full dwell.
    let r = run(boot({ dwellSec: 12 }), poll(nowMs, [{ ...ZOOM, lastStartMs: nowMs + 5_000 }]));
    assert.deepEqual(find(r.actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 12_000 }]);
    // A leaf we supposedly just saw transition cannot have been held 5 minutes (stale
    // duplicate path / zombie Start) → full dwell, never an instant prompt.
    r = run(boot({ dwellSec: 12 }), poll(nowMs, [{ ...ZOOM, lastStartMs: nowMs - 5 * 60_000 }]));
    assert.deepEqual(find(r.actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 12_000 }]);
    // Candidates without lastStartMs (all pre-existing fixtures) get no credit.
    r = run(boot({ dwellSec: 12 }), poll(nowMs, [ZOOM]));
    assert.deepEqual(find(r.actions, 'arm-timer'), [{ type: 'arm-timer', id: 'dwell', delayMs: 12_000 }]);
});

test('eligibleCandidates threads lastStartMs through to the candidate (start-credit plumbing)', async () => {
    const { eligibleCandidates: elig } = await load('appCatalog.js');
    const nowMs = 1_000_000;
    const zoomEntry = {
        key: 'C:#apps#Zoom.exe', rawChildKey: 'NonPackaged\\C:#apps#Zoom.exe', hive: 'HKCU',
        packaged: false, exePath: 'C:\\apps\\Zoom.exe', inUse: true, lastStartMs: nowMs - 2_500,
    };
    const out = elig({ mic: [zoomEntry], webcam: [] });
    assert.equal(out.length, 1);
    assert.equal(out[0].lastStartMs, nowMs - 2_500);
    // Entries without a Start yield candidates without the field (deep-equal compatible).
    const bare = { ...zoomEntry };
    delete bare.lastStartMs;
    assert.deepEqual(elig({ mic: [bare], webcam: [] }),
        [{ appId: 'zoom', appName: 'Zoom', category: 'meeting' }]);
});
