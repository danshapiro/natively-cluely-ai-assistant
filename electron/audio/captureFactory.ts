import { MicrophoneCapture } from './MicrophoneCapture';
import { SystemAudioCapture } from './SystemAudioCapture';
import { FixtureCapture } from './FixtureCapture';

// Dev-only "fixture playback mode" capture substitution.
//
// When IAGO_FIXTURE_MIC and IAGO_FIXTURE_SPEAKER are BOTH set (and the app is
// not packaged), every construction site in main.ts that would normally build
// a native MicrophoneCapture / SystemAudioCapture instead gets a FixtureCapture
// that streams the corresponding WAV fixture in place of live audio. This lets
// the real STT/meeting pipeline run end-to-end against deterministic,
// pre-recorded audio (see FixtureRun.ts for the autorun driver).
//
// Outside of these two env vars being set, isFixtureMode() is false and the
// factory functions below are a transparent pass-through to `new
// MicrophoneCapture(...)` / `new SystemAudioCapture(...)` — zero behavior
// change for normal operation.

let cachedIsPackaged: boolean | null = null;

function isAppPackaged(): boolean {
    if (cachedIsPackaged !== null) return cachedIsPackaged;
    try {
        // Lazy require (mirrors nativeModuleLoader.ts) so this module stays
        // safe to import from contexts without an Electron `app` (tests).
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { app } = require('electron') as typeof import('electron');
        cachedIsPackaged = !!app.isPackaged;
    } catch {
        // No Electron app available — treat as packaged (safest default:
        // never accidentally enable fixture mode outside a dev Electron run).
        cachedIsPackaged = true;
    }
    return cachedIsPackaged;
}

export function isFixtureMode(): boolean {
    if (isAppPackaged()) return false;
    return !!(process.env.IAGO_FIXTURE_MIC && process.env.IAGO_FIXTURE_SPEAKER);
}

// The most recently constructed FixtureCapture per channel. FixtureRun uses
// these to attach 'fixture_complete' listeners without constructing captures
// itself — the real startMeeting()/setupSystemAudioPipeline() flow in main.ts
// owns construction, exactly as it does for live audio.
let lastMicFixture: FixtureCapture | null = null;
let lastSystemFixture: FixtureCapture | null = null;

export function getLastFixtureCaptures(): { mic: FixtureCapture | null; system: FixtureCapture | null } {
    return { mic: lastMicFixture, system: lastSystemFixture };
}

export function createMicrophoneCapture(deviceId?: string | null): MicrophoneCapture {
    if (isFixtureMode()) {
        const wavPath = process.env.IAGO_FIXTURE_MIC as string;
        const fixture = new FixtureCapture(wavPath, 'mic');
        lastMicFixture = fixture;
        // FixtureCapture duck-types the MicrophoneCapture surface main.ts uses;
        // cast at the boundary keeps every call site in main.ts untyped-clean.
        return fixture as unknown as MicrophoneCapture;
    }
    return new MicrophoneCapture(deviceId);
}

export function createSystemAudioCapture(deviceId?: string | null): SystemAudioCapture {
    if (isFixtureMode()) {
        const wavPath = process.env.IAGO_FIXTURE_SPEAKER as string;
        const fixture = new FixtureCapture(wavPath, 'system');
        lastSystemFixture = fixture;
        return fixture as unknown as SystemAudioCapture;
    }
    return new SystemAudioCapture(deviceId);
}
