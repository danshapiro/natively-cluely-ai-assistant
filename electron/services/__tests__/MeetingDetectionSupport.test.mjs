import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { resolveMeetingDetectionSettings } = await load('settingsResolver.js');

test('resolver applies every default on an empty settings object', () => {
    assert.deepEqual(resolveMeetingDetectionSettings({}), {
        enabled: true, mode: 'ask', countdownSec: 10, promptSurface: 'window', ignoredApps: [],
        endGraceSec: 25, minSessionSec: 120, cooldownMin: 10, dwellSec: 12,
    });
});

test('resolver default idioms: enabled !== false; explicit values pass through', () => {
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionEnabled: false }).enabled, false);
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionMode: 'auto' }).mode, 'auto');
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionPromptSurface: 'toast' }).promptSurface, 'toast');
});

test('resolver clamps the advanced numeric ranges', () => {
    const r = resolveMeetingDetectionSettings({
        meetingDetectionEndGraceSec: 1000, meetingDetectionMinSessionSec: -5,
        meetingDetectionCooldownMin: 0, meetingDetectionDwellSec: 1,
    });
    assert.equal(r.endGraceSec, 120);
    assert.equal(r.minSessionSec, 0);
    assert.equal(r.cooldownMin, 1);
    assert.equal(r.dwellSec, 3);
});

test('resolver rejects invalid enums and countdown values back to defaults', () => {
    const r = resolveMeetingDetectionSettings({
        meetingDetectionMode: 'sometimes', meetingDetectionCountdownSec: 7,
        meetingDetectionPromptSurface: 'hologram', meetingDetectionIgnoredApps: 'zoom',
    });
    assert.equal(r.mode, 'ask');
    assert.equal(r.countdownSec, 10);
    assert.equal(r.promptSurface, 'window');
    assert.deepEqual(r.ignoredApps, []);
});

test('resolver caps ignoredApps at 50, dropping the oldest', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `app${i}`);
    const r = resolveMeetingDetectionSettings({ meetingDetectionIgnoredApps: ids });
    assert.equal(r.ignoredApps.length, 50);
    assert.equal(r.ignoredApps[0], 'app10');
});

const { WindowsConsentStorePoller, StubMicUsageProvider, createMicUsageProvider, MIC_ROOT, WEBCAM_ROOT } = await load('consentStorePoller.js');

test('poller queries both mic and webcam roots and assembles a UsageSnapshot', async () => {
    // Pins the 2-root HKCU-only contract — deliberate divergence D1 (see the plan banner).
    const calls = [];
    const fakeRegQuery = async (root) => {
        calls.push(root);
        if (root === MIC_ROOT) {
            return [
                `${MIC_ROOT}\\NonPackaged\\C:#apps#Zoom.exe`,
                '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
                '    LastUsedTimeStop    REG_QWORD    0x0',
            ].join('\r\n');
        }
        return ''; // webcam: empty / missing key
    };
    const poller = new WindowsConsentStorePoller(fakeRegQuery);
    const snap = await poller.scanOnce();
    assert.deepEqual(calls.sort(), [MIC_ROOT, WEBCAM_ROOT].sort());
    assert.equal(snap.mic.length, 1);
    assert.equal(snap.mic[0].exePath, 'C:\\apps\\Zoom.exe');
    assert.equal(snap.mic[0].inUse, true);
    assert.deepEqual(snap.webcam, []);
});

test('poller survives reg query failures with an empty snapshot', async () => {
    const poller = new WindowsConsentStorePoller(async () => { throw new Error('boom'); });
    assert.deepEqual(await poller.scanOnce(), { mic: [], webcam: [] });
});

test('stub provider returns no detections; factory selects it off-Windows', async () => {
    assert.deepEqual(await new StubMicUsageProvider().scanOnce(), { mic: [], webcam: [] });
    assert.ok(createMicUsageProvider('darwin') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('linux') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('win32') instanceof WindowsConsentStorePoller);
});

const {
    detectionToastSpec, countdownToastSpec, graceToastSpec, endedToastSpec, sleepToastSpec, formatDuration,
} = await load('toastCopy.js');

test('T1–T3 detection toasts: category titles, body, exact buttons', () => {
    assert.deepEqual(detectionToastSpec('meeting', 'Zoom', false), {
        title: 'Meeting detected', body: 'Zoom is using your microphone.',
        buttons: ['Start meeting', 'Not a meeting'],
    });
    assert.deepEqual(detectionToastSpec('call', 'Discord', false), {
        title: 'Call detected', body: 'Discord is using your microphone.',
        buttons: ['Start recording', 'Not a meeting'],
    });
    assert.deepEqual(detectionToastSpec('huddle', 'Slack', false), {
        title: 'Huddle detected', body: 'Slack is using your microphone.',
        buttons: ['Start recording', 'Not a meeting'],
    });
});

test('T4 cold start switches to the "already" body', () => {
    assert.equal(detectionToastSpec('meeting', 'Zoom', true).body, 'Zoom is already using your microphone.');
});

test('T5 countdown toast', () => {
    assert.deepEqual(countdownToastSpec('Zoom', 10), {
        title: 'Meeting starting',
        body: 'Zoom is using your microphone. Recording starts in 10 s.',
        buttons: ['Start now', 'Cancel'],
    });
});

test('T6/T7 grace toasts', () => {
    assert.deepEqual(graceToastSpec('mic-released', 'Zoom', 25), {
        title: 'Meeting ended',
        body: 'Zoom released the microphone. Recording stops in 25 s.',
        buttons: ['Keep recording', 'End now'],
    });
    assert.deepEqual(graceToastSpec('silence', 'Zoom', 25), {
        title: 'Meeting quiet',
        body: 'No speech for 15 minutes. Recording stops in 25 s.',
        buttons: ['Keep recording', 'End now'],
    });
});

test('T8/T9 finalize toasts', () => {
    assert.deepEqual(endedToastSpec('Zoom', 47 * 60 * 1000), {
        title: 'Meeting ended', body: '47 min · Zoom · auto-detected.', buttons: ['Open summary'],
    });
    assert.deepEqual(sleepToastSpec(), {
        title: 'Meeting ended', body: 'Iago suspended with your system. Recording saved.', buttons: ['Open summary'],
    });
});

test('formatDuration rounds to whole minutes with a 1 min floor', () => {
    assert.equal(formatDuration(30_000), '1 min');
    assert.equal(formatDuration(125 * 60 * 1000), '125 min');
});
