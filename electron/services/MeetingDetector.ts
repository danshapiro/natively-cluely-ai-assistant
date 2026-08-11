// MeetingDetector — EventEmitter singleton hosting the pure detector core.
// (docs/research/meeting-detection.md §8: "Do not add logic to main.ts beyond wiring";
// detection logic lives in meeting-detection/meetingDetectorCore.ts and is unit-tested there.)
//
// Responsibilities (thin adapter only):
// - 3 s ConsentStore poll loop + cold-start scan → 'poll' events into the core
// - real setTimeout handles for the core's arm-timer/cancel-timer intents
// - prompt surface selection: the resolved config's promptSurface defaults to 'window'
//   (decision #4 — Windows toast display is unproven under the dynamic AUMID); 'toast' fires
//   native toasts only when the user explicitly selects it. T6–T9 informational toasts stay
//   best-effort native toasts regardless of the prompt surface.
// - native toasts (CalendarManager showNotification pattern: lazy require, sound: true,
//   actions render on macOS only — the launcher banner/tray/v2 window carry Windows buttons)
// - in-memory detections ledger (last 50 kept, 20 served) and ignored-at timestamps
// - meeting-detection:* broadcasts + tray refresh after every dispatch
// - settings integration through the injected host (no SettingsManager import here, so the
//   module stays loadable outside Electron)

import { EventEmitter } from 'events';
import type {
    MeetingDetectionResolvedSettings, MeetingDetectionSnapshot, MeetingPromptPayload,
    MicUsageProvider, PromptAction, RecentDetection,
} from './meeting-detection/types';
import {
    buildSnapshot, createInitialState, reduceDetector,
    type DetectorAction, type DetectorEvent, type DetectorState, type TimerId,
} from './meeting-detection/meetingDetectorCore';
import { classifyEntry, eligibleCandidates } from './meeting-detection/appCatalog';
import { createMicUsageProvider } from './meeting-detection/consentStorePoller';
import {
    countdownToastSpec, detectionToastSpec, endedToastSpec, graceToastSpec, sleepToastSpec,
    type ToastSpec,
} from './meeting-detection/toastCopy';

const POLL_INTERVAL_MS = 3000;
const LEDGER_MAX = 50;
const LEDGER_SERVED = 20;

const PROMPT_ACTIONS: PromptAction[] = [
    'start', 'not-a-meeting', 'ignore-always', 'cancel-auto', 'start-now',
    'keep-recording', 'end-now', 'undo-cooldown',
];

// Renderer-facing settings key → AppSettings key (setSetting whitelist).
const SETTING_KEYS: Record<string, string> = {
    enabled: 'meetingDetectionEnabled',
    mode: 'meetingDetectionMode',
    countdownSec: 'meetingDetectionCountdownSec',
    promptSurface: 'meetingDetectionPromptSurface',
    endGraceSec: 'meetingDetectionEndGraceSec',
    minSessionSec: 'meetingDetectionMinSessionSec',
    cooldownMin: 'meetingDetectionCooldownMin',
    dwellSec: 'meetingDetectionDwellSec',
};

export interface MeetingDetectorHost {
    isRecordingActive(): boolean;
    broadcast(channel: string, ...args: unknown[]): void;
    updateTrayMenu(): void;
    getSettings(): MeetingDetectionResolvedSettings;
    persistSetting(key: string, value: unknown): void;
}

export class MeetingDetector extends EventEmitter {
    private static instance: MeetingDetector | null = null;

    private host: MeetingDetectorHost | null = null;
    private provider: MicUsageProvider;
    private state: DetectorState | null = null;
    private timers = new Map<TimerId, NodeJS.Timeout>();
    private pollTimer: NodeJS.Timeout | null = null;
    private ledger: RecentDetection[] = [];
    private ignoredAt = new Map<string, number>();
    private loggedUnknownExes = new Set<string>();
    private activeToast: { detectionId: string | null; close: () => void } | null = null;
    private lastCountdownSecondsLeft: number | null = null;
    private suspended = false;
    // Set on system resume: the next poll is a baseline scan (stale-Start zombie guard +
    // cold-start copy) because onResume re-baselined `holding` (banner divergence D2).
    private resumeRebaselinePending = false;

    private constructor() {
        super();
        this.provider = createMicUsageProvider();
    }

    public static getInstance(): MeetingDetector {
        if (!MeetingDetector.instance) MeetingDetector.instance = new MeetingDetector();
        return MeetingDetector.instance;
    }

    public static maybeGetInstance(): MeetingDetector | null {
        return MeetingDetector.instance;
    }

    public init(host: MeetingDetectorHost): void {
        this.host = host;
        this.state = createInitialState(host.getSettings());
        // Cold-start scan (§2e) before normal polling begins.
        void this.scanAndDispatch(true).finally(() => this.startPolling());
    }

    // ── polling ─────────────────────────────────────────────────────────────

    private startPolling(): void {
        if (this.pollTimer || !this.state) return;
        if (!this.state.config.enabled) return;
        this.pollTimer = setInterval(() => { void this.scanAndDispatch(false); }, POLL_INTERVAL_MS);
    }

    private stopPolling(): void {
        if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    }

    private async scanAndDispatch(coldStart: boolean): Promise<void> {
        if (!this.state || this.suspended) return;
        // Baseline scans — boot cold start and the first poll after resume — apply the
        // stale-Start zombie guard (Task 2) and flag coldStart for the T4 "already" copy.
        const baseline = coldStart || this.resumeRebaselinePending;
        this.resumeRebaselinePending = false;
        const snap = await this.provider.scanOnce();
        // Q12 divergence (plan decision #3): unknown mic holders are debug-logged, never prompted.
        for (const e of snap.mic) {
            if (!e.inUse) continue;
            const c = classifyEntry(e);
            if (c.kind === 'unknown' && c.exeName && !this.loggedUnknownExes.has(c.exeName)) {
                this.loggedUnknownExes.add(c.exeName);
                console.log('[MeetingDetector] unknown process holding the microphone:', c.exeName);
            }
        }
        const nowMs = Date.now();
        this.dispatch({
            type: 'poll', nowMs,
            candidates: eligibleCandidates(snap, baseline ? { nowMs } : undefined),
            coldStart: baseline,
        });
    }

    // ── core dispatch + effects ─────────────────────────────────────────────

    private dispatch(event: DetectorEvent): void {
        if (!this.state || !this.host) return;
        // Pull-based recording sync: startMeeting has no re-entrancy guard, so the core must
        // always know whether ANY recording is active before poll/tick decisions. While an
        // optimistic own start is UNCONFIRMED (A10/V6), an observed active===true is forwarded
        // even though state.recordingActive is already (optimistically) true — that
        // observation IS the start confirmation; an observed false during the drain window is
        // forwarded too and deliberately ignored by the core (never an external stop).
        if (event.type === 'poll' || event.type === 'timer-fired') {
            const active = this.host.isRecordingActive();
            const awaitingConfirm = active && !!this.state.session
                && this.state.ownRecording && !this.state.session.confirmed;
            if (active !== this.state.recordingActive || awaitingConfirm) {
                this.applyReduction({ type: 'recording-changed', nowMs: event.nowMs, active });
            }
        }
        this.applyReduction(event);
    }

    private applyReduction(event: DetectorEvent): void {
        if (!this.state || !this.host) return;
        const preSessionId = this.state.session?.detectionId ?? null;
        const { state, actions } = reduceDetector(this.state, event);
        this.state = state;
        let pendingResolvedId: string | null = null;
        for (const a of actions) this.applyAction(a, preSessionId, (id) => { pendingResolvedId = id; }, () => pendingResolvedId, () => { pendingResolvedId = null; });
        this.host.broadcast('meeting-detection:changed', this.getSnapshot());
        this.host.updateTrayMenu();
    }

    private applyAction(
        a: DetectorAction,
        preSessionId: string | null,
        setResolved: (id: string) => void,
        getResolved: () => string | null,
        clearResolved: () => void,
    ): void {
        const host = this.host!;
        switch (a.type) {
            case 'arm-timer': {
                const existing = this.timers.get(a.id);
                if (existing) clearTimeout(existing);
                this.timers.set(a.id, setTimeout(() => {
                    this.timers.delete(a.id);
                    this.dispatch({ type: 'timer-fired', nowMs: Date.now(), timerId: a.id });
                }, a.delayMs));
                return;
            }
            case 'cancel-timer': {
                const t = this.timers.get(a.id);
                if (t) { clearTimeout(t); this.timers.delete(a.id); }
                return;
            }
            case 'show-prompt': {
                this.lastCountdownSecondsLeft = a.payload.countdownSeconds ?? null;
                if (this.state!.config.promptSurface === 'window') {
                    this.emit('show-prompt-window', a.payload);
                } else {
                    this.showPromptToast(a.payload);
                }
                host.broadcast('meeting-detection:prompt', a.payload);
                return;
            }
            case 'close-prompt': {
                this.closeActiveToast();
                this.emit('close-prompt-window');
                this.lastCountdownSecondsLeft = null;
                setResolved(a.detectionId);
                return;
            }
            case 'countdown-tick': {
                this.lastCountdownSecondsLeft = a.secondsLeft;
                host.broadcast('meeting-detection:tick', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                host.updateTrayMenu(); // §3.3 item 3 shows the live count
                return;
            }
            case 'start-recording': {
                if (host.isRecordingActive()) {
                    // §2f strict no-op: a manual/calendar recording won the race. Reachable
                    // because dispatch() only pull-syncs on poll/timer-fired — a user-response
                    // 'start' can arrive while state.recordingActive is stale (≤3 s window).
                    // Dropping the start is NOT enough: the core just armed an optimistic
                    // (unconfirmed) session, and the next poll's awaitingConfirm sync would
                    // CONFIRM it against the user's recording — grace could then endMeeting()
                    // a recording we never started. Feed back the same rollback as a
                    // startMeeting rejection. queueMicrotask: applyAction runs inside
                    // applyReduction's action loop — never dispatch re-entrantly — and the
                    // microtask drains before any timer/poll can observe the stale session.
                    console.warn('[MeetingDetector] start suppressed — a recording is already active.');
                    queueMicrotask(() => this.handleStartFailed('recording-already-active'));
                    return;
                }
                this.emit('start-meeting-requested', { detectedApp: a.appName });
                return;
            }
            case 'end-recording': {
                this.emit('end-meeting-requested');
                return;
            }
            case 'grace-started': {
                this.closeActiveToast();
                this.showGraceToast(a.kind, a.appName, a.secondsLeft, a.detectionId);
                host.broadcast('meeting-detection:grace', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                return;
            }
            case 'grace-tick': {
                host.broadcast('meeting-detection:grace', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                return;
            }
            case 'grace-cancelled': {
                this.closeActiveToast();
                return;
            }
            case 'show-toast': {
                const spec = a.toast === 'T9' ? sleepToastSpec() : endedToastSpec(a.appName, a.durationMs ?? 0);
                this.showNotification(spec, {
                    onAction: () => this.emit('open-requested'),
                    onClick: () => this.emit('open-requested'),
                });
                return;
            }
            case 'record-outcome': {
                this.ledger.unshift({ at: a.at, appId: a.appId, appName: a.appName, outcome: a.outcome });
                if (this.ledger.length > LEDGER_MAX) this.ledger.length = LEDGER_MAX;
                const resolvedId = getResolved();
                if (resolvedId) {
                    host.broadcast('meeting-detection:resolved', { detectionId: resolvedId, outcome: a.outcome });
                    clearResolved();
                } else if ((a.outcome === 'ended' || a.outcome === 'kept-recording') && preSessionId) {
                    host.broadcast('meeting-detection:resolved', { detectionId: preSessionId, outcome: a.outcome });
                }
                return;
            }
            case 'ignore-app': {
                const current = this.state!.config.ignoredApps.filter((id) => id !== a.appId);
                const next = [...current, a.appId].slice(-50);
                this.ignoredAt.set(a.appId, Date.now());
                host.persistSetting('meetingDetectionIgnoredApps', next);
                this.refreshConfig();
                return;
            }
        }
    }

    // ── toasts (CalendarManager.showNotification pattern) ──────────────────

    private showNotification(spec: ToastSpec, handlers: { onAction?: (index: number) => void; onClick?: () => void }): { close: () => void } {
        try {
            const { Notification } = require('electron');
            const notif = new Notification({
                title: spec.title,
                body: spec.body,
                actions: spec.buttons.map((text: string) => ({ type: 'button' as const, text })),
                sound: true,
            });
            notif.on('action', (_event: unknown, index: number) => handlers.onAction?.(index));
            notif.on('click', () => handlers.onClick?.());
            notif.show();
            return { close: () => { try { notif.close(); } catch { /* already gone */ } } };
        } catch (err) {
            console.warn('[MeetingDetector] Notification unavailable:', err);
            return { close: () => {} };
        }
    }

    private showPromptToast(payload: MeetingPromptPayload): void {
        this.closeActiveToast();
        const spec = payload.mode === 'auto'
            ? countdownToastSpec(payload.appName, payload.countdownSeconds ?? 10)
            : detectionToastSpec(payload.category, payload.appName, payload.coldStart === true);
        const primary: PromptAction = payload.mode === 'auto' ? 'start-now' : 'start';
        const secondary: PromptAction = payload.mode === 'auto' ? 'cancel-auto' : 'not-a-meeting';
        const handle = this.showNotification(spec, {
            onAction: (index) => this.respond({ detectionId: payload.detectionId, action: index === 0 ? primary : secondary }),
            // Toast body click (§2a.4): open the launcher; the decision stays pending.
            onClick: () => this.emit('open-requested'),
        });
        this.activeToast = { detectionId: payload.detectionId, close: handle.close };
    }

    private showGraceToast(kind: 'mic-released' | 'silence', appName: string, graceSec: number, detectionId: string): void {
        const spec = graceToastSpec(kind, appName, graceSec);
        const handle = this.showNotification(spec, {
            onAction: (index) => this.respond({ detectionId, action: index === 0 ? 'keep-recording' : 'end-now' }),
            onClick: () => this.emit('open-requested'),
        });
        this.activeToast = { detectionId, close: handle.close };
    }

    private closeActiveToast(): void {
        this.activeToast?.close();
        this.activeToast = null;
    }

    // ── public API (IPC + tray + power) ─────────────────────────────────────

    public respond(payload: { detectionId?: string; appId?: string; action: string }): void {
        const action = PROMPT_ACTIONS.find((a) => a === payload.action);
        if (!action) throw new Error(`[MeetingDetector] invalid action: ${payload.action}`);
        this.dispatch({
            type: 'user-response', nowMs: Date.now(), action,
            detectionId: payload.detectionId, appId: payload.appId,
        });
    }

    public getSnapshot(): MeetingDetectionSnapshot {
        return this.state ? buildSnapshot(this.state) : { detectorState: 'idle', cooldowns: [] };
    }

    public getRecentDetections(): RecentDetection[] {
        return this.ledger.slice(0, LEDGER_SERVED);
    }

    public clearRecentDetections(): void {
        this.ledger = [];
        this.host?.broadcast('meeting-detection:settings-changed', this.getSettingsForRenderer());
    }

    public removeIgnoredApp(appId: string): void {
        const next = (this.state?.config.ignoredApps ?? []).filter((id) => id !== appId);
        this.host?.persistSetting('meetingDetectionIgnoredApps', next);
        this.ignoredAt.delete(appId);
        // §2d.5: removal re-enables prompting immediately; any active cooldown is cleared.
        this.dispatch({ type: 'user-response', nowMs: Date.now(), action: 'undo-cooldown', appId });
        this.refreshConfig();
    }

    public getSettingsForRenderer(): {
        settings: MeetingDetectionResolvedSettings;
        ignoredApps: Array<{ appId: string; appName: string; ignoredAt?: number }>;
    } {
        const settings = this.host ? this.host.getSettings() : (this.state?.config as MeetingDetectionResolvedSettings);
        const nameOf = (appId: string): string => {
            const row = this.ledger.find((l) => l.appId === appId);
            if (row) return row.appName;
            return appId.charAt(0).toUpperCase() + appId.slice(1);
        };
        return {
            settings,
            ignoredApps: settings.ignoredApps.map((appId) => ({
                appId, appName: nameOf(appId), ignoredAt: this.ignoredAt.get(appId),
            })),
        };
    }

    // Tray insertions (design doc §3.3) — implement §3.3's full strings, not §5's abbreviations.
    public getTrayMenuItems(): Array<Record<string, unknown>> {
        if (!this.state) return [];
        const cfg = this.state.config;
        const snap = this.getSnapshot();
        const items: Array<Record<string, unknown>> = [];

        // 1. Status item (disabled).
        const modeLabel = cfg.mode === 'auto' ? 'Start automatically' : cfg.mode === 'off' ? 'Off' : 'Ask me';
        items.push({
            label: snap.detectorState === 'recording-auto' && snap.session
                ? `Recording · ${snap.session.appName}`
                : `Meeting detection · ${modeLabel}`,
            enabled: false,
        });

        // 2–4. Pending items, one per live phase — removed silently on resolve (§7 "no zombie
        // entries": updateTrayMenu() re-runs after every dispatch).
        const p = snap.activePrompt;
        if (p && snap.detectorState === 'prompting') {
            items.push({
                label: `${p.appName} detected — Start meeting`,
                click: () => this.respond({ detectionId: p.detectionId, action: 'start' }),
            });
        }
        if (p && snap.detectorState === 'countdown') {
            const n = this.lastCountdownSecondsLeft ?? p.countdownSeconds ?? 0;
            items.push({
                label: `${p.appName} · recording in ${n} s — Cancel`,
                click: () => this.respond({ detectionId: p.detectionId, action: 'cancel-auto' }),
            });
        }
        if (snap.detectorState === 'ending-grace' && snap.session) {
            const sessionId = snap.session.detectionId;
            items.push({
                label: `${snap.session.appName} ended — Keep recording`,
                click: () => this.respond({ detectionId: sessionId, action: 'keep-recording' }),
            });
        }

        // 5. Pause/Resume — flips the master toggle only (§3.3: without touching mode/durations).
        items.push({
            label: cfg.enabled ? 'Pause detection' : 'Resume detection',
            click: () => this.setSetting('enabled', !cfg.enabled),
        });
        return items;
    }

    public setSetting(key: string, value: unknown): void {
        const settingsKey = SETTING_KEYS[key];
        if (!settingsKey) throw new Error(`[MeetingDetector] unknown setting: ${key}`);
        this.host?.persistSetting(settingsKey, value);
        this.refreshConfig();
    }

    public refreshConfig(): void {
        if (!this.host || !this.state) return;
        const config = this.host.getSettings();
        this.applyReduction({ type: 'config-changed', nowMs: Date.now(), config });
        if (config.enabled && !this.suspended) this.startPolling(); else this.stopPolling();
        this.host.broadcast('meeting-detection:settings-changed', this.getSettingsForRenderer());
        this.host.updateTrayMenu();
    }

    public handleSuspend(): void {
        this.suspended = true;
        this.stopPolling();
        this.dispatch({ type: 'system-suspend', nowMs: Date.now() });
    }

    public handleResume(): void {
        this.suspended = false;
        this.dispatch({ type: 'system-resume', nowMs: Date.now() }); // onResume re-baselines `holding`
        this.resumeRebaselinePending = true; // next poll = baseline scan (zombie guard + coldStart copy)
        if (this.state?.config.enabled) this.startPolling();
    }

    // A10/V6: main wiring calls this from startMeeting's .catch — rolls the optimistic
    // session back (ledger 'start-failed', no cooldown).
    public handleStartFailed(reason?: string): void {
        this.dispatch({ type: 'start-failed', nowMs: Date.now(), reason });
    }
}
