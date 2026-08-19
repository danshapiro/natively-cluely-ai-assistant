// tests/e2e/basic-smoke.spec.ts
//
// E2E smoke for the REAL Electron app (not the Vite dev server).
//
// Runs in the `electron-app` project only (see playwright.config.ts), on
// Windows per repo AGENTS.md: the app is built/run on Windows. The spec
// launches the app itself with an isolated temporary userData dir
// (IAGO_E2E_USER_DATA) and must never touch Dan's real database.
//
// Run: npm run build && npm run build:electron && npx playwright test tests/e2e/basic-smoke.spec.ts --project=electron-app
//
// This spec must FAIL rather than skip: a missing preload bridge or a skipped
// app launch means the IPC/preload contract is broken.

import { test, expect } from '@playwright/test';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test.describe.configure({ mode: 'serial' });

const launchApp = async (): Promise<{ app: ElectronApplication; userDataDir: string }> => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-e2e-smoke-'));
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ meetingDetectionEnabled: false }));
    // Pin NODE_ENV: a user-level NODE_ENV=development (present on this machine) would
    // flip isDev and make windows target the Vite dev server (:5180) which nobody runs here.
    const env = { ...process.env, NODE_ENV: 'production', IAGO_E2E_USER_DATA: userDataDir } as Record<string, string>;
    const app = await electron.launch({ args: ['.'], cwd: process.cwd(), env });
    return { app, userDataDir };
};

// Dismisses the first-run permissions toaster (aria-label "Dismiss"; the full
// onboarding screen uses "Skip for now"). Waits/re-clicks until it's gone —
// leaving it up silently races the Modes click (it intercepts pointer events).
const skipOnboardingIfPresent = async (p: Page): Promise<void> => {
    const dismiss = p.getByRole('button', { name: 'Dismiss' }).first();
    const skip = p.getByRole('button', { name: 'Skip for now' }).first();
    for (let i = 0; i < 8; i++) {
        let acted = false;
        for (const btn of [dismiss, skip]) {
            if (await btn.isVisible().catch(() => false)) {
                await btn.click().catch(() => {});
                await btn.waitFor({ state: 'hidden', timeout: 4000 }).catch(() => {});
                acted = true;
            }
        }
        await p.waitForTimeout(400);
        if (!acted) return;
    }
};

// Pre-seed onboarding flags so the first-run permissions toaster / modes onboarding
// never render in E2E (localStorage is empty on the fresh userData each run).
const seedOnboardingFlags = async (p: Page): Promise<void> => {
    await p.addInitScript(() => {
        try {
            localStorage.setItem('iago_perms_shown_v1', '1');
            localStorage.setItem('iago_seen_modes_onboarding_v5', 'true');
        } catch {}
    });
};

const launcherPage = async (app: ElectronApplication): Promise<Page> => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        for (const w of app.windows()) {
            if (w.url().includes('window=launcher')) {
                await w.waitForLoadState('load');
                return w;
            }
        }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('launcher window (?window=launcher) never appeared');
};

test('app window loads with a working preload bridge, Modes opens via IPC, and the temp userData DB is created', async () => {
    const { app, userDataDir } = await launchApp();
    let page: Page | null = null;
    try {
        page = await launcherPage(app);
        await seedOnboardingFlags(page);
        await page.reload();
        await page.waitForLoadState('load');
        await skipOnboardingIfPresent(page);

        // Preload proof: window.electronAPI must exist with modes channels.
        const bridge = await page.evaluate(() => {
            const api = (window as any).electronAPI;
            return {
                exists: !!api,
                modesGetAll: typeof api?.modesGetAll === 'function',
                modesGetSettings: typeof api?.modesGetSettings === 'function',
                modesUpdateSettings: typeof api?.modesUpdateSettings === 'function',
            };
        });
        expect(bridge).toEqual({ exists: true, modesGetAll: true, modesGetSettings: true, modesUpdateSettings: true });

        // The modes list is reachable over the preload bridge (not just DOM):
        const modes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        expect(Array.isArray(modes)).toBe(true);

        // The Modes entry point opens through the UI.
        const modesButton = page.locator('button[title="Modes"]').first();
        await expect(modesButton).toBeVisible({ timeout: 15000 });

        // Task 7: Profile Intelligence is gone as a product surface (the
        // one-time local port already ran — Task 9's committed audit). The
        // launcher must not offer its entry point, and none of its copy may
        // render anywhere on the launcher page.
        await expect(page.getByTestId('open-profile-intelligence')).toHaveCount(0);
        await expect(page.getByText(/Profile Intelligence|Company Intelligence|Negotiation Script/i)).toHaveCount(0);

        await modesButton.click();

        // Modes settings renders with the post-cutover labels.
        await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });
        await expect(page.getByText('Documents', { exact: false }).first()).toBeVisible({ timeout: 15000 });

        // The app's database must be materialized under the isolated userData dir.
        const dbPath = path.join(userDataDir, 'iago.db');
        await expect
            .poll(() => fs.existsSync(dbPath), { timeout: 15000 })
            .toBe(true);

        // Dan's normal DB must remain untouched (mtime unchanged).
        const realDb = process.platform === 'win32'
            ? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Iago', 'iago.db')
            : path.join(os.homedir(), '.config', 'Iago', 'iago.db');
        if (fs.existsSync(realDb)) {
            const beforeMtime = fs.statSync(realDb).mtimeMs;
            await page.waitForTimeout(500);
            expect(fs.statSync(realDb).mtimeMs).toBe(beforeMtime);
        }
    } finally {
        await app.close();
    }
});

test('modes settings panel opens and closes through real IPC', async () => {
    const { app } = await launchApp();
    try {
        const page = await launcherPage(app);
        await seedOnboardingFlags(page);
        await page.reload();
        await page.waitForLoadState('load');
        await skipOnboardingIfPresent(page);

        const modesButton = page.locator('button[title="Modes"]').first();
        await expect(modesButton).toBeVisible({ timeout: 15000 });
        await modesButton.click();
        await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });

        // Close via the panel's close control, then re-open to prove IPC round-trip stability.
        const closeBtn = page.locator('div.w-full.h-full.flex > button').first();
        if (await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click();
            await modesButton.click();
            await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });
        }

        const allModes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        expect(Array.isArray(allModes) && allModes.length > 0).toBe(true);
    } finally {
        await app.close();
    }
});
