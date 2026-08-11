// MicUsageProvider implementations (research doc §3.1).
//
// Phase 1: 3 s polling by shelling out to `reg.exe query <root> /s` — zero native code, zero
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
import { parseRegQueryOutput } from './consentStoreParser';

// TWO HKCU roots by design — banner divergence D1 (the addenda's 3.1d four-key
// {HKCU,HKLM}x{mic,webcam} read is deliberately not adopted: Phase 1 catalog apps are
// user-session apps recording under HKCU, verified live in reports/validator-V1.md; adding
// the HKLM roots later is a constants-level change behind RegQueryFn).
const CONSENT_STORE = 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore';
export const MIC_ROOT = `${CONSENT_STORE}\\microphone`;
export const WEBCAM_ROOT = `${CONSENT_STORE}\\webcam`;

export type RegQueryFn = (rootKeyPath: string) => Promise<string>;

const defaultRegQuery: RegQueryFn = (rootKeyPath) =>
    new Promise((resolve) => {
        execFile(
            'reg.exe',
            ['query', rootKeyPath, '/s'],
            { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => resolve(err ? '' : String(stdout)),
            // Missing key / access error → '' → no entries. Detection degrades to silence,
            // never to a crash.
        );
    });

export class WindowsConsentStorePoller implements MicUsageProvider {
    constructor(private readonly regQuery: RegQueryFn = defaultRegQuery) {}

    public async scanOnce(): Promise<UsageSnapshot> {
        try {
            const [micOut, camOut] = await Promise.all([
                this.regQuery(MIC_ROOT),
                this.regQuery(WEBCAM_ROOT),
            ]);
            return {
                mic: parseRegQueryOutput(micOut, MIC_ROOT),
                webcam: parseRegQueryOutput(camOut, WEBCAM_ROOT),
            };
        } catch (err) {
            console.warn('[MeetingDetection] ConsentStore scan failed:', err);
            return { mic: [], webcam: [] };
        }
    }
}

// macOS/Linux Phase 1 stub: no detections (design doc §1 — Windows only for now).
export class StubMicUsageProvider implements MicUsageProvider {
    public async scanOnce(): Promise<UsageSnapshot> {
        return { mic: [], webcam: [] };
    }
}

export function createMicUsageProvider(platform: NodeJS.Platform = process.platform): MicUsageProvider {
    return platform === 'win32' ? new WindowsConsentStorePoller() : new StubMicUsageProvider();
}
