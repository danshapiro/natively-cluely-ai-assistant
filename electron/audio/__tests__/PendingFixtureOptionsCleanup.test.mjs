// Regression test for the asymmetric stale-state cleanup bug (Part C review,
// fixture-mode only): captureFactory.ts's pendingStartOffsetBytes/
// pendingResolvedDeviceId (populated via setPendingFixtureStartOffsetBytes/
// setPendingFixtureResolvedDeviceId at the top of discoveryOpenStt's fixture
// branch, electron/main.ts) are set synchronously BEFORE the async rebind
// calls -- which can bail without ever constructing a capture (_isQuitting,
// stale generation, mutex flags). A bailed cycle used to leave stale offset/
// deviceId in the module-level map, silently applying to the NEXT fixture
// capture constructed for that channel.
//
// Precedent: discoveryPendingPreroll[side] is explicitly nulled in
// dispatchWinnerFailed and stopDiscoveryProbes (main.ts) for exactly this
// leak class. This fix mirrors that clearing for the fixture-only pending
// options via a new captureFactory.clearPendingFixtureOptions(channel).
//
// Strategy (matches this directory's existing precedent -- e.g.
// DiscoveryGenerationGuard.test.mjs): part 1 is an executable test against
// the compiled captureFactory.js (headless-constructable: set/take/clear are
// plain module-level functions with no Electron dependency). Part 2 is a
// brace-matched static-source assertion that main.ts's dispatchWinnerFailed
// and stopDiscoveryProbes actually call the new clear function -- main.ts
// itself cannot be imported/instantiated headless.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distRoot = path.resolve(__dirname, '../../../dist-electron/electron/audio');

const {
    setPendingFixtureStartOffsetBytes,
    setPendingFixtureResolvedDeviceId,
    clearPendingFixtureOptions,
    takePendingFixtureOptions,
} = await import(path.join(distRoot, 'captureFactory.js'));

// ─── Part 1: executable behavior ────────────────────────────────────────

test('clearPendingFixtureOptions: clears both pending offset and resolvedDeviceId for the given channel', () => {
    setPendingFixtureStartOffsetBytes('mic', 1234);
    setPendingFixtureResolvedDeviceId('mic', 'mic-device-id');

    clearPendingFixtureOptions('mic');

    const micOpts = takePendingFixtureOptions('mic');
    assert.equal(micOpts.startOffsetBytes, undefined, 'startOffsetBytes must be cleared, not survive to the next construction');
    assert.equal(micOpts.resolvedDeviceId, undefined, 'resolvedDeviceId must be cleared, not survive to the next construction');
});

test('clearPendingFixtureOptions: clearing one channel does not affect the other channel\'s pending options', () => {
    setPendingFixtureStartOffsetBytes('mic', 1111);
    setPendingFixtureResolvedDeviceId('mic', 'mic-device-id');
    setPendingFixtureStartOffsetBytes('system', 2222);
    setPendingFixtureResolvedDeviceId('system', 'system-device-id');

    clearPendingFixtureOptions('mic');

    const systemOpts = takePendingFixtureOptions('system');
    assert.equal(systemOpts.startOffsetBytes, 2222, 'clearing mic must not clear the system channel');
    assert.equal(systemOpts.resolvedDeviceId, 'system-device-id', 'clearing mic must not clear the system channel');
});

test('clearPendingFixtureOptions: idempotent when nothing is pending for the channel', () => {
    // Nothing set for 'system' at this point in isolation would be ideal, but
    // module-level state may carry over between tests in this file -- so
    // explicitly clear first, then assert a second clear is a harmless no-op.
    clearPendingFixtureOptions('system');
    assert.doesNotThrow(() => clearPendingFixtureOptions('system'));
    const opts = takePendingFixtureOptions('system');
    assert.equal(opts.startOffsetBytes, undefined);
    assert.equal(opts.resolvedDeviceId, undefined);
});

// ─── Part 2: static-source wiring assertions on main.ts ─────────────────

const mainTsPath = path.resolve(__dirname, '../../../electron/main.ts');
const src = readFileSync(mainTsPath, 'utf8');

/** Brace-matched extraction of a class method body, by name. */
function extractMethodBody(source, methodName) {
    const sigRe = new RegExp(`(?:private|public)\\s+${methodName}\\s*\\([^)]*\\)\\s*:\\s*[\\w<>\\[\\], |]+\\s*\\{`);
    const m = sigRe.exec(source);
    assert.ok(m, `could not locate ${methodName} signature in main.ts`);
    let i = m.index + m[0].length;
    let depth = 1;
    const start = i;
    while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
    }
    assert.equal(depth, 0, `unbalanced braces while extracting ${methodName}`);
    return source.slice(start, i - 1);
}

test('captureFactory imports include clearPendingFixtureOptions', () => {
    assert.match(
        src,
        /import\s*\{[^}]*clearPendingFixtureOptions[^}]*\}\s*from\s*'\.\/audio\/captureFactory'/,
        'main.ts must import clearPendingFixtureOptions from ./audio/captureFactory',
    );
});

test('dispatchWinnerFailed (inside discoveryOpenStt) clears pending fixture options for the side\'s channel, mirroring discoveryPendingPreroll', () => {
    const openSttBody = extractMethodBody(src, 'discoveryOpenStt');
    const dispatchWinnerFailedMatch = /const\s+dispatchWinnerFailed\s*=\s*\(err:[^)]*\)\s*=>\s*\{([\s\S]*?)\n {4}\};/.exec(openSttBody);
    assert.ok(dispatchWinnerFailedMatch, 'could not locate dispatchWinnerFailed body in discoveryOpenStt');
    const body = dispatchWinnerFailedMatch[1];

    assert.match(
        body,
        /this\.discoveryPendingPreroll\[side\]\s*=\s*null/,
        'sanity check: dispatchWinnerFailed must still clear discoveryPendingPreroll[side] (existing precedent)',
    );
    assert.match(
        body,
        /clearPendingFixtureOptions\s*\(\s*side\s*===\s*'mic'\s*\?\s*'mic'\s*:\s*'system'\s*\)/,
        'dispatchWinnerFailed must clear pending fixture options for the correct channel (mic->mic, speaker->system) so a bailed rebind cannot leak stale offset/deviceId into the next fixture capture for this channel',
    );
});

test('stopDiscoveryProbes clears pending fixture options for every torn-down side, mirroring discoveryPendingPreroll', () => {
    const body = extractMethodBody(src, 'stopDiscoveryProbes');

    assert.match(
        body,
        /this\.discoveryPendingPreroll\[s\]\s*=\s*null/,
        'sanity check: stopDiscoveryProbes must still clear discoveryPendingPreroll[s] (existing precedent)',
    );
    assert.match(
        body,
        /clearPendingFixtureOptions\s*\(\s*s\s*===\s*'mic'\s*\?\s*'mic'\s*:\s*'system'\s*\)/,
        'stopDiscoveryProbes must clear pending fixture options for the correct channel (mic->mic, speaker->system) for every side it tears down',
    );
});
