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
    MeetingDetectionDiagnosticLeaf, MeetingDetectionDiagnostics,
    MeetingDetectionResolvedSettings, MeetingDetectionSnapshot, MeetingPromptPayload,
    MicUsageProvider, PromptAction, RecentDetection, UsageSnapshot,
} from './meeting-detection/types';
import {
    buildSnapshot, createInitialState, reduceDetector,
    type DetectorAction, type DetectorEvent, type DetectorState, type ScanHealth, type TimerId,
} from './meeting-detection/meetingDetectorCore';
import { classifyEntry, eligibleCandidates, type CatalogConfig } from './meeting-detection/appCatalog';
import { createMicUsageProvider, MIC_ROOT, MIC_ROOT_HKLM, WEBCAM_ROOT, WEBCAM_ROOT_HKLM } from './meeting-detection/consentStorePoller';
import { resolveTeamsPfn } from './meeting-detection/teamsPfnResolver';
import {
    createLivenessTracking, dropDeadEntries, exesNeedingLivenessCheck, inUseNonPackagedExes,
    recordChecks, trackInUse, type LivenessTracking,
} from './meeting-detection/livenessGuard';
import {
    activeQuarantines, claimantKey, createChurnState, dropQuarantinedEntries, inUseClaimants,
    isQuarantined, recordTransitions, transitionsBetween, type ChurnState,
} from './meeting-detection/churnQuarantine';
import {
    countdownToastSpec, detectionToastSpec, endedToastSpec, graceToastSpec, sleepToastSpec,
    type ToastSpec,
} from './meeting-detection/toastCopy';

// 1.5 s (compliance fix R6): camsvc's own write latency measured live on this machine is
// Start +1.45 s / Stop ≤ ~1 s (addenda §3.1g — first published numbers); a 750 ms–2 s poll
// matches the OS's write latency, so 3 s was leaving detection latency on the table. The
// R9 short-circuit in applyReduction keeps no-change ticks side-effect-free.
// Exported (review round 4, P2-1) so tests can pin that this exact cadence is injected into
// the core config's pollIntervalMs (the mic-released grace freshness gate depends on it).
export const POLL_INTERVAL_MS = 1500;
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
    // Set at init and on system resume: the NEXT SUCCESSFUL scan is a baseline scan
    // (stale-Start zombie guard + cold-start copy). Cleared only on scan success — a failed
    // scan must not consume the baseline (R7).
    private baselineScanPending = false;
    // Baseline generation counter (review round 4, P2-2): handleResume increments it; a scan
    // captures the generation at start and may clear the flag only if no NEW baseline request
    // arrived mid-flight. Covers the residual straddle where a scan that STARTED as baseline
    // spans suspend→resume (10+ s in-flight is possible via awaited tasklist checks) and
    // would otherwise consume the fresh resume's flag with pre-suspend data.
    private baselineGen = 0;
    // R2: runtime-resolved new-Teams PFN (null until/unless resolution succeeds).
    private teamsPfn: string | null = null;
    // R3: liveness continuity tracking + adapter cache of alive-results.
    private liveness: LivenessTracking = createLivenessTracking();
    private lastAliveResult = new Map<string, boolean>();
    private livenessDrops = new Map<string, number>(); // exe basename → last drop time (diagnostics)
    // R4: churn quarantine state + previous poll's in-use claimant set.
    private churn: ChurnState = createChurnState();
    private prevInUseClaimants: string[] | null = null;
    // R7: last scan error surfaced by diagnostics.
    private lastScanError: string | null = null;
    // R9 short-circuit: last snapshot broadcast to the renderer/tray.
    private lastBroadcastSnapshotJson: string | null = null;
    // Reentrancy latch: at most one scanAndDispatch in flight (the 1.5 s tick can overtake
    // a scan slowed by awaited tasklist checks; overlap would dispatch out of order and
    // fake churn transitions).
    private scanInFlight = false;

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
        // pollIntervalMs is injected into the core config (review round 4, P2-1): the core's
        // mic-released grace freshness gate must run on the REAL host cadence, not a
        // coincidentally-equal fallback constant.
        this.state = createInitialState({ ...host.getSettings(), pollIntervalMs: POLL_INTERVAL_MS });
        // R2: resolve the new-Teams PFN in the background — cached, never blocks startup,
        // graceful fallback to the catalog's 'msteams' substring match on failure/timeout.
        if (process.platform === 'win32') {
            void resolveTeamsPfn().then((pfn) => { this.teamsPfn = pfn; });
        }
        // Cold-start scan (§2e) before normal polling begins. The baseline flag is consumed
        // by the first SUCCESSFUL scan (R7: a failed scan must not eat the zombie guard).
        this.baselineScanPending = true;
        void this.scanAndDispatch().finally(() => this.startPolling());
    }

    // ── polling ─────────────────────────────────────────────────────────────

    private startPolling(): void {
        if (this.pollTimer || !this.state) return;
        if (!this.state.config.enabled) return;
        this.pollTimer = setInterval(() => { void this.scanAndDispatch(); }, POLL_INTERVAL_MS);
    }

    private stopPolling(): void {
        if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    }

    private catalogConfig(): CatalogConfig | undefined {
        return this.teamsPfn ? { teamsPfn: this.teamsPfn } : undefined;
    }

    private async scanAndDispatch(): Promise<void> {
        // Reentrancy latch (review P2): the 1.5 s tick can overtake a scan slowed by the
        // awaited tasklist checks (10 s timeout each) — overlapping scans would dispatch
        // out of order and fake churn transitions in the prevInUseClaimants diff. One scan
        // at a time; an overtaken tick is simply skipped (the next tick rescans).
        if (this.scanInFlight) return;
        this.scanInFlight = true;
        try {
            await this.scanAndDispatchInner();
        } finally {
            this.scanInFlight = false;
        }
    }

    private async scanAndDispatchInner(): Promise<void> {
        if (!this.state || this.suspended) return;
        // Baseline scans — boot cold start and the first poll after resume — apply the
        // stale-Start zombie guard (Task 2) and flag coldStart for the T4 "already" copy.
        const baseline = this.baselineScanPending;
        // Review round 4, P2-2: capture the baseline generation at scan start — if
        // handleResume fires mid-await (new generation), this scan's data predates the
        // resume and must not consume the fresh flag.
        const baselineGenAtStart = this.baselineGen;
        const raw = await this.provider.scanOnce();

        // R7 three-outcome rule: a failed scan or a denied privacy toggle carries NO release
        // information — dispatch the health signal and nothing else. The baseline flag is
        // NOT consumed: the next successful scan is still the baseline.
        if (raw.scanFailed || raw.consentDenied) {
            this.lastScanError = raw.scanError ?? null;
            const scanHealth: ScanHealth = raw.consentDenied ? 'denied' : 'failed';
            this.dispatch({ type: 'poll', nowMs: Date.now(), candidates: [], coldStart: baseline, scanHealth });
            return;
        }
        this.lastScanError = null;
        // Review round 3 P2 + round 4 P2-2: only a scan that STARTED as baseline consumes
        // the flag, and only if no NEW baseline request (handleResume incrementing
        // baselineGen) arrived while it was in flight. Both straddle shapes are covered:
        // - started NON-baseline, flag set mid-await → `baseline` is false → flag survives;
        // - started AS baseline, suspend→resume mid-await → generation moved on → this
        //   scan's pre-suspend data must not consume the fresh resume's flag.
        if (baseline && this.baselineGen === baselineGenAtStart) this.baselineScanPending = false;
        const nowMs = Date.now();

        // R3 asymmetric staleness guard (adapter half — decisions are pure, livenessGuard.ts):
        // baseline in-use or >30 min continuously in-use NonPackaged claimants get a process
        // liveness check (≤1/exe/60 s); dead process → zombie leaf → treated as released.
        const rawInUseExes = inUseNonPackagedExes(raw);
        // Review P1 (fail-open): a cached "dead" verdict is only valid for the CONTINUOUS
        // in-use run it was observed in. When an exe leaves the raw in-use set (continuity
        // break — e.g. the relaunched app did a brief acquire/release), the stale verdict is
        // pruned; a later real acquisition is transition-observed, not suspicious, and must
        // never be dropped on the old verdict. Also prunes livenessDrops so the R8 diagnose
        // reason cannot outlive recovery.
        {
            const present = new Set(rawInUseExes);
            for (const exe of [...this.lastAliveResult.keys()]) {
                if (!present.has(exe)) this.lastAliveResult.delete(exe);
            }
            for (const exe of [...this.livenessDrops.keys()]) {
                if (!present.has(exe)) this.livenessDrops.delete(exe);
            }
        }
        this.liveness = trackInUse(this.liveness, rawInUseExes, nowMs, baseline);
        const toCheck = exesNeedingLivenessCheck(this.liveness, nowMs);
        if (toCheck.length > 0) {
            this.liveness = recordChecks(this.liveness, toCheck, nowMs);
            const results = await this.checkProcessesAlive(toCheck);
            for (const [exe, alive] of results) {
                this.lastAliveResult.set(exe, alive);
                // A live check finding the process running clears the drop record (review
                // P2: diagnose must not keep reporting 'liveness-dropped' after recovery).
                if (alive) this.livenessDrops.delete(exe);
            }
        }
        const dead = new Set([...this.lastAliveResult].filter(([, alive]) => !alive).map(([exe]) => exe));
        const { snapshot: lively, dropped } = dropDeadEntries(raw, dead);
        for (const exe of dropped) {
            if (!this.livenessDrops.has(exe)) {
                console.log('[MeetingDetector] dropping zombie ConsentStore leaf (process not running):', exe);
            }
            this.livenessDrops.set(exe, nowMs);
        }

        // R4 churn quarantine (pure, churnQuarantine.ts): claimants flapping >6 transitions
        // per rolling 60 s are excluded from eligibility for 10 min. Transitions are diffed
        // on the RAW registry view so the churn itself is what gets measured.
        const currClaimants = inUseClaimants(raw);
        if (this.prevInUseClaimants !== null) {
            this.churn = recordTransitions(this.churn, transitionsBetween(this.prevInUseClaimants, currClaimants), nowMs);
        }
        this.prevInUseClaimants = currClaimants;
        // Review P2: quarantine governs candidate selection ONLY. Dropping the ACTIVE
        // SESSION's own claimant would erase it from `present` and synthesize a mic release
        // (grace → auto-end). Exempt every in-use claimant that classifies as the session's
        // app so release/flap-cancel detection keeps seeing the truth.
        let exemptClaimants: Set<string> | undefined;
        const sessionAppId = this.state.session?.appId;
        if (sessionAppId) {
            exemptClaimants = new Set();
            for (const e of [...lively.mic, ...lively.webcam]) {
                if (!e.inUse) continue;
                const c = classifyEntry(e, this.catalogConfig());
                if (c.kind === 'known' && c.appId === sessionAppId) exemptClaimants.add(claimantKey(e));
            }
        }
        const snap = dropQuarantinedEntries(lively, this.churn, nowMs, exemptClaimants);

        // Q12 divergence (plan decision #3): unknown mic holders are debug-logged, never prompted.
        for (const e of snap.mic) {
            if (!e.inUse) continue;
            const c = classifyEntry(e, this.catalogConfig());
            if (c.kind === 'unknown' && c.exeName && !this.loggedUnknownExes.has(c.exeName)) {
                this.loggedUnknownExes.add(c.exeName);
                console.log('[MeetingDetector] unknown process holding the microphone:', c.exeName);
            }
        }
        this.dispatch({
            type: 'poll', nowMs,
            candidates: eligibleCandidates(snap, baseline ? { nowMs } : undefined, this.catalogConfig()),
            coldStart: baseline,
        });
    }

    // R3 adapter: `tasklist /FI "IMAGENAME eq <exe>"` per exe. A check failure counts as
    // ALIVE — dropping a leaf on tooling failure would fake a mic release (R7 posture).
    private async checkProcessesAlive(exes: string[]): Promise<Map<string, boolean>> {
        const { execFile } = require('child_process') as typeof import('child_process');
        const check = (exe: string): Promise<[string, boolean]> =>
            new Promise((resolve) => {
                execFile(
                    'tasklist.exe',
                    ['/FI', `IMAGENAME eq ${exe}`, '/FO', 'CSV', '/NH'],
                    { windowsHide: true, maxBuffer: 1024 * 1024, timeout: 10_000 },
                    (err, stdout) => {
                        if (err) return resolve([exe, true]); // fail open
                        resolve([exe, String(stdout).toLowerCase().includes(exe.toLowerCase())]);
                    },
                );
            });
        return new Map(await Promise.all(exes.map(check)));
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
        // R9 short-circuit: a steady-state poll tick that produced no actions and no material
        // snapshot change causes NO side effects — no renderer broadcast, no tray rebuild
        // (load-bearing at the 1.5 s poll rate).
        const snapshot = this.getSnapshot();
        const snapshotJson = JSON.stringify(snapshot);
        if (actions.length === 0 && snapshotJson === this.lastBroadcastSnapshotJson) return;
        this.lastBroadcastSnapshotJson = snapshotJson;
        this.host.broadcast('meeting-detection:changed', snapshot);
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
            case 'detection-health-changed': {
                // R7: surfaced via the tray status line + settings hint (broadcast/tray refresh
                // follow in applyReduction because actions were produced).
                if (a.health === 'cannot-detect') {
                    console.warn('[MeetingDetector] detection unavailable:', a.reason,
                        this.lastScanError ? `(${this.lastScanError})` : '');
                    this.emit('scan-failed', { reason: a.reason });
                } else {
                    console.log('[MeetingDetector] detection recovered');
                    this.emit('scan-recovered');
                }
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
        return this.state ? buildSnapshot(this.state) : { detectorState: 'idle', detectionHealth: 'ok', cooldowns: [] };
    }

    public getRecentDetections(): RecentDetection[] {
        return this.ledger.slice(0, LEDGER_SERVED);
    }

    // R8 diagnostic surface (addenda 3.1d: "a user-invoked 'why do you think the mic is in
    // use?' listing every leaf ... is a product requirement"). One fresh 4-root scan; EVERY
    // leaf (not just in-use) with hive/path/claimant/classification/timestamps and the
    // exclusion reason. ON-DEMAND ONLY — never logged, never persisted (app-name privacy).
    public async getDiagnosticSnapshot(): Promise<MeetingDetectionDiagnostics> {
        const nowMs = Date.now();
        const scan: UsageSnapshot = this.provider.scanAllLeaves
            ? await this.provider.scanAllLeaves()
            : await this.provider.scanOnce();
        const health = this.state?.detectionHealth ?? 'ok';
        const quarantined = activeQuarantines(this.churn, nowMs);
        const diagnostics: MeetingDetectionDiagnostics = {
            at: nowMs,
            detectionHealth: scan.scanFailed || scan.consentDenied ? 'cannot-detect' : health,
            quarantined,
            leaves: [],
        };
        if (scan.scanFailed) diagnostics.scanFailed = true;
        if (scan.consentDenied) diagnostics.consentDenied = true;
        const lastError = scan.scanError ?? this.lastScanError;
        if (lastError) diagnostics.lastScanError = lastError;

        const cfg = this.state?.config;
        const rootOf = (capability: 'microphone' | 'webcam', hive: 'HKCU' | 'HKLM'): string =>
            capability === 'microphone'
                ? (hive === 'HKCU' ? MIC_ROOT : MIC_ROOT_HKLM)
                : (hive === 'HKCU' ? WEBCAM_ROOT : WEBCAM_ROOT_HKLM);
        // Second-signal check: which known appIds hold the webcam right now.
        const webcamApps = new Set<string>();
        for (const e of scan.webcam) {
            if (!e.inUse) continue;
            const c = classifyEntry(e, this.catalogConfig());
            if (c.kind === 'known') webcamApps.add(c.appId);
        }
        const iso = (ms?: number): string | undefined =>
            ms === undefined ? undefined : new Date(ms).toISOString();

        for (const capability of ['microphone', 'webcam'] as const) {
            for (const e of (capability === 'microphone' ? scan.mic : scan.webcam)) {
                const c = classifyEntry(e, this.catalogConfig());
                const leaf: MeetingDetectionDiagnosticLeaf = {
                    capability,
                    hive: e.hive,
                    keyPath: `${rootOf(capability, e.hive)}\\${e.rawChildKey}`,
                    claimant: e.packaged ? e.key : (e.exePath ?? e.key),
                    packaged: e.packaged,
                    classification: c.kind,
                    inUse: e.inUse,
                    lastStartMs: e.lastStartMs,
                    lastStartIso: iso(e.lastStartMs),
                    lastStopMs: e.lastStopMs,
                    lastStopIso: iso(e.lastStopMs),
                };
                if (c.kind === 'known') {
                    leaf.appId = c.appId;
                    leaf.appName = c.appName;
                    leaf.category = c.category;
                }
                if (e.inUse) {
                    const key = claimantKey(e);
                    if (c.kind === 'denied') leaf.suppressReason = 'denied';
                    else if (c.kind === 'unknown') leaf.suppressReason = 'unknown';
                    else if (this.livenessDrops.has(key)) leaf.suppressReason = 'liveness-dropped';
                    else if (isQuarantined(this.churn, key, nowMs)) leaf.suppressReason = 'quarantined';
                    else if (cfg?.ignoredApps.includes(c.appId)) leaf.suppressReason = 'ignored';
                    else if (this.state?.cooldowns[c.appId] && this.state.cooldowns[c.appId].untilMs > nowMs) leaf.suppressReason = 'cooldown';
                    else if (capability === 'microphone' && c.requiresSecondSignal && !webcamApps.has(c.appId)) leaf.suppressReason = 'second-signal-missing';
                }
                diagnostics.leaves.push(leaf);
            }
        }
        return diagnostics;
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

        // 1. Status item (disabled). R7: a live session outranks the unavailable line; blind
        // detection outranks the mode label.
        const modeLabel = cfg.mode === 'auto' ? 'Start automatically' : cfg.mode === 'off' ? 'Off' : 'Ask me';
        items.push({
            label: snap.detectorState === 'recording-auto' && snap.session
                ? `Recording · ${snap.session.appName}`
                : snap.detectionHealth === 'cannot-detect'
                    ? 'Meeting detection · unavailable'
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
        // pollIntervalMs injection (review round 4, P2-1) — same spread as init, so a
        // settings change never drops the cadence from the core config.
        const config = { ...this.host.getSettings(), pollIntervalMs: POLL_INTERVAL_MS };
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
        // New baseline generation (review round 4, P2-2): a scan already in flight — even one
        // that itself started as baseline — must not consume this fresh request.
        this.baselineGen += 1;
        this.baselineScanPending = true; // next SUCCESSFUL poll = baseline scan (zombie guard + coldStart copy)
        if (this.state?.config.enabled) this.startPolling();
    }

    // A10/V6: main wiring calls this from startMeeting's .catch — rolls the optimistic
    // session back (ledger 'start-failed', no cooldown).
    public handleStartFailed(reason?: string): void {
        this.dispatch({ type: 'start-failed', nowMs: Date.now(), reason });
    }
}
