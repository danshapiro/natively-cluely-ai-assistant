// MicUsageProvider implementations (research doc §3.1).
//
// Phase 1: polling by shelling out to `reg.exe query <root> /s` — zero native code, zero
// new dependencies. The exec function is injected for unit tests.
//
// NATIVE WATCHER SEAM: a later phase replaces WindowsConsentStorePoller with a native
// RegNotifyChangeKeyValue watcher (one-shot registration re-armed after every hit;
// watchSubtree=TRUE; REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME |
// REG_NOTIFY_THREAD_AGNOSTIC — mandatory from libuv threadpools; coarse notification, so
// re-enumerate subkeys on wake; keep a 2–5 s safety poll). It implements the same
// MicUsageProvider interface, so neither MeetingDetector.ts nor the core changes.

import { execFile } from 'child_process';
import type { MicUsageProvider, UsageSnapshot } from './types';
import { isConsentDenied, parseGlobalConsentValues, parseRegQueryOutput } from './consentStoreParser';

// FOUR roots (compliance fix R1; addenda 3.1d "Read FOUR keys: {HKCU,HKLM} × {microphone,
// webcam}" — services and some packaged apps record ONLY under HKLM, Nudge #119/#124; HKLM
// read needs no elevation). This remediates the former banner divergence D1.
const CONSENT_STORE_PATH = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore';
export const MIC_ROOT = `HKEY_CURRENT_USER\\${CONSENT_STORE_PATH}\\microphone`;
export const WEBCAM_ROOT = `HKEY_CURRENT_USER\\${CONSENT_STORE_PATH}\\webcam`;
export const MIC_ROOT_HKLM = `HKEY_LOCAL_MACHINE\\${CONSENT_STORE_PATH}\\microphone`;
export const WEBCAM_ROOT_HKLM = `HKEY_LOCAL_MACHINE\\${CONSENT_STORE_PATH}\\webcam`;

export type RegQueryFn = (rootKeyPath: string) => Promise<string>;

// Missing-key discrimination is PER-ROOT (review round 2, P2). reg.exe's exit codes are
// 0/1 ONLY, and it localizes its stderr messages — so on exit 1 with empty stdout,
// missing-key and access-denied (and hive-load failures) are locale-independently
// INDISTINGUISHABLE. Residual trade, documented: perfect discrimination is impossible, so
// each root errs toward its safe side.
// - HKLM roots: absence is expected and legitimate (addenda 3.1e: HKLM present-but-empty or
//   absent on real machines) → exit 1 + empty stdout is accepted as an empty success
//   (quiet). The rare ACL-denied HKLM root reads as empty — acceptable: HKLM is
//   supplementary coverage, and failing every scan for it would blind the primary HKCU
//   signal.
// - HKCU roots: the ConsentStore MUST exist on any normal system → exit 1 + empty stdout is
//   treated as a scan FAILURE so it degrades LOUDLY into the cannot-detect path (R7:
//   silently reading an ACL-denied HKCU root as "no entries" fakes a mic release for every
//   held session).
// - The English "unable to find the specified registry key" stderr message stays an accept
//   for BOTH roots (a genuinely missing HKCU key on English systems is still an empty
//   success).
export function isMissingKeyRegResult(
    rootKeyPath: string,
    exitCode: number | string | null | undefined,
    stdout: string,
    stderr: string,
): boolean {
    if (/unable to find the specified registry key/i.test(stderr)) return true;
    const absenceExpected = /^HKEY_LOCAL_MACHINE\\/i.test(rootKeyPath);
    return absenceExpected && exitCode === 1 && stdout.trim() === '';
}

// timeout (review round 2 P1, tightened round 3 P1): a wedged reg.exe would otherwise hang
// the Promise.all in scan() forever — the scanInFlight latch never clears, every subsequent
// tick returns at the latch, and no scanHealth:'failed' poll ever reaches the core,
// bypassing the F1 cannot-detect signal entirely. With the timeout, the kill surfaces as
// err → reject → scanFailed → designed blindness path.
//
// BOUND (round 3): this MUST stay below the endGraceSec clamp floor (5 s — settingsResolver
// clamps 5..120). A longer timeout lets a wedged scan hold the latch past a mic-released
// grace deadline: grace-timeout would finalize the recording on stale information BEFORE
// the scanFailed poll could suspend it. A reg query of all 4 roots completes in ~100 ms
// live (addenda §3.1g measured camsvc latency dwarfs it); 4 s is generous. A test pins
// REG_QUERY_TIMEOUT_MS < 5_000.
export const REG_QUERY_TIMEOUT_MS = 4_000;

// Injectable-execFile factory (review round 3 P2 test honesty): exported so tests can pin
// that defaultRegQuery actually passes REG_QUERY_TIMEOUT_MS to execFile, not just that the
// poller catches rejections.
export function createDefaultRegQuery(execFileImpl: typeof execFile = execFile): RegQueryFn {
    return (rootKeyPath) =>
        new Promise((resolve, reject) => {
            execFileImpl(
                'reg.exe',
                ['query', rootKeyPath, '/s'],
                { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: REG_QUERY_TIMEOUT_MS },
                (err, stdout, stderr) => {
                    if (!err) return resolve(String(stdout));
                    // A genuinely missing root key is a legitimate empty result (see
                    // isMissingKeyRegResult for the per-root policy). A timeout kill has no
                    // exit code and never matches — it rejects into the scanFailed path.
                    if (isMissingKeyRegResult(rootKeyPath, err.code, String(stdout ?? ''), String(stderr ?? ''))) {
                        return resolve('');
                    }
                    reject(err);
                },
            );
        });
}

const defaultRegQuery: RegQueryFn = createDefaultRegQuery();

export class WindowsConsentStorePoller implements MicUsageProvider {
    constructor(private readonly regQuery: RegQueryFn = defaultRegQuery) {}

    public async scanOnce(): Promise<UsageSnapshot> {
        return this.scan(false);
    }

    /** R8 diagnostics: same 4-root scan, but every leaf is returned — including
     * consent-only keys that detection scans deliberately skip. */
    public async scanAllLeaves(): Promise<UsageSnapshot> {
        return this.scan(true);
    }

    private async scan(includeConsentOnly: boolean): Promise<UsageSnapshot> {
        try {
            const [micCu, micLm, camCu, camLm] = await Promise.all([
                this.regQuery(MIC_ROOT),
                this.regQuery(MIC_ROOT_HKLM),
                this.regQuery(WEBCAM_ROOT),
                this.regQuery(WEBCAM_ROOT_HKLM),
            ]);
            const opts = { includeConsentOnly };
            const snap: UsageSnapshot = {
                mic: [
                    ...parseRegQueryOutput(micCu, MIC_ROOT, 'HKCU', opts),
                    ...parseRegQueryOutput(micLm, MIC_ROOT_HKLM, 'HKLM', opts),
                ],
                webcam: [
                    ...parseRegQueryOutput(camCu, WEBCAM_ROOT, 'HKCU', opts),
                    ...parseRegQueryOutput(camLm, WEBCAM_ROOT_HKLM, 'HKLM', opts),
                ],
            };
            // Detector-is-blind self-check (addenda 3.1c): global mic consent Deny → usage
            // recording likely stopped; surface blindness instead of "no meeting".
            if (isConsentDenied(parseGlobalConsentValues(micCu, MIC_ROOT))) snap.consentDenied = true;
            return snap;
        } catch (err) {
            // Three-outcome rule (R7): failure is NOT empty. The detector must never read
            // this as "every app released the mic".
            console.warn('[MeetingDetection] ConsentStore scan failed:', err);
            return {
                mic: [], webcam: [], scanFailed: true,
                scanError: err instanceof Error ? err.message : String(err),
            };
        }
    }
}

// macOS/Linux Phase 1 stub: no detections (design doc §1 — Windows only for now).
export class StubMicUsageProvider implements MicUsageProvider {
    public async scanOnce(): Promise<UsageSnapshot> {
        return { mic: [], webcam: [] };
    }

    public async scanAllLeaves(): Promise<UsageSnapshot> {
        return { mic: [], webcam: [] };
    }
}

export function createMicUsageProvider(platform: NodeJS.Platform = process.platform): MicUsageProvider {
    return platform === 'win32' ? new WindowsConsentStorePoller() : new StubMicUsageProvider();
}
