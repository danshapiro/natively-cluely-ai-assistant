// Pure parser for `reg query <ConsentStore root> /s` output (research doc §3.1; output shape
// verified against a live capture 2026-08-10 — reports/regdump-microphone.txt).
// Detection rule (hardened, addenda 3.1b): LastUsedTimeStart != 0 && LastUsedTimeStop == 0
// ➚ that executable currently holds the capability — never `Stop == 0` alone, because
// never-used/degenerate keys can otherwise read as active.
// FILETIME values are REG_QWORD hex strings on the target box, but some systems write
// REG_DWORD (addenda 3.1d — a strict 64-bit type check silently reads "never in use"):
// accept both. Convert with BigInt arithmetic BEFORE narrowing to Number — reading a QWORD
// as a JS number first would lose precision.
//
// Alternate 24H2 key shape (addenda 3.1e/3.1f, CONFIRMED locally for the location capability):
// `NonPackaged\Executables\<bare.exe>` — the child key is a bare exe NAME, not a #-encoded
// full path. Modeled explicitly here (not incidentally): the Executables container is skipped
// and its children decode to the bare exe name.
//
// ⚠ Root-prefix caution (verified live): reg.exe echoes the EXPANDED `HKEY_CURRENT_USER\...`
// root in its output even when the query used the `HKCU\...` abbreviation. rootKeyPath MUST
// be the expanded form — matching an abbreviated `HKCU\...` query string against real output
// silently yields 0 entries. The poller (Task 8) defines its roots in expanded form and
// passes the same string to both the query and this parser.

import type { ConsentHive, ConsentStoreEntry } from './types';
import { decodeNonPackagedKey } from './appCatalog';

const EPOCH_OFFSET_MS = 11644473600000n; // 1601 → 1970 in ms

export function filetimeToEpochMs(ft: bigint): number {
    return Number(ft / 10000n - EPOCH_OFFSET_MS);
}

interface RawKey {
    childKey: string;   // path relative to root, e.g. 'NonPackaged\\C:#...#Zoom.exe'
    values: Record<string, bigint>;
    strings: Record<string, string>; // REG_SZ values (consent Value etc.)
}

interface ParseOptions {
    /** Include consent-only leaves (Value/LastSetTime but NO LastUsedTime*) as not-in-use
     * entries — the R8 diagnostic surface must list EVERY leaf. Default false: detection
     * scans skip them (they must never parse as in-use). */
    includeConsentOnly?: boolean;
}

function parseRawKeys(stdout: string, rootKeyPath: string): RawKey[] {
    const rootLower = rootKeyPath.toLowerCase();
    const keys: RawKey[] = [];
    let current: RawKey | null = null;

    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        if (!line.startsWith(' ')) {
            // Key-path line. Keep the root itself (childKey '') for the global consent read.
            const lower = line.toLowerCase();
            if (!lower.startsWith(rootLower)) { current = null; continue; }
            const rel = line.slice(rootKeyPath.length).replace(/^\\/, '');
            current = { childKey: rel, values: {}, strings: {} };
            keys.push(current);
            continue;
        }
        if (!current) continue;
        // Value line: `    Name    REG_TYPE    data`
        const m = line.trim().match(/^(\S+)\s+(REG_\w+)\s+(.*)$/);
        if (!m) continue;
        const [, name, type, data] = m;
        if (type === 'REG_QWORD' || type === 'REG_DWORD') {
            try { current.values[name] = BigInt(data.trim()); } catch { /* ignore malformed */ }
        } else if (type === 'REG_SZ') {
            current.strings[name] = data.trim();
        }
    }
    return keys;
}

export function parseRegQueryOutput(
    stdout: string,
    rootKeyPath: string,
    hive: ConsentHive = 'HKCU',
    opts: ParseOptions = {},
): ConsentStoreEntry[] {
    const entries: ConsentStoreEntry[] = [];
    for (const k of parseRawKeys(stdout, rootKeyPath)) {
        if (!k.childKey) continue; // the root itself
        const isNonPackagedChild = /^nonpackaged\\/i.test(k.childKey);
        if (/^nonpackaged$/i.test(k.childKey)) continue; // bare container
        let key = isNonPackagedChild ? k.childKey.replace(/^nonpackaged\\/i, '') : k.childKey;
        if (!key) continue;
        if (isNonPackagedChild && /^executables$/i.test(key)) continue; // alt-shape container (3.1e/3.1f)
        if (isNonPackagedChild && /^executables\\/i.test(key)) {
            // Alt 24H2 shape: bare exe name child of NonPackaged\Executables.
            key = key.replace(/^executables\\/i, '');
            if (!key) continue;
        }
        const start = k.values['LastUsedTimeStart'];
        const stop = k.values['LastUsedTimeStop'];
        // Consent-only key: values like `Value=Prompt`/`LastSetTime` but NO LastUsedTime*
        // (observed live for pre-consent MSTeams_8wekyb3d8bbwe, 2026-08-10). Never used →
        // skip in detection scans — such keys must never parse as in-use and must never
        // crash the parser. Diagnostics (R8) opt in to see them.
        if (start === undefined && stop === undefined && !opts.includeConsentOnly) continue;
        // Hardened in-use rule (addenda 3.1b): Start != 0 AND Stop == 0 — never Stop==0 alone.
        const inUse = start !== undefined && start !== 0n && stop !== undefined && stop === 0n;
        entries.push({
            key,
            rawChildKey: k.childKey,
            hive,
            packaged: !isNonPackagedChild,
            exePath: isNonPackagedChild ? decodeNonPackagedKey(key) : undefined,
            inUse,
            lastStartMs: start !== undefined ? filetimeToEpochMs(start) : undefined,
            lastStopMs: stop !== undefined && stop !== 0n ? filetimeToEpochMs(stop) : undefined,
        });
    }
    return entries;
}

// Global consent read (compliance fix R7; addenda 3.1c detector-is-blind self-check): the
// capability root's own `Value` (packaged apps) and the NonPackaged container's `Value`
// (the "Let desktop apps access your microphone" toggle). Value=Deny on either → usage
// recording likely stops entirely; "no meeting" must become "cannot detect".
export function parseGlobalConsentValues(
    stdout: string,
    rootKeyPath: string,
): { root?: string; nonPackaged?: string } {
    const out: { root?: string; nonPackaged?: string } = {};
    for (const k of parseRawKeys(stdout, rootKeyPath)) {
        const value = k.strings['Value'];
        if (value === undefined) continue;
        if (k.childKey === '') out.root = value;
        else if (/^nonpackaged$/i.test(k.childKey)) out.nonPackaged = value;
    }
    return out;
}

export function isConsentDenied(values: { root?: string; nonPackaged?: string }): boolean {
    return /^deny$/i.test(values.root ?? '') || /^deny$/i.test(values.nonPackaged ?? '');
}
