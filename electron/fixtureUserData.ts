import { app } from 'electron';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

// Dev-only "fixture playback mode" userData isolation.
//
// MUST be imported in main.ts immediately AFTER "./appIdentity" (which
// unconditionally rebinds userData to <appData>/Iago at module scope) and
// BEFORE any module that reads userData at load time — most importantly
// CredentialsManager, whose credentials.enc/.fallback.enc/.salt paths are
// computed at module scope, and app.requestSingleInstanceLock(), whose lock
// is per-userData-path. Redirecting userData here gives fixture runs:
//   - their own single-instance lock (a fixture run no longer exits with
//     "Another instance is already running" when the user's installed Iago
//     is open),
//   - their own DB / settings / credentials (hermetic — a fixture run can
//     never read or, worse, WRITE the real app's stored credentials via
//     paths like getSttProvider()'s self-heal saveCredentials()).
//
// Gating duplicates captureFactory.isFixtureMode() (env vars + !isPackaged)
// instead of importing it: captureFactory pulls in MicrophoneCapture /
// SystemAudioCapture, whose module scope loads the native Rust module —
// far too heavy (and needlessly risky) this early in startup.
//
// NOTE: because this runs before main.ts's dotenv.config() call, the
// IAGO_FIXTURE_* variables must be REAL environment variables (set in the
// shell, as in the documented PowerShell flow) — .env entries are loaded
// too late to drive this override.
if (!app.isPackaged && process.env.IAGO_FIXTURE_MIC && process.env.IAGO_FIXTURE_SPEAKER) {
    const fixtureUserData = process.env.IAGO_FIXTURE_USER_DATA
        || path.join(os.tmpdir(), 'iago-fixture-userdata');
    try {
        fs.mkdirSync(fixtureUserData, { recursive: true });
    } catch (e) {
        console.error(`[FixtureUserData] Failed to create fixture userData dir "${fixtureUserData}":`, e);
    }
    app.setPath('userData', fixtureUserData);
    console.log(`[FixtureUserData] Fixture mode: userData redirected to ${fixtureUserData}`);
}
