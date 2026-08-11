// Adapter: runtime resolution of the new-Teams PackageFamilyName (compliance fix R2;
// addenda 3.1e: "Resolve the Teams PFN dynamically (Get-AppxPackage -Name MSTeams) rather
// than hardcoding"). Verified live on the target box 2026-08-10 (addenda 3.1f):
// `(Get-AppxPackage -Name MSTeams).PackageFamilyName` → `MSTeams_8wekyb3d8bbwe`.
//
// Contract: async, never throws, never blocks startup — the caller fires it in the
// background and injects the result into the pure catalog via CatalogConfig.teamsPfn.
// On failure/timeout the resolver returns null and the catalog's 'msteams' substring
// match remains the fallback.

import { execFile } from 'child_process';

export type PowershellExecFn = (args: string[], timeoutMs: number) => Promise<string>;

const defaultExec: PowershellExecFn = (args, timeoutMs) =>
    new Promise((resolve, reject) => {
        execFile(
            'powershell.exe',
            args,
            { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
            (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
        );
    });

// PFN shape: <PackageName>_<publisher-id-13-lowercase-base32>. Loose enough for real names
// (dots, hyphens), strict enough to reject error text / empty output.
const PFN_SHAPE = /^[A-Za-z0-9][\w.-]*_[a-z0-9]{5,}$/;

export async function resolveTeamsPfn(
    exec: PowershellExecFn = defaultExec,
    timeoutMs = 15_000,
): Promise<string | null> {
    try {
        const out = await exec(
            ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name MSTeams).PackageFamilyName'],
            timeoutMs,
        );
        const pfn = (out.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '').trim();
        return PFN_SHAPE.test(pfn) ? pfn : null;
    } catch {
        return null; // graceful fallback: substring matching still covers Teams
    }
}
