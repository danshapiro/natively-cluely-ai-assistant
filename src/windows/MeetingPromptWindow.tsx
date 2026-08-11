import { useEffect, useState } from 'react';
import MeetingPromptCard from '../components/meeting/MeetingPromptCard';
import type { MeetingPromptAction, MeetingPromptPayload } from '../types/electron';

// Renderer root for ?window=meeting-prompt (design doc §3.2). Fully IPC-driven: subscribe
// FIRST, then pull the authoritative snapshot (push+pull precedent, IagoInterface.tsx).
export default function MeetingPromptWindow() {
    const [prompt, setPrompt] = useState<MeetingPromptPayload | null>(null);
    const [secondsLeft, setSecondsLeft] = useState<number | undefined>(undefined);
    const [cooldownMin, setCooldownMin] = useState(10);

    useEffect(() => {
        const unsubPrompt = window.electronAPI?.onMeetingDetectionPrompt?.((p) => {
            setPrompt(p);
            setSecondsLeft(p.countdownSeconds);
        });
        const unsubTick = window.electronAPI?.onMeetingDetectionTick?.((t) => setSecondsLeft(t.secondsLeft));
        const unsubResolved = window.electronAPI?.onMeetingDetectionResolved?.(() => setPrompt(null));
        window.electronAPI?.getMeetingDetectionState?.().then((snap) => {
            if (snap.activePrompt) {
                setPrompt(snap.activePrompt);
                setSecondsLeft(snap.activePrompt.countdownSeconds);
            }
        }).catch(() => { });
        window.electronAPI?.getMeetingDetectionSettings?.()
            .then((d) => setCooldownMin(d.settings.cooldownMin))
            .catch(() => { });
        return () => {
            unsubPrompt?.();
            unsubTick?.();
            unsubResolved?.();
        };
    }, []);

    if (!prompt) return null;
    return (
        <MeetingPromptCard
            variant={prompt.mode === 'auto' ? 'countdown' : 'ask'}
            appName={prompt.appName}
            category={prompt.category}
            coldStart={prompt.coldStart === true}
            secondsLeft={secondsLeft}
            totalSeconds={prompt.countdownSeconds}
            cooldownMin={cooldownMin}
            onAction={(action: MeetingPromptAction) => {
                void window.electronAPI?.respondToMeetingDetection?.({ detectionId: prompt.detectionId, action });
            }}
        />
    );
}
