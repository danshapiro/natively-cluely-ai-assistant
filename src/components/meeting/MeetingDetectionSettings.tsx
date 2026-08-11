import { useEffect, useState } from 'react';
import type {
    MeetingDetectionDiagnosticLeaf, MeetingDetectionDiagnostics, MeetingDetectionOutcome,
    MeetingDetectionSettingsPayload, MeetingRecentDetection,
} from '../../types/electron';

// Settings → "Meeting detection" (design doc §3.7 rows 1–6, plus the Advanced group from the
// expanded-settings requirement). Follows the SettingsOverlay idioms: per-setting local state,
// optimistic set + fire-and-forget IPC, optional-chained calls. Values are clamped again in the
// main process — the renderer is not a trust boundary.

const OUTCOME_LABELS: Record<MeetingDetectionOutcome, string> = {
    recorded: 'Recorded',
    declined: 'Declined',
    expired: 'Expired',
    cancelled: 'Cancelled',
    'suppressed-cooldown': 'Muted (cooldown)',
    'suppressed-ignored': 'Ignored',
    'suppressed-recording': 'Suppressed (recording)',
    'kept-recording': 'Kept recording',
    ended: 'Ended',
    'start-failed': 'Start failed',
};

const COUNTDOWN_OPTIONS = [5, 10, 15, 30] as const;

const fmtTime = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDate = (ms: number) =>
    new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });

export default function MeetingDetectionSettings() {
    const [data, setData] = useState<MeetingDetectionSettingsPayload | null>(null);
    const [recent, setRecent] = useState<MeetingRecentDetection[]>([]);
    const [health, setHealth] = useState<'ok' | 'cannot-detect'>('ok');
    const [diagText, setDiagText] = useState<string | null>(null);
    const [diagBusy, setDiagBusy] = useState(false);

    const refresh = () => {
        window.electronAPI?.getMeetingDetectionSettings?.().then(setData).catch(() => { });
        window.electronAPI?.getMeetingDetectionRecent?.().then(setRecent).catch(() => { });
        window.electronAPI?.getMeetingDetectionState?.()
            .then((s) => setHealth(s.detectionHealth ?? 'ok')).catch(() => { });
    };

    useEffect(() => {
        const unsubSettings = window.electronAPI?.onMeetingDetectionSettingsChanged?.(setData);
        const unsubChanged = window.electronAPI?.onMeetingDetectionChanged?.((snapshot) => {
            setHealth(snapshot.detectionHealth ?? 'ok');
            window.electronAPI?.getMeetingDetectionRecent?.().then(setRecent).catch(() => { });
        });
        refresh();
        return () => {
            unsubSettings?.();
            unsubChanged?.();
        };
    }, []);

    const runDiagnose = () => {
        setDiagBusy(true);
        window.electronAPI?.diagnoseMeetingDetection?.()
            .then((d) => setDiagText(formatDiagnostics(d)))
            .catch(() => setDiagText('Diagnostics failed.'))
            .finally(() => setDiagBusy(false));
    };

    if (!data) return null;
    const s = data.settings;

    const set = (key: string, value: unknown) => {
        // Optimistic local update; authoritative state arrives via settings-changed.
        setData((prev) => prev ? { ...prev, settings: { ...prev.settings, [key]: value } } : prev);
        void window.electronAPI?.setMeetingDetectionSetting?.(key, value);
    };

    const disabled = !s.enabled;
    const dim = disabled ? 'opacity-40 pointer-events-none' : '';

    return (
        <div className="mt-6">
            <h3 className="mb-1 text-lg font-bold text-text-primary">Meeting detection</h3>
            <p className="mb-2 text-xs text-text-secondary">
                Detect meeting apps using the microphone and offer to record
            </p>
            {health === 'cannot-detect' && (
                <p className="mb-2 rounded-lg border border-border-subtle bg-bg-card px-3 py-2 text-xs text-text-secondary">
                    Meeting detection is currently unavailable. Windows is not reporting microphone
                    usage — check that microphone access is allowed in Windows Settings &gt; Privacy
                    &amp; security &gt; Microphone, then use Diagnose below.
                </p>
            )}
            <div className="rounded-xl border border-border-subtle bg-bg-card divide-y divide-border-subtle/40">

                {/* Row 1 — master toggle */}
                <div className="flex items-center justify-between px-4 py-3">
                    <div>
                        <h4 className="text-sm font-bold text-text-primary">Detect meeting apps using the microphone</h4>
                        <p className="mt-0.5 text-xs text-text-secondary">Off freezes every detection state</p>
                    </div>
                    <div
                        role="switch"
                        aria-checked={s.enabled}
                        aria-label="Detect meeting apps using the microphone"
                        onClick={() => set('enabled', !s.enabled)}
                        className={`relative h-6 w-11 cursor-pointer rounded-full transition-colors ${s.enabled ? 'bg-accent-primary' : 'border border-border-muted bg-bg-toggle-switch'}`}
                    >
                        <div className={`absolute left-1 top-1 h-4 w-4 rounded-full bg-white transition-transform ${s.enabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </div>
                </div>

                {/* Row 2 — mode radio */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">When a meeting is detected</h4>
                    {([
                        ['off', 'Off — never prompt'],
                        ['ask', 'Ask me — show a prompt'],
                        ['auto', 'Start automatically — record after a countdown'],
                    ] as const).map(([value, label]) => (
                        <label key={value} className="mb-1 flex cursor-pointer items-center gap-2 text-[13px] text-text-primary">
                            <input
                                type="radio"
                                name="meeting-detection-mode"
                                checked={s.mode === value}
                                onChange={() => set('mode', value)}
                            />
                            {label}
                        </label>
                    ))}
                    {/* Row 3 — countdown length, enabled only in auto mode */}
                    <div className={`mt-2 flex items-center gap-2 ${s.mode !== 'auto' ? 'opacity-40 pointer-events-none' : ''}`}>
                        <span className="text-[13px] text-text-secondary">Countdown length</span>
                        {COUNTDOWN_OPTIONS.map((sec) => (
                            <button
                                key={sec}
                                type="button"
                                onClick={() => set('countdownSec', sec)}
                                className={`rounded-full px-2.5 py-0.5 text-[12px] ${s.countdownSec === sec ? 'bg-accent-primary text-white' : 'border border-border-subtle text-text-secondary'}`}
                            >
                                {sec} s
                            </button>
                        ))}
                    </div>
                </div>

                {/* Row 4 — prompt surface */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Prompt surface</h4>
                    <div className="flex gap-2">
                        {([['toast', 'Notification'], ['window', 'Floating window']] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                onClick={() => set('promptSurface', value)}
                                className={`rounded-full px-3 py-1 text-[12px] ${s.promptSurface === value ? 'bg-accent-primary text-white' : 'border border-border-subtle text-text-secondary'}`}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                    <p className="mt-1.5 text-xs text-text-secondary">
                        Use the floating window if prompts never appear during presentations.
                    </p>
                </div>

                {/* Row 5 — ignored apps */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Ignored apps</h4>
                    {data.ignoredApps.length === 0 && (
                        <p className="text-xs text-text-secondary">No ignored apps.</p>
                    )}
                    {data.ignoredApps.map((app) => (
                        <div key={app.appId} className="flex items-center justify-between py-1">
                            <span className="text-[13px] text-text-primary">
                                {app.appName}{app.ignoredAt ? ` · ignored on ${fmtDate(app.ignoredAt)}` : ''}
                            </span>
                            <button
                                type="button"
                                className="text-[12px] text-text-secondary underline underline-offset-2 hover:text-text-primary"
                                onClick={() => { void window.electronAPI?.removeIgnoredMeetingApp?.(app.appId); }}
                            >
                                Remove
                            </button>
                        </div>
                    ))}
                </div>

                {/* Row 6 — recent detections */}
                <div className={`px-4 py-3 ${dim}`}>
                    <div className="mb-2 flex items-center justify-between">
                        <h4 className="text-sm font-bold text-text-primary">Recent detections</h4>
                        <button
                            type="button"
                            className="text-[12px] text-text-secondary underline underline-offset-2 hover:text-text-primary"
                            onClick={() => {
                                setRecent([]);
                                void window.electronAPI?.clearMeetingDetectionRecent?.();
                            }}
                        >
                            Clear history
                        </button>
                    </div>
                    {recent.length === 0 && <p className="text-xs text-text-secondary">No detections yet.</p>}
                    {recent.map((row, i) => (
                        <div key={`${row.at}-${i}`} className="py-0.5 text-[12px] text-text-secondary">
                            {fmtTime(row.at)} · {row.appName} · {OUTCOME_LABELS[row.outcome]}
                        </div>
                    ))}
                </div>

                {/* Row 7 — Advanced (every detector tunable exposed) */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Advanced</h4>
                    <AdvancedSlider
                        label="End grace" unit="s" min={5} max={120} value={s.endGraceSec}
                        hint="Seconds before an auto-detected recording stops after the app releases the mic"
                        onChange={(v) => set('endGraceSec', v)}
                    />
                    <AdvancedSlider
                        label="Minimum session" unit="s" min={0} max={600} value={s.minSessionSec}
                        hint="Seconds a recording must be old before auto-end may engage"
                        onChange={(v) => set('minSessionSec', v)}
                    />
                    <AdvancedSlider
                        label="Dismissal cooldown" unit="min" min={1} max={120} value={s.cooldownMin}
                        hint="Minutes an app's prompts stay muted after a dismissal"
                        onChange={(v) => set('cooldownMin', v)}
                    />
                    <AdvancedSlider
                        label="Detection dwell" unit="s" min={3} max={60} value={s.dwellSec}
                        hint="Seconds an app must hold the microphone before a prompt fires"
                        onChange={(v) => set('dwellSec', v)}
                    />
                </div>

                {/* Row 8 — Diagnose (compliance fix R8): one fresh scan across every registry
                    root, every leaf with the exclusion reason. On-demand only — the result is
                    rendered here and never logged or persisted. */}
                <div className="px-4 py-3">
                    <div className="mb-2 flex items-center justify-between">
                        <div>
                            <h4 className="text-sm font-bold text-text-primary">Diagnose</h4>
                            <p className="mt-0.5 text-xs text-text-secondary">
                                List every app Windows reports as using the microphone or camera
                            </p>
                        </div>
                        <button
                            type="button"
                            disabled={diagBusy}
                            className="rounded-full border border-border-subtle px-3 py-1 text-[12px] text-text-secondary hover:text-text-primary disabled:opacity-40"
                            onClick={runDiagnose}
                        >
                            {diagBusy ? 'Scanning…' : 'Diagnose'}
                        </button>
                    </div>
                    {diagText !== null && (
                        <pre className="max-h-64 overflow-auto whitespace-pre rounded-lg border border-border-subtle bg-bg-toggle-switch/30 p-2 font-mono text-[11px] leading-4 text-text-secondary">
                            {diagText}
                        </pre>
                    )}
                </div>
            </div>
        </div>
    );
}

function formatDiagnostics(d: MeetingDetectionDiagnostics): string {
    const lines: string[] = [];
    lines.push(`Scanned ${new Date(d.at).toLocaleString()}`);
    lines.push(`Detection health: ${d.detectionHealth === 'ok' ? 'ok' : 'cannot detect'}`);
    if (d.scanFailed) lines.push('Scan failed: registry query error.');
    if (d.lastScanError) lines.push(`Last scan error: ${d.lastScanError}`);
    if (d.consentDenied) lines.push('Microphone access is denied in Windows privacy settings.');
    if (d.quarantined.length > 0) {
        lines.push(`Quarantined (churn): ${d.quarantined.map((q) => `${q.claimant} until ${new Date(q.untilMs).toLocaleTimeString()}`).join(', ')}`);
    }
    lines.push('');
    const fmt = (leaf: MeetingDetectionDiagnosticLeaf): string => {
        const cls = leaf.classification === 'known' ? `known: ${leaf.appName ?? leaf.appId}` : leaf.classification;
        const parts = [
            `[${leaf.hive} ${leaf.capability === 'microphone' ? 'mic' : 'cam'}]`,
            leaf.claimant,
            leaf.inUse ? 'IN USE' : 'idle',
            cls,
        ];
        if (leaf.lastStartIso) parts.push(`start ${leaf.lastStartIso}`);
        if (leaf.lastStopIso) parts.push(`stop ${leaf.lastStopIso}`);
        if (leaf.suppressReason) parts.push(`suppressed: ${leaf.suppressReason}`);
        return parts.join(' · ');
    };
    const inUse = d.leaves.filter((l) => l.inUse);
    const idle = d.leaves.filter((l) => !l.inUse);
    lines.push(`In use (${inUse.length}):`);
    lines.push(...(inUse.length ? inUse.map(fmt) : ['  none']));
    lines.push('');
    lines.push(`Not in use (${idle.length}):`);
    lines.push(...idle.map(fmt));
    return lines.join('\n');
}

function AdvancedSlider({ label, unit, min, max, value, hint, onChange }: {
    label: string; unit: string; min: number; max: number; value: number;
    hint: string; onChange: (v: number) => void;
}) {
    return (
        <div className="mb-3">
            <div className="flex items-center justify-between">
                <span className="text-[13px] text-text-primary">{label}</span>
                <span className="text-[12px] tabular-nums text-text-secondary">{value} {unit}</span>
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={1}
                value={value}
                aria-label={label}
                onChange={(e) => onChange(parseInt(e.target.value, 10))}
                className="w-full"
            />
            <p className="text-[11px] text-text-tertiary">{hint}</p>
        </div>
    );
}
