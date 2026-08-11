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

const {
    WindowsConsentStorePoller, StubMicUsageProvider, createMicUsageProvider,
    MIC_ROOT, WEBCAM_ROOT, MIC_ROOT_HKLM, WEBCAM_ROOT_HKLM, isMissingKeyRegResult,
    REG_QUERY_TIMEOUT_MS, createDefaultRegQuery,
} = await load('consentStorePoller.js');

test('reg.exe missing-key acceptance is per-root: HKLM quiet-empty, HKCU loud-fail (review round 2, P2)', () => {
    // reg.exe exits 0/1 ONLY and localizes stderr, so on exit 1 + empty stdout missing-key
    // and access-denied are locale-independently indistinguishable. Policy: HKLM roots
    // (absence expected) accept it as empty; HKCU roots (must exist) treat it as a scan
    // FAILURE so an ACL-denied HKCU root degrades loudly into cannot-detect, never into a
    // fake "no entries" mic release.
    const germanDenied = 'FEHLER: Zugriff verweigert\r\n'; // access denied, German — exit 1 + empty stdout
    const germanMissing = 'FEHLER: Der angegebene Registrierungsschlüssel oder Wert wurde nicht gefunden.\r\n';
    const japaneseErr = 'エラー: 指定されたレジストリ キーまたは値が見つかりませんでした\r\n';
    const englishMissing = 'ERROR: The system was unable to find the specified registry key or value.';

    // (a) exit 1 + empty stdout + non-English stderr → accepted-as-empty for HKLM roots…
    assert.equal(isMissingKeyRegResult(MIC_ROOT_HKLM, 1, '', germanDenied), true);
    assert.equal(isMissingKeyRegResult(WEBCAM_ROOT_HKLM, 1, '  \r\n', germanMissing), true);
    assert.equal(isMissingKeyRegResult(MIC_ROOT_HKLM, 1, '', japaneseErr), true);
    // (b) …but a scan FAILURE for HKCU roots (indistinguishable from access-denied there).
    assert.equal(isMissingKeyRegResult(MIC_ROOT, 1, '', germanDenied), false);
    assert.equal(isMissingKeyRegResult(WEBCAM_ROOT, 1, '', germanMissing), false);
    assert.equal(isMissingKeyRegResult(MIC_ROOT, 1, '', japaneseErr), false);

    // English missing-key message stays accepted for BOTH roots (genuine missing HKCU key
    // on English systems remains an empty success).
    assert.equal(isMissingKeyRegResult(MIC_ROOT, 1, '', englishMissing), true);
    assert.equal(isMissingKeyRegResult(MIC_ROOT_HKLM, 1, '', englishMissing), true);

    // Exit 1 with partial stdout still rejects on either root.
    assert.equal(isMissingKeyRegResult(MIC_ROOT_HKLM, 1, 'HKEY_LOCAL_MACHINE\\...partial', germanMissing), false);
    assert.equal(isMissingKeyRegResult(MIC_ROOT, 1, 'HKEY_CURRENT_USER\\...partial', 'anything'), false);

    // Non-1 / missing exit codes without the English message reject (e.g. a timeout kill).
    assert.equal(isMissingKeyRegResult(MIC_ROOT_HKLM, undefined, '', 'killed'), false);
});

test('poller queries all FOUR roots ({HKCU,HKLM} x {mic,webcam}) and merges with hive per entry', async () => {
    // Compliance fix R1 (addenda 3.1d): the former HKCU-only divergence D1 is remediated.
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
        if (root === MIC_ROOT_HKLM) {
            return [
                `${MIC_ROOT_HKLM}\\NonPackaged\\C:#svc#ServiceCapture.exe`,
                '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
                '    LastUsedTimeStop    REG_QWORD    0x0',
            ].join('\r\n');
        }
        return ''; // webcam roots: empty / missing key
    };
    const poller = new WindowsConsentStorePoller(fakeRegQuery);
    const snap = await poller.scanOnce();
    assert.deepEqual(calls.sort(), [MIC_ROOT, MIC_ROOT_HKLM, WEBCAM_ROOT, WEBCAM_ROOT_HKLM].sort());
    assert.equal(snap.mic.length, 2);
    const cu = snap.mic.find((e) => e.hive === 'HKCU');
    const lm = snap.mic.find((e) => e.hive === 'HKLM');
    assert.equal(cu.exePath, 'C:\\apps\\Zoom.exe');
    assert.equal(cu.inUse, true);
    assert.equal(lm.exePath, 'C:\\svc\\ServiceCapture.exe', 'HKLM-only claimants must be seen (Nudge #119)');
    assert.equal(lm.inUse, true);
    assert.deepEqual(snap.webcam, []);
    assert.notEqual(snap.scanFailed, true);
    assert.notEqual(snap.consentDenied, true);
});

test('P1 (round 3): the reg timeout bound sits below the endGraceSec clamp floor', () => {
    // The bound is tied to the grace floor: settingsResolver clamps endGraceSec to 5..120,
    // so 5 s (= 5000 ms) is the SHORTEST possible mic-released grace window. The reg
    // timeout must expire — surfacing scanFailed and suspending grace via F1 — before any
    // grace-timeout can finalize on stale information. A future bump past this bound must
    // fail loudly here.
    assert.ok(REG_QUERY_TIMEOUT_MS < 5_000,
        `REG_QUERY_TIMEOUT_MS (${REG_QUERY_TIMEOUT_MS}) must stay below the 5 s endGraceSec clamp floor`);
});

test('P1 (round 3): defaultRegQuery passes REG_QUERY_TIMEOUT_MS to execFile, and a timeout kill rejects', async () => {
    // Pins the actual wiring, not just the catch path: createDefaultRegQuery is the factory
    // behind defaultRegQuery; the injected execFile captures the options object.
    const seen = [];
    const fakeExecFile = (file, args, options, cb) => {
        seen.push({ file, args, options });
        // Simulate the timeout expiry: Node kills the child; the callback receives a
        // kill-shaped error (killed: true, SIGTERM, NO exit code — never matches the
        // per-root missing-key acceptance, even for HKLM roots).
        cb(Object.assign(new Error('spawn reg.exe ETIMEDOUT'), {
            killed: true, signal: 'SIGTERM', code: undefined,
        }), '', '');
    };
    const regQuery = createDefaultRegQuery(fakeExecFile);
    await assert.rejects(() => regQuery(MIC_ROOT), /ETIMEDOUT/);
    await assert.rejects(() => regQuery(MIC_ROOT_HKLM), /ETIMEDOUT/, 'timeout rejects even where absence is accepted');
    assert.equal(seen.length, 2);
    for (const call of seen) {
        assert.equal(call.file, 'reg.exe');
        assert.equal(call.options.timeout, REG_QUERY_TIMEOUT_MS, 'the timeout option must reach execFile');
    }
});

test('a kill-shaped rejection surfaces as a FAILED scan through the poller (cannot-detect path)', async () => {
    // Catch-path coverage with the kill error shape (code: undefined) — the generic-Error
    // test below does not cover it.
    const killError = Object.assign(new Error('spawn reg.exe ETIMEDOUT'), {
        killed: true, signal: 'SIGTERM', code: undefined,
    });
    const poller = new WindowsConsentStorePoller(async () => { throw killError; });
    const snap = await poller.scanOnce();
    assert.equal(snap.scanFailed, true);
    assert.match(snap.scanError, /ETIMEDOUT/);
    assert.deepEqual(snap.mic, []);
    assert.deepEqual(snap.webcam, []);
});

test('R7: a reg query failure is a FAILED scan, never an empty result', async () => {
    // Rewrites the old failure==empty pin: collapsing failure into {mic:[],webcam:[]} faked
    // a mic release for every held session (compliance fix R7 three-outcome rule).
    const poller = new WindowsConsentStorePoller(async () => { throw new Error('boom'); });
    const snap = await poller.scanOnce();
    assert.equal(snap.scanFailed, true);
    assert.match(snap.scanError, /boom/);
    assert.deepEqual(snap.mic, []);
    assert.deepEqual(snap.webcam, []);
});

test('R7: one failing root out of four fails the whole scan (partial results fake releases)', async () => {
    const poller = new WindowsConsentStorePoller(async (root) => {
        if (root === MIC_ROOT_HKLM) throw new Error('access denied');
        return '';
    });
    const snap = await poller.scanOnce();
    assert.equal(snap.scanFailed, true);
});

test('R7: global mic consent Value=Deny surfaces consentDenied (detection blindness)', async () => {
    const denyOut = [
        MIC_ROOT,
        '    Value    REG_SZ    Deny',
        '',
        `${MIC_ROOT}\\NonPackaged`,
        '    Value    REG_SZ    Allow',
        '',
    ].join('\r\n');
    const poller = new WindowsConsentStorePoller(async (root) => (root === MIC_ROOT ? denyOut : ''));
    const snap = await poller.scanOnce();
    assert.equal(snap.consentDenied, true);

    const npDeny = denyOut.replace('    Value    REG_SZ    Deny', '    Value    REG_SZ    Allow')
        .replace(`${MIC_ROOT}\\NonPackaged\r\n    Value    REG_SZ    Allow`, `${MIC_ROOT}\\NonPackaged\r\n    Value    REG_SZ    Deny`);
    const poller2 = new WindowsConsentStorePoller(async (root) => (root === MIC_ROOT ? npDeny : ''));
    assert.equal((await poller2.scanOnce()).consentDenied, true, 'NonPackaged Value=Deny also blinds');

    const allowOut = denyOut.replace('    Value    REG_SZ    Deny', '    Value    REG_SZ    Allow');
    const poller3 = new WindowsConsentStorePoller(async (root) => (root === MIC_ROOT ? allowOut : ''));
    assert.notEqual((await poller3.scanOnce()).consentDenied, true);
});

test('R8: scanAllLeaves includes consent-only leaves that scanOnce skips', async () => {
    const consentOnly = [
        `${MIC_ROOT}\\MSTeams_8wekyb3d8bbwe`,
        '    Value    REG_SZ    Prompt',
        '    LastSetTime    REG_QWORD    0x1dd28917ac4b67c',
        '',
    ].join('\r\n');
    const poller = new WindowsConsentStorePoller(async (root) => (root === MIC_ROOT ? consentOnly : ''));
    assert.equal((await poller.scanOnce()).mic.length, 0, 'detection scans skip consent-only keys');
    const all = await poller.scanAllLeaves();
    assert.equal(all.mic.length, 1);
    assert.equal(all.mic[0].inUse, false);
    assert.equal(all.mic[0].key, 'MSTeams_8wekyb3d8bbwe');
});

test('stub provider returns no detections; factory selects it off-Windows', async () => {
    assert.deepEqual(await new StubMicUsageProvider().scanOnce(), { mic: [], webcam: [] });
    assert.ok(createMicUsageProvider('darwin') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('linux') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('win32') instanceof WindowsConsentStorePoller);
});

// ── R2: dynamic Teams PFN resolution (adapter, injectable exec) ───────────────────────────

const { resolveTeamsPfn } = await load('teamsPfnResolver.js');

test('resolveTeamsPfn returns the trimmed PFN from Get-AppxPackage output', async () => {
    const pfn = await resolveTeamsPfn(async () => 'MSTeams_8wekyb3d8bbwe\r\n');
    assert.equal(pfn, 'MSTeams_8wekyb3d8bbwe');
});

test('resolveTeamsPfn returns null on empty output, junk output, or exec failure', async () => {
    assert.equal(await resolveTeamsPfn(async () => ''), null);
    assert.equal(await resolveTeamsPfn(async () => 'Get-AppxPackage : not recognized'), null);
    assert.equal(await resolveTeamsPfn(async () => { throw new Error('timeout'); }), null);
});

// ── R3: asymmetric staleness guard — pure decision helpers ────────────────────────────────

const {
    createLivenessTracking, trackInUse, exesNeedingLivenessCheck, recordChecks, dropDeadEntries,
    inUseNonPackagedExes, CONTINUOUS_IN_USE_CHECK_MS, LIVENESS_CHECK_INTERVAL_MS,
} = await load('livenessGuard.js');

const npEntry = (exePath, over = {}) => ({
    key: exePath.replace(/\\/g, '#'), rawChildKey: `NonPackaged\\${exePath.replace(/\\/g, '#')}`,
    hive: 'HKCU', packaged: false, exePath, inUse: true, ...over,
});

test('liveness: baseline in-use exes are checked immediately; transition-observed ones are not', () => {
    let t = createLivenessTracking();
    t = trackInUse(t, ['zombie.exe'], 1000, true);      // already in-use at baseline
    t = trackInUse(t, ['zombie.exe', 'fresh.exe'], 4000, false); // fresh acquisition observed
    assert.deepEqual(exesNeedingLivenessCheck(t, 4000), ['zombie.exe']);
});

test('liveness: continuous in-use beyond 30 min becomes suspicious; a release resets the clock', () => {
    let t = createLivenessTracking();
    t = trackInUse(t, ['long.exe'], 0, false);
    assert.deepEqual(exesNeedingLivenessCheck(t, CONTINUOUS_IN_USE_CHECK_MS), [], 'exactly 30 min is not yet "longer than"');
    assert.deepEqual(exesNeedingLivenessCheck(t, CONTINUOUS_IN_USE_CHECK_MS + 1), ['long.exe']);
    // released → continuity broken → re-acquire starts a new clock
    t = trackInUse(t, [], CONTINUOUS_IN_USE_CHECK_MS + 2000, false);
    t = trackInUse(t, ['long.exe'], CONTINUOUS_IN_USE_CHECK_MS + 4000, false);
    assert.deepEqual(exesNeedingLivenessCheck(t, CONTINUOUS_IN_USE_CHECK_MS + 5000), []);
});

test('liveness: checks are throttled to one per exe per 60 s', () => {
    let t = createLivenessTracking();
    t = trackInUse(t, ['zombie.exe'], 0, true);
    assert.deepEqual(exesNeedingLivenessCheck(t, 1000), ['zombie.exe']);
    t = recordChecks(t, ['zombie.exe'], 1000);
    assert.deepEqual(exesNeedingLivenessCheck(t, 1000 + LIVENESS_CHECK_INTERVAL_MS - 1), []);
    assert.deepEqual(exesNeedingLivenessCheck(t, 1000 + LIVENESS_CHECK_INTERVAL_MS), ['zombie.exe']);
});

test('liveness: dead NonPackaged entries are dropped (released); packaged entries never touched', () => {
    const zombie = npEntry('C:\\apps\\Zombie.exe');
    const alive = npEntry('C:\\apps\\Zoom.exe');
    const packagedTeams = {
        key: 'MSTeams_8wekyb3d8bbwe', rawChildKey: 'MSTeams_8wekyb3d8bbwe', hive: 'HKCU',
        packaged: true, inUse: true,
    };
    const { snapshot, dropped } = dropDeadEntries(
        { mic: [zombie, alive, packagedTeams], webcam: [] },
        new Set(['zombie.exe', 'msteams_8wekyb3d8bbwe']), // packaged key must be immune
    );
    assert.deepEqual(dropped, ['zombie.exe']);
    assert.deepEqual(snapshot.mic.map((e) => e.packaged ? e.key : e.exePath),
        ['C:\\apps\\Zoom.exe', 'MSTeams_8wekyb3d8bbwe']);
});

test('liveness: inUseNonPackagedExes lowercases basenames and skips packaged/idle entries', () => {
    const snap = {
        mic: [npEntry('C:\\apps\\Zoom.exe'), npEntry('C:\\x\\Idle.exe', { inUse: false }),
            { key: 'MSTeams_x', rawChildKey: 'MSTeams_x', hive: 'HKCU', packaged: true, inUse: true }],
        webcam: [npEntry('C:\\apps\\Cam.exe')],
    };
    assert.deepEqual(inUseNonPackagedExes(snap).sort(), ['cam.exe', 'zoom.exe']);
});

// ── R4: churn quarantine — pure module ────────────────────────────────────────────────────

const {
    createChurnState, recordTransitions, transitionsBetween, isQuarantined, activeQuarantines,
    dropQuarantinedEntries, claimantKey, DEFAULT_CHURN_CONFIG,
} = await load('churnQuarantine.js');

test('churn: exceeding 6 transitions inside a rolling 60 s window quarantines for 10 min', () => {
    let s = createChurnState();
    // 6 transitions: at the limit, NOT quarantined yet.
    for (let i = 0; i < 6; i++) s = recordTransitions(s, ['smartbyte.exe'], 1000 + i * 5000);
    assert.equal(isQuarantined(s, 'smartbyte.exe', 31_000), false);
    // 7th transition inside the window → quarantined.
    s = recordTransitions(s, ['smartbyte.exe'], 32_000);
    assert.equal(isQuarantined(s, 'smartbyte.exe', 32_001), true);
    assert.deepEqual(activeQuarantines(s, 32_001), [{ claimant: 'smartbyte.exe', untilMs: 32_000 + DEFAULT_CHURN_CONFIG.quarantineMs }]);
    // Quarantine expires after 10 min.
    assert.equal(isQuarantined(s, 'smartbyte.exe', 32_000 + DEFAULT_CHURN_CONFIG.quarantineMs + 1), false);
});

test('churn: transitions outside the rolling window do not accumulate', () => {
    let s = createChurnState();
    for (let i = 0; i < 20; i++) s = recordTransitions(s, ['slow.exe'], i * 61_000); // 1 per 61 s
    assert.equal(isQuarantined(s, 'slow.exe', 20 * 61_000), false);
});

test('churn: constants are injectable', () => {
    const cfg = { maxTransitions: 2, windowMs: 10_000, quarantineMs: 5000 };
    let s = createChurnState();
    s = recordTransitions(s, ['x.exe'], 0, cfg);
    s = recordTransitions(s, ['x.exe'], 1000, cfg);
    s = recordTransitions(s, ['x.exe'], 2000, cfg);
    assert.equal(isQuarantined(s, 'x.exe', 2001), true);
    assert.equal(isQuarantined(s, 'x.exe', 2000 + 5001), false);
});

test('churn: transitionsBetween reports flips in both directions', () => {
    assert.deepEqual(transitionsBetween(['a', 'b'], ['b', 'c']).sort(), ['a', 'c']);
    assert.deepEqual(transitionsBetween([], []), []);
});

test('churn: quarantined in-use entries are excluded from the snapshot the catalog sees', () => {
    const cfg = { maxTransitions: 1, windowMs: 60_000, quarantineMs: 600_000 };
    let s = createChurnState();
    s = recordTransitions(s, ['churny.exe'], 0, cfg);
    s = recordTransitions(s, ['churny.exe'], 1000, cfg);
    const churny = npEntry('C:\\apps\\Churny.exe');
    const zoom = npEntry('C:\\apps\\Zoom.exe');
    const out = dropQuarantinedEntries({ mic: [churny, zoom], webcam: [churny] }, s, 2000);
    assert.deepEqual(out.mic.map((e) => e.exePath), ['C:\\apps\\Zoom.exe']);
    assert.deepEqual(out.webcam, []);
});

test('churn: claimantKey collapses versioned NonPackaged paths and lowercases PFNs', () => {
    assert.equal(claimantKey(npEntry('C:\\a\\app-1.0.1\\Aqua Voice.exe')), 'aqua voice.exe');
    assert.equal(claimantKey(npEntry('C:\\a\\app-1.0.2\\Aqua Voice.exe')), 'aqua voice.exe');
    assert.equal(claimantKey({ key: 'MSTeams_8wekyb3d8bbwe', packaged: true }), 'msteams_8wekyb3d8bbwe');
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

test('churn: exemptClaimants keeps the active session app visible despite quarantine (review P2)', () => {
    const cfg = { maxTransitions: 1, windowMs: 60_000, quarantineMs: 600_000 };
    let s = createChurnState();
    s = recordTransitions(s, ['zoom.exe'], 0, cfg);
    s = recordTransitions(s, ['zoom.exe'], 1000, cfg);
    assert.equal(isQuarantined(s, 'zoom.exe', 2000), true);
    const zoom = npEntry('C:\\apps\\Zoom.exe');
    const without = dropQuarantinedEntries({ mic: [zoom], webcam: [] }, s, 2000);
    assert.deepEqual(without.mic, [], 'no exemption: quarantine drops the entry');
    const withExempt = dropQuarantinedEntries({ mic: [zoom], webcam: [] }, s, 2000, new Set(['zoom.exe']));
    assert.equal(withExempt.mic.length, 1, 'exempt claimant survives quarantine');
});

// ── Host-level adapter tests (review P1/P2): minimal harness — a bare MeetingDetector
// instance with injected provider/host/liveness-check stubs; no polling, no Electron. ──────

const { MeetingDetector, POLL_INTERVAL_MS } = await import(pathToFileURL(path.resolve(base, '..', 'MeetingDetector.js')).href);
const { createInitialState, reduceDetector } = await load('meetingDetectorCore.js');
const { activeQuarantines: hostActiveQuarantines } = await load('churnQuarantine.js');

const RESOLVED = {
    enabled: true, mode: 'ask', countdownSec: 10, promptSurface: 'window', ignoredApps: [],
    endGraceSec: 25, minSessionSec: 120, cooldownMin: 10, dwellSec: 12,
};

function makeDetector({ recordingActive = false, config = RESOLVED } = {}) {
    const detector = new MeetingDetector();
    const emitted = [];
    detector.on('end-meeting-requested', () => emitted.push('end-meeting-requested'));
    detector.host = {
        isRecordingActive: () => recordingActive,
        broadcast: () => {},
        updateTrayMenu: () => {},
        getSettings: () => config,
        persistSetting: () => {},
    };
    detector.state = createInitialState(config);
    // Liveness shell-out stub: tests override; default screams if unexpectedly invoked.
    detector.checkProcessesAlive = async (exes) => {
        throw new Error(`unexpected liveness check for ${exes.join(',')}`);
    };
    return { detector, emitted };
}

function cleanup(detector) {
    for (const t of detector.timers.values()) clearTimeout(t);
    detector.timers.clear();
    if (detector.pollTimer) { clearInterval(detector.pollTimer); detector.pollTimer = null; }
}

const zoomInUse = (over = {}) => ({
    key: 'C:#apps#Zoom.exe', rawChildKey: 'NonPackaged\\C:#apps#Zoom.exe', hive: 'HKCU',
    packaged: false, exePath: 'C:\\apps\\Zoom.exe', inUse: true,
    lastStartMs: Date.now() - 60_000, ...over,
});
const zoomReleased = () => zoomInUse({ inUse: false, lastStopMs: Date.now() });

test('P1: a cached dead verdict does not survive a continuity break — relaunch is not dropped', async () => {
    const { detector } = makeDetector();
    let snap = { mic: [zoomInUse()], webcam: [] };
    detector.provider = { scanOnce: async () => snap };
    let checks = 0;
    detector.checkProcessesAlive = async (exes) => { checks++; return new Map(exes.map((e) => [e, false])); };

    // 1. Baseline scan: zombie leaf in-use, process dead → checked, cached dead, dropped.
    detector.baselineScanPending = true;
    await detector.scanAndDispatch();
    assert.equal(checks, 1);
    assert.equal(detector.lastAliveResult.get('zoom.exe'), false);
    assert.ok(detector.livenessDrops.has('zoom.exe'));
    assert.equal(detector.state.holding['zoom'], undefined, 'zombie leaf dropped from eligibility');

    // 2. Continuity break: the relaunched app does a brief acquire/release → leaf not in-use
    //    → the stale dead verdict (and drop record) must be pruned.
    snap = { mic: [zoomReleased()], webcam: [] };
    await detector.scanAndDispatch();
    assert.equal(detector.lastAliveResult.has('zoom.exe'), false, 'dead cache pruned on continuity break');
    assert.equal(detector.livenessDrops.has('zoom.exe'), false, 'drop record pruned on continuity break');

    // 3. Fresh REAL acquisition: transition-observed → not suspicious → no check, and the
    //    leaf must NOT be dropped on the stale verdict.
    snap = { mic: [zoomInUse({ lastStartMs: Date.now() })], webcam: [] };
    await detector.scanAndDispatch();
    assert.equal(checks, 1, 'fresh transition-observed acquisition is not re-checked');
    assert.ok(detector.state.holding['zoom'], 'live acquisition after relaunch is detected, not dropped');
    cleanup(detector);
});

test('P2: quarantining the active session\'s own app does not synthesize a mic release', async () => {
    const cfg = { ...RESOLVED, minSessionSec: 0 };
    const { detector, emitted } = makeDetector({ recordingActive: true, config: cfg });
    // Drive the pure core to a recording-auto session for Zoom, then install that state.
    let r = reduceDetector(createInitialState(cfg), {
        type: 'poll', nowMs: 0, coldStart: false,
        candidates: [{ appId: 'zoom', appName: 'Zoom', category: 'meeting' }],
    });
    r = reduceDetector(r.state, { type: 'timer-fired', nowMs: 12000, timerId: 'dwell' });
    r = reduceDetector(r.state, { type: 'user-response', nowMs: 15000, action: 'start', detectionId: r.state.prompt.detectionId });
    detector.state = r.state;
    assert.equal(detector.state.phase, 'recording-auto');

    // Flap Zoom across the churn threshold (>6 transitions inside the rolling 60 s window).
    let snap;
    detector.provider = { scanOnce: async () => snap };
    for (let i = 0; i < 10; i++) {
        snap = i % 2 === 0 ? { mic: [zoomInUse()], webcam: [] } : { mic: [zoomReleased()], webcam: [] };
        await detector.scanAndDispatch();
    }
    assert.ok(
        hostActiveQuarantines(detector.churn, Date.now()).some((q) => q.claimant === 'zoom.exe'),
        'churn threshold crossed: zoom.exe is quarantined',
    );
    // Session app genuinely IN USE while quarantined: it must stay visible to release/flap
    // detection — flap protection returns to recording-auto instead of grace running out.
    snap = { mic: [zoomInUse()], webcam: [] };
    await detector.scanAndDispatch();
    await detector.scanAndDispatch();
    assert.equal(detector.state.phase, 'recording-auto', 'no synthesized release for the session app');
    assert.ok(detector.state.session, 'session survives its own quarantine');
    assert.deepEqual(emitted, [], 'recording was never ended');
    cleanup(detector);
});

test('P2: scanAndDispatch is reentrancy-latched — a tick overtaking a slow scan is skipped', async () => {
    const { detector } = makeDetector();
    let calls = 0;
    let releaseFirstScan;
    const hung = new Promise((resolve) => { releaseFirstScan = resolve; });
    detector.provider = { scanOnce: async () => { calls++; return hung; } };

    const first = detector.scanAndDispatch();
    await detector.scanAndDispatch(); // overtaking tick: must return without scanning
    assert.equal(calls, 1, 'second call latched out while the first scan is in flight');

    releaseFirstScan({ mic: [], webcam: [] });
    await first;
    await detector.scanAndDispatch(); // latch released after completion
    assert.equal(calls, 2);
    cleanup(detector);
});

test('P2: diagnose does not report liveness-dropped after the app recovered', async () => {
    const { detector } = makeDetector();
    let snap = { mic: [zoomInUse()], webcam: [] };
    detector.provider = {
        scanOnce: async () => snap,
        scanAllLeaves: async () => snap,
    };
    detector.checkProcessesAlive = async (exes) => new Map(exes.map((e) => [e, false]));

    // Zombie drop: while the leaf is dropped, diagnose reports liveness-dropped (positive control).
    detector.baselineScanPending = true;
    await detector.scanAndDispatch();
    let diag = await detector.getDiagnosticSnapshot();
    assert.equal(diag.leaves.find((l) => l.claimant === 'C:\\apps\\Zoom.exe').suppressReason, 'liveness-dropped');

    // Relaunch: release (continuity break) then a fresh real acquisition.
    snap = { mic: [zoomReleased()], webcam: [] };
    await detector.scanAndDispatch();
    snap = { mic: [zoomInUse({ lastStartMs: Date.now() })], webcam: [] };
    await detector.scanAndDispatch();
    diag = await detector.getDiagnosticSnapshot();
    const leaf = diag.leaves.find((l) => l.claimant === 'C:\\apps\\Zoom.exe');
    assert.notEqual(leaf.suppressReason, 'liveness-dropped', 'drop reason must not outlive recovery');
    assert.equal(leaf.suppressReason, undefined, 'recovered known app has no suppression reason');
    cleanup(detector);
});

test('P2 (round 3): a scan straddling suspend→resume does not consume the post-resume baseline flag', async () => {
    const { detector } = makeDetector();
    let release;
    const hung = new Promise((res) => { release = res; });
    let snap = hung;
    detector.provider = { scanOnce: async () => snap };
    detector.checkProcessesAlive = async (exes) => new Map(exes.map((e) => [e, true]));

    // A scan STARTS non-baseline, then resume sets the flag while it is in flight (the
    // scanInFlight latch guarantees the straddling scan completes first).
    assert.equal(detector.baselineScanPending, false);
    const straddling = detector.scanAndDispatch();
    detector.baselineScanPending = true; // what handleResume() sets mid-await
    release({ mic: [], webcam: [] });
    await straddling;
    assert.equal(detector.baselineScanPending, true,
        'a scan that STARTED non-baseline must not consume the resume baseline flag');

    // The NEXT scan runs as baseline: the resume zombie guard (stale-Start age filter)
    // applies — a 9 h-old in-use leaf is filtered, so it never becomes a candidate.
    snap = { mic: [zoomInUse({ lastStartMs: Date.now() - 9 * 60 * 60 * 1000 })], webcam: [] };
    await detector.scanAndDispatch();
    assert.equal(detector.baselineScanPending, false, 'the baseline scan itself consumed the flag');
    assert.equal(detector.state.holding['zoom'], undefined,
        'zombie guard applied — proof the scan ran on the baseline path');
    assert.equal(detector.state.phase, 'idle');
    cleanup(detector);
});

test('P2-1 (round 4): the host injects POLL_INTERVAL_MS into the core config (init and refreshConfig)', async () => {
    // The core's mic-released grace freshness gate runs on config.pollIntervalMs; without
    // injection it silently falls back to a constant that is only coincidentally equal.
    const detector = new MeetingDetector();
    detector.provider = { scanOnce: async () => ({ mic: [], webcam: [] }) };
    detector.checkProcessesAlive = async (exes) => new Map(exes.map((e) => [e, true]));
    // enabled:false so init's deferred startPolling() (fires in the cold-start scan's
    // .finally, AFTER this test's cleanup) never arms a real interval — a live interval
    // would keep the node --test event loop alive forever.
    const settings = { ...RESOLVED, enabled: false };
    const host = {
        isRecordingActive: () => false,
        broadcast: () => {},
        updateTrayMenu: () => {},
        getSettings: () => settings, // raw resolved settings — no pollIntervalMs field
        persistSetting: () => {},
    };
    try {
        detector.init(host);
        assert.equal(detector.state.config.pollIntervalMs, POLL_INTERVAL_MS,
            'init must wire the real host cadence into the core config');
        // Let the cold-start scan and its .finally(startPolling) settle deterministically.
        await new Promise((r) => setImmediate(r));
        // A settings refresh must not drop it (same spread in refreshConfig).
        detector.refreshConfig();
        assert.equal(detector.state.config.pollIntervalMs, POLL_INTERVAL_MS,
            'refreshConfig must re-inject the cadence');
    } finally {
        cleanup(detector);
    }
});

test('P2-2 (round 4): a BASELINE-started scan straddling suspend→resume does not consume the fresh resume baseline flag', async () => {
    const { detector } = makeDetector();
    let release;
    const hung = new Promise((res) => { release = res; });
    let snap = hung;
    detector.provider = { scanOnce: async () => snap };
    detector.checkProcessesAlive = async (exes) => new Map(exes.map((e) => [e, true]));

    try {
        // The scan STARTS as baseline (post-resume / boot shape)…
        detector.baselineScanPending = true;
        const straddling = detector.scanAndDispatch();
        // …then suspend→resume happens mid-await: handleResume bumps the baseline generation
        // and re-sets the flag. The thawed scan completes with PRE-SUSPEND data.
        detector.handleResume();
        release({ mic: [], webcam: [] });
        await straddling;
        assert.equal(detector.baselineScanPending, true,
            'a baseline-started scan must not consume a baseline flag re-set mid-flight (new generation)');

        // The NEXT scan runs as baseline: the resume zombie guard applies — a 9 h-old in-use
        // leaf is filtered, so it never becomes a candidate — and the flag is consumed.
        snap = { mic: [zoomInUse({ lastStartMs: Date.now() - 9 * 60 * 60 * 1000 })], webcam: [] };
        await detector.scanAndDispatch();
        assert.equal(detector.baselineScanPending, false, 'the post-resume baseline scan consumed the flag');
        assert.equal(detector.state.holding['zoom'], undefined,
            'zombie guard applied — proof the scan ran on the baseline path');
        assert.equal(detector.state.phase, 'idle');
    } finally {
        // handleResume() starts real polling (config.enabled) — cleanup must run even on
        // assertion failure or the live interval hangs the node --test event loop.
        cleanup(detector);
    }
});
