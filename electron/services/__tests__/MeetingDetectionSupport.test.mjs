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
