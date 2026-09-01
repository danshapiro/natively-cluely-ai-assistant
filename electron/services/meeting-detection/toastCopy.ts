// Exact toast copy T1–T9 (design doc §3.1 — verbatim; copy rules: sentence case, periods in
// bodies, no exclamation marks, no emoji). Pure module so the strings are unit-verifiable.

import type { MeetingAppCategory } from './types';

export interface ToastSpec {
    title: string;
    body: string;
    buttons: string[];
}

export function categoryTitle(category: MeetingAppCategory): string {
    if (category === 'call') return 'Call detected';
    if (category === 'huddle') return 'Huddle detected';
    return 'Meeting detected';
}

// T1–T4 — the detection prompt asks a yes/no question: Yes starts recording, No declines
// (toast lifetime timeout defaults to No: the 30 s prompt-timeout resolves `expired`).
export function detectionToastSpec(category: MeetingAppCategory, appName: string, coldStart: boolean): ToastSpec {
    return {
        title: categoryTitle(category),
        body: coldStart
            ? `${appName} is already using your microphone. Start recording this ${category}?`
            : `${appName} is using your microphone. Start recording this ${category}?`,
        buttons: ['Yes', 'No'],
    };
}

// T5 — static text; native toasts cannot live-update (§2b.1).
export function countdownToastSpec(appName: string, secondsLeft: number): ToastSpec {
    return {
        title: 'Meeting starting',
        body: `${appName} is using your microphone. Recording starts in ${secondsLeft} s.`,
        buttons: ['Start now', 'Cancel'],
    };
}

// T6/T7
export function graceToastSpec(kind: 'mic-released' | 'silence', appName: string, graceSec: number): ToastSpec {
    if (kind === 'silence') {
        return {
            title: 'Meeting quiet',
            body: `No speech for 15 minutes. Recording stops in ${graceSec} s.`,
            buttons: ['Keep recording', 'End now'],
        };
    }
    return {
        title: 'Meeting ended',
        body: `${appName} released the microphone. Recording stops in ${graceSec} s.`,
        buttons: ['Keep recording', 'End now'],
    };
}

export function formatDuration(ms: number): string {
    return `${Math.max(1, Math.round(ms / 60000))} min`;
}

// T8
export function endedToastSpec(appName: string, durationMs: number): ToastSpec {
    return {
        title: 'Meeting ended',
        body: `${formatDuration(durationMs)} · ${appName} · auto-detected.`,
        buttons: ['Open summary'],
    };
}

// T9
export function sleepToastSpec(): ToastSpec {
    return {
        title: 'Meeting ended',
        body: 'Iago suspended with your system. Recording saved.',
        buttons: ['Open summary'],
    };
}
