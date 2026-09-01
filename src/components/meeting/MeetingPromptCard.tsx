import type { MeetingAppCategory, MeetingPromptAction } from '../../types/electron';

// Shared shell for the ask + countdown variants (design doc §3.2, wireframes §4.1/§4.2):
// status dot (pulsing amber = ask, red = countdown), category title, close x. Never
// keyboard-operable by design (§7) — the launcher banner is the keyboard path.
// Phase 1 limitation (deliberate): NO drag strip — `-webkit-app-region: drag` is broken
// under `focusable: false` on Windows 11 (electron/electron#42282); the window is fixed
// top-center (see MeetingPromptWindowHelper placement).

interface MeetingPromptCardProps {
    variant: 'ask' | 'countdown';
    appName: string;
    category: MeetingAppCategory;
    coldStart?: boolean;
    secondsLeft?: number;
    totalSeconds?: number;
    cooldownMin?: number;
    onAction: (a: MeetingPromptAction) => void;
}

const TITLES: Record<MeetingAppCategory, string> = {
    meeting: 'Meeting detected',
    call: 'Call detected',
    huddle: 'Huddle detected',
};

export default function MeetingPromptCard({
    variant, appName, category, coldStart, secondsLeft, totalSeconds, cooldownMin = 10, onAction,
}: MeetingPromptCardProps) {
    const title = variant === 'countdown' ? 'Meeting starting' : TITLES[category];
    // The ask variant poses a yes/no question: Yes starts recording, No declines
    // (timeout defaults to No — the 30 s prompt-timeout resolves `expired`).
    const primaryLabel = variant === 'countdown' ? 'Start now' : 'Yes';
    const ghostLabel = variant === 'countdown' ? 'Cancel' : 'No';
    const primaryAction: MeetingPromptAction = variant === 'countdown' ? 'start-now' : 'start';
    const ghostAction: MeetingPromptAction = variant === 'countdown' ? 'cancel-auto' : 'not-a-meeting';
    const body = coldStart && variant === 'ask'
        ? `${appName} is already using your microphone.`
        : `${appName} is using your microphone.`;

    // §7 screen reader: announce 10, 5 and the final 3, 2, 1 — no per-second spam.
    const announced = secondsLeft !== undefined && [10, 5, 3, 2, 1].includes(secondsLeft);

    // Countdown ring geometry (r=26 → circumference ≈ 163.36).
    const total = Math.max(1, totalSeconds ?? 10);
    const circumference = 2 * Math.PI * 26;
    const ringOffset = circumference * (1 - Math.max(0, secondsLeft ?? 0) / total);

    return (
        <div
            role="alertdialog"
            aria-label={variant === 'countdown'
                ? `${title}: ${appName} is using your microphone`
                : `${title}: ${appName} is using your microphone. Start recording this ${category}?`}
            className="flex h-[192px] w-[348px] flex-col overflow-hidden rounded-xl border border-white/10 bg-[#111111]/95 text-white shadow-2xl backdrop-blur-xl"
        >
            {/* Title row (static header — deliberately no drag, electron#42282) */}
            <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
                <span className="relative flex h-2.5 w-2.5 shrink-0">
                    {variant === 'ask' && (
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-60" />
                    )}
                    <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${variant === 'ask' ? 'bg-amber-400' : 'bg-red-500'}`} />
                </span>
                <span className="text-[13px] font-semibold">{title}</span>
                <button
                    type="button"
                    aria-label="Dismiss"
                    onClick={() => onAction(ghostAction)}
                    className="ml-auto rounded px-1 text-white/50 hover:text-white"
                >
                    x
                </button>
            </div>

            <div className="flex flex-1 items-center gap-3 px-4">
                {variant === 'countdown' && (
                    <div className="relative h-16 w-16 shrink-0">
                        <svg viewBox="0 0 60 60" className="h-16 w-16 -rotate-90">
                            <circle cx="30" cy="30" r="26" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="4" />
                            <circle
                                cx="30" cy="30" r="26" fill="none" stroke="#ef4444" strokeWidth="4"
                                strokeDasharray={circumference} strokeDashoffset={ringOffset} strokeLinecap="round"
                                style={{ transition: 'stroke-dashoffset 0.9s linear' }}
                            />
                        </svg>
                        <span
                            aria-live="polite"
                            className="absolute inset-0 flex items-center justify-center text-xl font-semibold"
                        >
                            {announced ? secondsLeft : <span aria-hidden="true">{secondsLeft}</span>}
                        </span>
                    </div>
                )}
                <div className="min-w-0 text-[13px] leading-snug text-white/90">
                    <p>{body}</p>
                    {variant === 'ask' && <p>Start recording this {category}?</p>}
                    {variant === 'countdown' && <p>Recording starts in {secondsLeft} s.</p>}
                </div>
            </div>

            <div className="flex items-center justify-between gap-2 px-4 pb-2">
                <button
                    type="button"
                    aria-label={variant === 'countdown' ? 'Start recording now' : `Yes — start recording this ${category} (${appName})`}
                    onClick={() => onAction(primaryAction)}
                    className="rounded-full bg-amber-400 px-4 py-1.5 text-[13px] font-semibold text-black hover:brightness-110"
                >
                    {primaryLabel}
                </button>
                <button
                    type="button"
                    aria-label={variant === 'countdown' ? 'Cancel auto-start countdown' : `No — don't record; mute ${appName} for ${cooldownMin} minutes`}
                    onClick={() => onAction(ghostAction)}
                    className="rounded-full border border-white/20 px-4 py-1.5 text-[13px] text-white/80 hover:bg-white/10"
                >
                    {ghostLabel}
                </button>
            </div>

            {variant === 'ask' && (
                <p className="px-4 pb-2 text-[10px] text-white/50">
                    Ignored prompts mute {appName} for {cooldownMin} minutes.
                </p>
            )}
        </div>
    );
}
