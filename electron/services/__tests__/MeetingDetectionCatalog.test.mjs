import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { decodeNonPackagedKey, classifyEntry, eligibleCandidates, MAX_BASELINE_START_AGE_MS } = await load('appCatalog.js');

function entry(over = {}) {
    return { key: '', packaged: false, inUse: true, ...over };
}
function nonPackaged(exePath, over = {}) {
    return entry({ key: exePath.replace(/\\/g, '#'), exePath, ...over });
}

// ────────────────────────────────────────────────────────────────────────────────────

test('decodeNonPackagedKey turns # back into backslashes', () => {
    assert.equal(
        decodeNonPackagedKey('C:#Users#dan#AppData#Zoom#bin#Zoom.exe'),
        'C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe'
    );
});

// ────────────────────────────────────────────────────────────────────────────────────

test('zoom.exe classifies as meeting category', () => {
    const c = classifyEntry(nonPackaged('C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe'));
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'zoom');
    assert.equal(c.appName, 'Zoom');
    assert.equal(c.category, 'meeting');
    assert.equal(c.requiresSecondSignal, false);
});

test('classic and new Teams exe names classify as Teams', () => {
    for (const exe of ['ms-teams.exe', 'Teams.exe']) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known');
        assert.equal(c.appId, 'teams');
        assert.equal(c.category, 'meeting');
    }
});

test('packaged new Teams PFN classifies as Teams', () => {
    const c = classifyEntry(entry({ key: 'MSTeams_8wekyb3d8bbwe', packaged: true }));
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'teams');
});

test('slack.exe is huddle category', () => {
    const c = classifyEntry(nonPackaged('C:\\apps\\slack.exe'));
    assert.equal(c.kind, 'known');
    assert.equal(c.category, 'huddle');
    assert.equal(c.appId, 'slack');
});

test('discord variants are call category and require a second signal', () => {
    for (const exe of ['Discord.exe', 'DiscordPTB.exe', 'DiscordCanary.exe']) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known');
        assert.equal(c.category, 'call');
        assert.equal(c.appId, 'discord');
        assert.equal(c.requiresSecondSignal, true);
    }
});

test('browsers classify as meeting category', () => {
    for (const [exe, id] of [['chrome.exe', 'chrome'], ['msedge.exe', 'msedge'], ['brave.exe', 'brave'], ['Arc.exe', 'arc'], ['firefox.exe', 'firefox']]) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known', exe);
        assert.equal(c.appId, id);
        assert.equal(c.category, 'meeting');
    }
});

test('deny-listed apps classify as denied', () => {
    for (const exe of ['obs64.exe', 'Code.exe', 'cursor.exe', 'Iago.exe', 'wisprflow.exe', 'loom.exe', 'loom-recorder-production.exe', 'devenv.exe']) {
        assert.equal(classifyEntry(nonPackaged(`C:\\apps\\${exe}`)).kind, 'denied', exe);
    }
});

test('live-observed deny basenames classify as denied (incl. a basename with a space)', () => {
    // Real paths observed 2026-08-10 (reports/regdump-microphone.txt).
    for (const p of [
        'C:\\Users\\dan\\AppData\\Local\\aqua-voice\\app-0.18.2\\Aqua Voice.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\Winpepper\\Winpepper.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\granola\\Granola.exe',
        'C:\\Users\\dan\\AppData\\Local\\meetily-frontend\\meetily-frontend-app.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\Loom\\resources\\binaries\\loom-recorder-production.exe',
    ]) {
        assert.equal(classifyEntry(nonPackaged(p)).kind, 'denied', p);
    }
});

test('packaged ChatGPT/Claude PFNs classify as denied (deny-by-exe cannot express MSIX apps)', () => {
    // Exact PFN child keys observed live 2026-08-10 (reports/regdump-microphone.txt).
    for (const key of ['OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0', 'Claude_pzs8sxrjxfjjc']) {
        assert.equal(classifyEntry(entry({ key, packaged: true })).kind, 'denied', key);
    }
});

test('unrecognized exe classifies as unknown with exeName', () => {
    const c = classifyEntry(nonPackaged('C:\\games\\SomeGame.exe'));
    assert.equal(c.kind, 'unknown');
    assert.equal(c.exeName, 'somegame.exe');
});

test('unrecognized PFN classifies as unknown', () => {
    assert.equal(classifyEntry(entry({ key: 'RandomVendor.App_abc123', packaged: true })).kind, 'unknown');
});

// ────────────────────────────────────────────────────────────────────────────

test('idle Discord (mic only) is NOT an eligible candidate', () => {
    const snap = { mic: [nonPackaged('C:\\apps\\Discord.exe')], webcam: [] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('Discord with webcam in use IS eligible (second signal)', () => {
    const snap = {
        mic: [nonPackaged('C:\\apps\\Discord.exe')],
        webcam: [nonPackaged('C:\\apps\\Discord.exe')],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], { appId: 'discord', appName: 'Discord', category: 'call' });
});

test('Discord webcam without mic is not eligible', () => {
    const snap = { mic: [], webcam: [nonPackaged('C:\\apps\\Discord.exe')] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('mic entries not in use are ignored', () => {
    const snap = { mic: [nonPackaged('C:\\apps\\Zoom.exe', { inUse: false, lastStopMs: 1000 })], webcam: [] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('eligibleCandidates dedupes by appId and skips denied/unknown', () => {
    const snap = {
        mic: [
            nonPackaged('C:\\a\\Zoom.exe'),
            nonPackaged('C:\\b\\Zoom.exe'),
            nonPackaged('C:\\apps\\obs64.exe'),
            nonPackaged('C:\\games\\SomeGame.exe'),
        ],
        webcam: [],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.equal(out[0].appId, 'zoom');
});

test('versioned install paths (app-x.y.z) dedupe to one candidate by decoded basename', () => {
    // NonPackaged keys accumulate one entry PER INSTALLED VERSION and stale versions are never
    // cleaned (observed live 2026-08-10: 36 versioned keys for one product). Classification
    // keys on the decoded exe basename, and dedupe keys on appId.
    const snap = {
        mic: [
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.1\\Zoom.exe'),
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.2\\Zoom.exe'),
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.3\\Zoom.exe'),
        ],
        webcam: [],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.equal(out[0].appId, 'zoom');
});

// ────────────────── baseline-scan zombie guard (addenda 3.1b/3.1d; banner divergence D2) ──────────────

test('baseline scans drop in-use entries whose Start is stale (zombie Stop==0 leaves)', () => {
    const nowMs = 1_000_000_000_000;
    const stale = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 });
    assert.deepEqual(eligibleCandidates({ mic: [stale], webcam: [] }, { nowMs }), []);
});

test('baseline scans keep recent-Start entries; steady-state polls never filter by age', () => {
    const nowMs = 1_000_000_000_000;
    const recent = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - 60_000 });
    assert.equal(eligibleCandidates({ mic: [recent], webcam: [] }, { nowMs }).length, 1);
    const stale = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 });
    assert.equal(eligibleCandidates({ mic: [stale], webcam: [] }).length, 1,
        'no baseline arg = transition-observed acquisition: age never filters');
});

test('the baseline guard also applies to the webcam second signal', () => {
    const nowMs = 1_000_000_000_000;
    const snap = {
        mic: [nonPackaged('C:\\apps\\Discord.exe', { lastStartMs: nowMs - 1000 })],
        webcam: [nonPackaged('C:\\apps\\Discord.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 })],
    };
    assert.deepEqual(eligibleCandidates(snap, { nowMs }), [], 'a zombie webcam leaf must not satisfy the second signal');
});
