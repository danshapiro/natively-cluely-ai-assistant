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

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('decodeNonPackagedKey turns # back into backslashes', () => {
    assert.equal(
        decodeNonPackagedKey('C:#Users#dan#AppData#Zoom#bin#Zoom.exe'),
        'C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe'
    );
});

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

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

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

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

// ────────────────────────────────────────────────────── baseline-scan zombie guard (addenda 3.1b/3.1d; banner divergence D2) ──────────────────────────────────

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

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const { parseRegQueryOutput, filetimeToEpochMs } = await load('consentStoreParser.js');

const MIC_ROOT = 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';

// Real `reg query <root> /s` shape, VERIFIED against a live capture on the target box on
// 2026-08-10 (reports/regdump-microphone.txt): key-path lines unindented, value rows
// 4-space-indented `Name    REG_TYPE    data` (real spaces, not tabs), REG_QWORD data as
// 0x-hex (BigInt-parseable; zero renders exactly as `0x0`).
const SAMPLE = [
    MIC_ROOT,
    '    Value    REG_SZ    Allow',
    '',
    `${MIC_ROOT}\\Microsoft.WindowsCamera_8wekyb3d8bbwe`,
    '    Value    REG_SZ    Allow',
    '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
    '    LastUsedTimeStop    REG_QWORD    0x1dbf1b2b0000000',
    '',
    `${MIC_ROOT}\\NonPackaged`,
    '',
    `${MIC_ROOT}\\NonPackaged\\C:#Users#dan#AppData#Zoom#bin#Zoom.exe`,
    '    Value    REG_SZ    Allow',
    '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
    '    LastUsedTimeStop    REG_QWORD    0x0',
    '',
].join('\r\n');

test('parseRegQueryOutput extracts packaged and NonPackaged entries with in-use flags', () => {
    const entries = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    assert.equal(entries.length, 2);

    const packaged = entries.find((e) => e.packaged);
    assert.equal(packaged.key, 'Microsoft.WindowsCamera_8wekyb3d8bbwe');
    assert.equal(packaged.inUse, false);
    assert.ok(packaged.lastStopMs > 0);

    const zoom = entries.find((e) => !e.packaged);
    assert.equal(zoom.key, 'C:#Users#dan#AppData#Zoom#bin#Zoom.exe');
    assert.equal(zoom.exePath, 'C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe');
    assert.equal(zoom.inUse, true, 'Start != 0 && Stop == 0 means the mic is held');
    assert.equal(zoom.lastStopMs, undefined);
});

test('parseRegQueryOutput skips the root and the bare NonPackaged container keys', () => {
    const entries = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    assert.ok(entries.every((e) => e.key !== '' && e.key.toLowerCase() !== 'nonpackaged'));
});

test('parseRegQueryOutput returns [] for missing-key error output', () => {
    assert.deepEqual(parseRegQueryOutput('ERROR: The system was unable to find the specified registry key or value.', MIC_ROOT), []);
});

test('consent-only subkey (Value/LastSetTime but NO LastUsedTime*) is skipped — never in-use, never a crash', () => {
    // Observed live 2026-08-10 for pre-consent new Teams: `MSTeams_8wekyb3d8bbwe` holds only
    // `Value REG_SZ Prompt` + `LastSetTime` and ZERO LastUsedTimeStart/Stop values
    // (reports/regdump-microphone.txt).
    const consentOnly = [
        `${MIC_ROOT}\\MSTeams_8wekyb3d8bbwe`,
        '    Value    REG_SZ    Prompt',
        '    LastSetTime    REG_QWORD    0x1dd28917ac4b67c',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(consentOnly, MIC_ROOT);
    assert.equal(entries.length, 0, 'no usage values means never used: skip, do not report in-use');
});

test('Stop==0 without a nonzero Start is NOT in use (hardened rule, addenda 3.1b)', () => {
    // Degenerate/zombie shapes: Start present-but-zero, and Stop-only with no Start.
    const degenerate = [
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Weird.exe`,
        '    LastUsedTimeStart    REG_QWORD    0x0',
        '    LastUsedTimeStop    REG_QWORD    0x0',
        '',
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Odd.exe`,
        '    LastUsedTimeStop    REG_QWORD    0x0',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(degenerate, MIC_ROOT);
    assert.equal(entries.length, 2);
    assert.ok(entries.every((e) => e.inUse === false), 'Stop == 0 alone must never read as in use');
});

test('REG_DWORD timestamps coerce like REG_QWORD (addenda 3.1d: some systems write DWORD)', () => {
    const dword = [
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Zoom.exe`,
        '    LastUsedTimeStart    REG_DWORD    0x1dbf1b2',
        '    LastUsedTimeStop    REG_DWORD    0x0',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(dword, MIC_ROOT);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].inUse, true);
});

test('root-prefix matching requires the EXPANDED HKEY_CURRENT_USER form reg.exe echoes', () => {
    // reg.exe expands `HKCU` to `HKEY_CURRENT_USER` in its output. Matching the abbreviated
    // query string against real output silently yields 0 entries (verified live 2026-08-10) —
    // this pins the invariant that callers pass the expanded root (Task 8 does).
    const abbreviated = MIC_ROOT.replace('HKEY_CURRENT_USER', 'HKCU');
    assert.equal(parseRegQueryOutput(SAMPLE, abbreviated).length, 0);
});

test('filetimeToEpochMs converts via BigInt without precision loss', () => {
    // 2020-01-01T00:00:00Z == FILETIME 132223104000000000 (100 ns ticks since 1601)
    assert.equal(filetimeToEpochMs(132223104000000000n), Date.UTC(2020, 0, 1));
    assert.equal(filetimeToEpochMs(0n), -11644473600000);
});

// ────── R1/R10: hive tagging + the 24H2 NonPackaged\Executables alternate shape ───────────

test('parser records the queried hive on every entry (default HKCU, explicit HKLM)', () => {
    const cu = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    assert.ok(cu.length > 0);
    assert.ok(cu.every((e) => e.hive === 'HKCU'));
    const HKLM_ROOT = MIC_ROOT.replace('HKEY_CURRENT_USER', 'HKEY_LOCAL_MACHINE');
    const lm = parseRegQueryOutput(SAMPLE.split(MIC_ROOT).join(HKLM_ROOT), HKLM_ROOT, 'HKLM');
    assert.ok(lm.length > 0);
    assert.ok(lm.every((e) => e.hive === 'HKLM'));
});

test('parser preserves the raw child key path for diagnostics', () => {
    const entries = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    const zoom = entries.find((e) => !e.packaged);
    assert.equal(zoom.rawChildKey, 'NonPackaged\\C:#Users#dan#AppData#Zoom#bin#Zoom.exe');
});

test('alt 24H2 shape NonPackaged\\Executables\\<bare.exe> is modeled explicitly (addenda 3.1e/3.1f)', () => {
    const alt = [
        `${MIC_ROOT}\\NonPackaged\\Executables`,
        '',
        `${MIC_ROOT}\\NonPackaged\\Executables\\chrome.exe`,
        '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
        '    LastUsedTimeStop    REG_QWORD    0x0',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(alt, MIC_ROOT);
    assert.equal(entries.length, 1, 'the bare Executables container is skipped; its child is kept');
    assert.equal(entries[0].packaged, false);
    assert.equal(entries[0].key, 'chrome.exe');
    assert.equal(entries[0].exePath, 'chrome.exe', 'bare exe NAME, not a #-encoded path');
    assert.equal(entries[0].inUse, true);
    // The bare name classifies like any decoded path (basename matching).
    const c = classifyEntry(entries[0]);
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'chrome');
});

// ────── R2: dynamic Teams PFN injection (catalog stays pure) ──────────────────────────────

test('classifyEntry matches the runtime-resolved Teams PFN exactly, before substrings', () => {
    // A hypothetical future PFN that no substring would catch.
    const weird = entry({ key: 'SomeFutureTeams_zzz123abc456', packaged: true });
    assert.equal(classifyEntry(weird).kind, 'unknown', 'substring fallback alone cannot match');
    const c = classifyEntry(weird, { teamsPfn: 'SomeFutureTeams_zzz123abc456' });
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'teams');
});

test('classifyEntry substring fallback still works when no PFN is resolved or it mismatches', () => {
    const teams = entry({ key: 'MSTeams_8wekyb3d8bbwe', packaged: true });
    assert.equal(classifyEntry(teams, undefined).appId, 'teams');
    assert.equal(classifyEntry(teams, { teamsPfn: 'MSTeams_othermachine1' }).appId, 'teams');
});

test('eligibleCandidates passes the catalog config through', () => {
    const snap = { mic: [entry({ key: 'FutureTeams_zzz123abc456', packaged: true })], webcam: [] };
    assert.deepEqual(eligibleCandidates(snap), []);
    const out = eligibleCandidates(snap, undefined, { teamsPfn: 'FutureTeams_zzz123abc456' });
    assert.equal(out.length, 1);
    assert.equal(out[0].appId, 'teams');
});

// ────── R4: Windows Hello exclusion ───────────────────────────────────────────────────────

test('Microsoft.BioEnrollment (Windows Hello) classifies as denied (addenda 3.1e)', () => {
    const c = classifyEntry(entry({ key: 'Microsoft.BioEnrollment_cw5n1h2txyewy', packaged: true }));
    assert.equal(c.kind, 'denied');
});
