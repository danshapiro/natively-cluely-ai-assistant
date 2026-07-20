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

export type FixtureChannel = 'mic' | 'system';
type FixtureCaptureCreatedListener = (channel: FixtureChannel, capture: FixtureCapture) => void;

// Discovery-fixture completion-tracking bridge: the normal dnd-smoke fixture
// flow constructs exactly ONE FixtureCapture per channel for the whole
// meeting, so FixtureRun's old "attach a listener to whatever
// getLastFixtureCaptures() returns, once" was sufficient. discoveryOpenStt's
// HANDOFF continuation (electron/main.ts) breaks that assumption: it destroys
// the initial capture and constructs a NEW one per channel (via
// rebindMicrophoneCapture/rebindSystemAudioCapture -> createMicrophoneCapture/
// createSystemAudioCapture below) mid-run, carrying the resolved pre-roll
// startOffsetBytes. The destroyed original's listeners are stripped by
// destroy()'s removeAllListeners() WITHOUT ever emitting 'fixture_complete',
// so a one-shot listener attached to it hangs forever even though the
// replacement goes on to finish playback with nothing listening.
//
// onFixtureCaptureCreated notifies subscribers of EVERY FixtureCapture
// construction for a channel (initial and any later replacement), letting a
// consumer (waitForFixtureChannelCompletion below, and ultimately
// FixtureRun.ts) always track the CURRENTLY ACTIVE capture rather than
// whichever instance happened to exist when it first looked.
const fixtureCaptureCreatedListeners = new Set<FixtureCaptureCreatedListener>();

export function onFixtureCaptureCreated(listener: FixtureCaptureCreatedListener): () => void {
    fixtureCaptureCreatedListeners.add(listener);
    return () => {
        fixtureCaptureCreatedListeners.delete(listener);
    };
}

function notifyFixtureCaptureCreated(channel: FixtureChannel, capture: FixtureCapture): void {
    for (const listener of fixtureCaptureCreatedListeners) {
        try {
            listener(channel, capture);
        } catch (e) {
            console.error('[captureFactory] onFixtureCaptureCreated listener threw:', e);
        }
    }
}

/**
 * Resolves once the CURRENTLY ACTIVE FixtureCapture for `channel` finishes
 * playback ('fixture_complete') -- where "currently active" always means the
 * latest instance constructed for that channel, including one constructed
 * AFTER this call (async pipeline-init race: startMeeting()'s audio setup
 * hasn't built the capture yet) and including a replacement that supersedes
 * an already-tracked instance (discovery HANDOFF rebind mid-playback). A
 * superseded/destroyed capture's own 'fixture_complete' (which should never
 * fire post-destroy(), but is guarded against explicitly) can never resolve
 * this promise once a replacement has taken over tracking -- only the
 * active one's completion does. Never resolves if no capture is EVER
 * constructed for the channel; callers needing a hard bound (see
 * FixtureRun.ts) must apply their own timeout/poll around that case.
 */
export function waitForFixtureChannelCompletion(channel: FixtureChannel): Promise<void> {
    return new Promise<void>((resolve) => {
        let active: FixtureCapture | null = null;
        let settled = false;

        const track = (capture: FixtureCapture): void => {
            active = capture;
            capture.once('fixture_complete', () => {
                if (settled || active !== capture) return;
                settled = true;
                unsubscribe();
                resolve();
            });
        };

        const unsubscribe = onFixtureCaptureCreated((notifiedChannel, capture) => {
            if (notifiedChannel !== channel) return;
            track(capture);
        });

        const existing = channel === 'mic' ? lastMicFixture : lastSystemFixture;
        if (existing) track(existing);
    });
}

// Discovery HANDOFF continuation bridge (Task 4.6, design Section 3): when
// electron/main.ts's discoveryOpenStt claims a fixture discovery winner, it
// knows the exact sample index the winning FixtureAudioProbe was latched at
// -- the SAME point its takeBuffered() pre-roll ends. The subsequent live
// capture this factory constructs (via rebindMicrophoneCapture/
// rebindSystemAudioCapture) must resume from that byte offset, not replay
// its WAV from 0, so pre-roll + live form one contiguous, non-duplicated
// timeline. These setters are the ONLY coupling point to the discovery path;
// captureFactory itself has no discovery-awareness or import of it, avoiding
// any circular dependency. Values are consumed (read + cleared) by the very
// next construction for that channel, so a normal (non-discovery) meeting
// start is completely unaffected -- the map is empty unless main.ts
// deliberately calls these first.
const pendingStartOffsetBytes: Partial<Record<'mic' | 'system', number>> = {};
const pendingResolvedDeviceId: Partial<Record<'mic' | 'system', string>> = {};

export function setPendingFixtureStartOffsetBytes(channel: 'mic' | 'system', offsetBytes: number): void {
    pendingStartOffsetBytes[channel] = offsetBytes;
}

/**
 * Speaker/system channel only in practice (see FixtureCaptureOptions.resolvedDeviceId's
 * doc comment) -- the mic side's discoveryOpenStt branch never awaits a
 * resolved_device truth event, so it never calls this setter.
 */
export function setPendingFixtureResolvedDeviceId(channel: 'mic' | 'system', deviceId: string): void {
    pendingResolvedDeviceId[channel] = deviceId;
}

export function takePendingFixtureOptions(channel: 'mic' | 'system'): { startOffsetBytes?: number; resolvedDeviceId?: string } {
    const startOffsetBytes = pendingStartOffsetBytes[channel];
    const resolvedDeviceId = pendingResolvedDeviceId[channel];
    delete pendingStartOffsetBytes[channel];
    delete pendingResolvedDeviceId[channel];
    return { startOffsetBytes, resolvedDeviceId };
}

/**
 * Discard any pending fixture start-offset/resolvedDeviceId queued for
 * `channel` WITHOUT constructing a capture. Mirrors the
 * discoveryPendingPreroll[side] = null precedent in electron/main.ts's
 * dispatchWinnerFailed and stopDiscoveryProbes: setPendingFixtureStartOffsetBytes/
 * setPendingFixtureResolvedDeviceId are populated synchronously at the top of
 * discoveryOpenStt's fixture branch, BEFORE the async rebind call -- which
 * can bail (_isQuitting, stale generation, mutex flags) without ever
 * constructing the next FixtureCapture for this channel. Without this call,
 * a bailed cycle leaves stale offset/deviceId sitting in the module-level
 * maps above, silently applying to whatever fixture capture is constructed
 * for this channel NEXT (a different discovery cycle or even a different
 * meeting). Exposed here (rather than main.ts reaching into
 * pendingStartOffsetBytes/pendingResolvedDeviceId directly) so this module
 * remains the sole owner of that state, per the existing setter pattern.
 */
export function clearPendingFixtureOptions(channel: 'mic' | 'system'): void {
    delete pendingStartOffsetBytes[channel];
    delete pendingResolvedDeviceId[channel];
}

export function createMicrophoneCapture(deviceId?: string | null): MicrophoneCapture {
    if (isFixtureMode()) {
        const wavPath = process.env.IAGO_FIXTURE_MIC as string;
        const fixture = new FixtureCapture(wavPath, 'mic', 1, takePendingFixtureOptions('mic'));
        lastMicFixture = fixture;
        notifyFixtureCaptureCreated('mic', fixture);
        // FixtureCapture duck-types the MicrophoneCapture surface main.ts uses;
        // cast at the boundary keeps every call site in main.ts untyped-clean.
        return fixture as unknown as MicrophoneCapture;
    }
    return new MicrophoneCapture(deviceId);
}

export function createSystemAudioCapture(deviceId?: string | null): SystemAudioCapture {
    if (isFixtureMode()) {
        const wavPath = process.env.IAGO_FIXTURE_SPEAKER as string;
        const fixture = new FixtureCapture(wavPath, 'system', 1, takePendingFixtureOptions('system'));
        lastSystemFixture = fixture;
        notifyFixtureCaptureCreated('system', fixture);
        return fixture as unknown as SystemAudioCapture;
    }
    return new SystemAudioCapture(deviceId);
}
