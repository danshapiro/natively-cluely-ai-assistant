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
