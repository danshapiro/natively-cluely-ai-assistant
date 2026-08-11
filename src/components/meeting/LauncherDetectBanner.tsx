import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { MeetingDetectionSnapshot, MeetingPromptAction } from '../../types/electron';

// Launcher banner (design doc §3.4): full-width strip above the START MEETING CTA, amber 2 px
// left border, visible whenever a prompt is live. This is the guaranteed-visible fallback when
// toasts are suppressed and the ONLY keyboard-operable prompt surface (§7): in tab order,
// "Start meeting" first, activates on Enter/Space, role="status".
// Also renders the §2d.3 escalation offer on launcher focus during a cooldown, and the §2f
// cooldown quiet line with Undo.

const fmtUntil = (untilMs: number) =>
    new Date(untilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function LauncherDetectBanner() {
    const [snapshot, setSnapshot] = useState<MeetingDetectionSnapshot | null>(null);
    const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
    const [graceSeconds, setGraceSeconds] = useState<number | null>(null);
    const [escalation, setEscalation] = useState<{ appId: string; appName: string } | null>(null);
    const escalationShown = useRef<Set<string>>(new Set());

    useEffect(() => {
        // Subscribe first, then pull (push+pull precedent).
        const unsubChanged = window.electronAPI?.onMeetingDetectionChanged?.((snap) => {
            setSnapshot(snap);
            if (snap.detectorState !== 'countdown') setSecondsLeft(null);
            if (snap.detectorState !== 'ending-grace') setGraceSeconds(null);
        });
        const unsubTick = window.electronAPI?.onMeetingDetectionTick?.((t) => setSecondsLeft(t.secondsLeft));
        const unsubGrace = window.electronAPI?.onMeetingDetectionGrace?.((g) => setGraceSeconds(g.secondsLeft));
        window.electronAPI?.getMeetingDetectionState?.().then(setSnapshot).catch(() => { });
        return () => {
            unsubChanged?.();
            unsubTick?.();
            unsubGrace?.();
        };
    }, []);

    // §2d.3 escalation offer: on the next launcher focus during a cooldown, offer
    // "Ignore {App} always" — once per cooldown entry.
    useEffect(() => {
        const maybeOffer = () => {
            const cd = snapshot?.cooldowns?.[0];
            if (!cd) return;
            const key = `${cd.appId}:${cd.until}`;
            if (escalationShown.current.has(key)) return;
            escalationShown.current.add(key);
            setEscalation({ appId: cd.appId, appName: cd.appName });
            setTimeout(() => setEscalation(null), 10_000);
        };
        window.addEventListener('focus', maybeOffer);
        if (document.hasFocus()) maybeOffer();
        return () => window.removeEventListener('focus', maybeOffer);
    }, [snapshot]);

    const respond = (action: MeetingPromptAction, detectionId?: string, appId?: string) => {
        void window.electronAPI?.respondToMeetingDetection?.({ detectionId, appId, action });
    };

    const prompt = snapshot?.activePrompt;
    const state = snapshot?.detectorState;
    const cooldown = snapshot?.cooldowns?.[0];

    let content: ReactNode = null;
    if (prompt && state === 'prompting') {
        const startLabel = prompt.category === 'meeting' ? 'Start meeting' : 'Start recording';
        content = (
            <>
                <span className="text-[13px] text-text-primary">{prompt.appName} is using your microphone.</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label={startLabel} onClick={() => respond('start', prompt.detectionId)} />
                    <BannerButton label="Not a meeting" onClick={() => respond('not-a-meeting', prompt.detectionId)} />
                </span>
            </>
        );
    } else if (prompt && state === 'countdown') {
        content = (
            <>
                <span className="text-[13px] text-text-primary">Recording starts in {secondsLeft ?? prompt.countdownSeconds} s.</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label="Start now" onClick={() => respond('start-now', prompt.detectionId)} />
                    <BannerButton label="Cancel" onClick={() => respond('cancel-auto', prompt.detectionId)} />
                </span>
            </>
        );
    } else if (state === 'ending-grace' && snapshot?.session) {
        content = (
            <>
                <span className="text-[13px] text-text-primary">{snapshot.session.appName} released the mic — keep recording?</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label="Keep recording" onClick={() => respond('keep-recording', snapshot.session?.detectionId)} />
                    <BannerButton label="End now" onClick={() => respond('end-now', snapshot.session?.detectionId)} />
                </span>
            </>
        );
    } else if (state === 'idle' && cooldown) {
        content = (
            <span className="text-[12px] text-text-secondary">
                {cooldown.appName} prompts muted until {fmtUntil(cooldown.until)} ·{' '}
                <button
                    type="button"
                    className="underline underline-offset-2 hover:text-text-primary"
                    onClick={() => respond('undo-cooldown', undefined, cooldown.appId)}
                >
                    Undo
                </button>
            </span>
        );
    }

    return (
        <>
            <AnimatePresence>
                {content && (
                    <motion.div
                        role="status"
                        initial={{ opacity: 0, y: -8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        transition={{ duration: 0.2, ease: 'easeOut' }}
                        className="mb-3 flex w-full items-center gap-3 rounded-lg border border-border-subtle bg-bg-elevated/80 px-3 py-2 backdrop-blur-xl"
                        style={{ borderLeft: '2px solid #f59e0b' }}
                    >
                        {content}
                    </motion.div>
                )}
            </AnimatePresence>
            {/* Escalation offer (§2d.3) — same fixed bottom-right treatment as the launcher's
                existing "Synced with calendar" toast. */}
            <AnimatePresence>
                {escalation && (
                    <motion.div
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 10 }}
                        className="fixed bottom-10 right-10 z-[2000] flex items-center gap-3 rounded-full border border-border-subtle bg-bg-elevated/90 px-4 py-2 backdrop-blur-xl"
                    >
                        <span className="text-[12px] text-text-secondary">
                            {escalation.appName} prompts are muted for 10 minutes.
                        </span>
                        <button
                            type="button"
                            className="text-[12px] font-semibold text-text-primary underline underline-offset-2"
                            onClick={() => {
                                respond('ignore-always', undefined, escalation.appId);
                                setEscalation(null);
                            }}
                        >
                            Ignore {escalation.appName} always
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>
        </>
    );
}

function BannerButton({ label, onClick, primary }: { label: string; onClick: () => void; primary?: boolean }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={primary
                ? 'rounded-full bg-amber-400 px-3 py-1 text-[12px] font-semibold text-black hover:brightness-110'
                : 'rounded-full border border-border-subtle px-3 py-1 text-[12px] text-text-secondary hover:bg-white/5'}
        >
            {label}
        </button>
    );
}
