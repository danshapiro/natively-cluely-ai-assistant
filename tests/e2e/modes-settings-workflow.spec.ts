// tests/e2e/modes-settings-workflow.spec.ts
//
// Modes settings workflow proof for the REAL Electron app (electron-app
// project; Windows-only per repo AGENTS.md). Drives the post-cutover Modes
// settings UI against an isolated temporary userData dir and verifies
// persisted service state through window.electronAPI after UI actions —
// never DOM labels alone.
//
// Run: npm run build && npm run build:electron && npx playwright test tests/e2e/modes-settings-workflow.spec.ts --project=electron-app

import { test, expect } from '@playwright/test';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test.describe.configure({ mode: 'serial' });

let app: ElectronApplication;
let page: Page;
let userDataDir: string;
let createdModeId: string;
let duplicateModeId: string;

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

const launcherPage = async (a: ElectronApplication): Promise<Page> => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        for (const w of a.windows()) {
            if (w.url().includes('window=launcher')) {
                await w.waitForLoadState('load');
                return w;
            }
        }
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('launcher window (?window=launcher) never appeared');
};

// IPC mock/restore seam (main-process side). The launcher runs with
// contextIsolation, so the contextBridge window.electronAPI object is
// non-configurable and the only injection point is the ipcMain handler itself.
// Handler REPLACEMENT must stash the original first: re-implementing the real
// logic in app.evaluate is impossible because that scope has neither `require`
// ("require is not defined") nor dynamic import() ("A dynamic import callback
// was not specified") under the current build. ipcMain._invokeHandlers is
// Electron's internal handler registry (present in the bundled Electron here);
// stashing the registered fn before removeHandler lets restoreIpcHandler
// re-register the GENUINE original (pro gate, mode broadcasts, detector
// refresh — everything the app shipped).
const mockIpcFailure = async (
    a: ElectronApplication,
    channel: string,
    error: string,
    delayMs = 0,
): Promise<void> => {
    await a.evaluate(
        ({ ipcMain }, payload: { channel: string; error: string; delayMs: number }) => {
            const anyIpc = ipcMain as any;
            const stash: Record<string, any> = ((globalThis as any).__iagoE2eHandlerStash ??= {});
            if (!(payload.channel in stash)) {
                const orig = anyIpc._invokeHandlers?.get?.(payload.channel);
                if (orig) stash[payload.channel] = orig;
            }
            ipcMain.removeHandler(payload.channel);
            ipcMain.handle(payload.channel, async () => {
                if (payload.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, payload.delayMs));
                return { success: false, error: payload.error };
            });
        },
        { channel, error, delayMs },
    );
};

const restoreIpcHandler = async (a: ElectronApplication, channel: string): Promise<void> => {
    await a.evaluate(
        ({ ipcMain }, ch: string) => {
            const stash: Record<string, any> = (globalThis as any).__iagoE2eHandlerStash ?? {};
            ipcMain.removeHandler(ch);
            if (stash[ch]) ipcMain.handle(ch, stash[ch]);
        },
        channel,
    );
};

test.beforeAll(async () => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-e2e-modes-'));
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ meetingDetectionEnabled: false }));
    app = await electron.launch({
        args: ['.'],
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: 'production', IAGO_E2E_USER_DATA: userDataDir } as Record<string, string>,
    });
    page = await launcherPage(app);
    await seedOnboardingFlags(page);
    await page.reload();
    await page.waitForLoadState('load');
    await skipOnboardingIfPresent(page);
});

test.afterAll(async () => {
    await app.close();
});

test('app launches into isolated userData and creates iago.db there', async () => {
    await expect
        .poll(() => fs.existsSync(path.join(userDataDir, 'iago.db')), { timeout: 15000 })
        .toBe(true);

    const bridge = await page.evaluate(() => {
        const a = (window as any).electronAPI;
        return {
            bridge: !!a,
            create: typeof a?.modesCreateFromPreset === 'function' || typeof a?.modesCreate === 'function',
            addDoc: typeof a?.modesAddTextDocument === 'function',
            duplicate: typeof a?.modesDuplicate === 'function',
            pin: typeof a?.modesSetDocumentPinned === 'function',
        };
    });
    expect(bridge).toMatchObject({ bridge: true, create: true, addDoc: true, duplicate: true, pin: true });
});

test('open Modes settings, create a D&D DM Helper mode, and it selects it', async () => {
    await page.locator('button[title="Modes"]').first().click();
    await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });

    await page.getByRole('button', { name: /New Mode/ }).click();
    await page.getByPlaceholder('Mode name…').fill('Curse of Strahd');
    await page.locator('select').first().selectOption('dnd-dm-helper');
    await page.getByRole('button', { name: /^Create$/ }).click();

    await expect(page.getByText('User Prompt').first()).toBeVisible();

    const modes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
    const created = modes.find((m: any) => m.name === 'Curse of Strahd');
    expect(created, 'Curse of Strahd mode must exist').toBeTruthy();
    expect(['dnd-dm-helper', 'custom']).toContain(created.modeKind ?? created.templateType);
    createdModeId = created.id;

    // The persisted mode list must reflect the creation through IPC.
    const modesList = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
    expect(modesList.some((m: any) => m.id === createdModeId)).toBe(true);
});

test('save a User Prompt (past the old 1200-char cap) and it persists with the revision', async () => {
    const longPrompt = `TABLE ONLY: ${'Answer like a Dungeon Master. '.repeat(80)}End each answer with a plot hook.`;
    expect(longPrompt.length).toBeGreaterThan(1200);

    const textarea = page.locator('textarea').nth(1); // index 0 = System Prompt, 1 = User Prompt
    await textarea.fill(longPrompt);

    // Debounced queue flush: poll the persisted value through IPC.
    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return r?.settings?.userPrompt ?? '';
        }, { timeout: 15000 })
        .toBe(longPrompt);
});

test('change transcript windows and they persist', async () => {
    const sliders = page.locator('input[type="range"]');
    // Order in the UI: Recent transcript, Quick check window, Retrieval query window.
    await sliders.nth(0).fill('420');
    await sliders.nth(1).fill('90');
    await sliders.nth(2).fill('700');

    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            const tp = r?.settings?.transcriptPolicy ?? {};
            return [tp.answerContextWindowSeconds, tp.fastGateWindowSeconds, tp.retrievalQueryWindowSeconds];
        }, { timeout: 15000 })
        .toEqual([420, 90, 700]);
});

test('edit a valid phrase trigger (live) and an invalid regex trigger (warning, no crash)', async () => {
    await page.getByRole('button', { name: /Add trigger/ }).click();

    const label = page.locator('input[placeholder="Trigger label…"]').last(); // preset ships default triggers; new row is last
    await label.fill('Initiative call');

    const phraseInput = page.locator('input[placeholder="exact phrase…"]').last();
    await phraseInput.fill('roll for initiative');

    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            const da = r?.settings?.dynamicActions ?? [];
            return da.length > 0 && JSON.stringify(da).includes('roll for initiative');
        }, { timeout: 15000 })
        .toBe(true);

    // Add an invalid regex pattern: it must keep the action enabled for other
    // patterns and surface a warning near the row instead of crashing.
    await page.getByRole('button', { name: /Add pattern/ }).last().click();
    // The kind segment pairs "Phrase"/"Regex" per pattern row; the new row is last,
    // so use the last "Regex" button to flip its kind, then fill its regex input.
    await page.getByRole('button', { name: 'Regex', exact: true }).last().click();
    const regexInput = page.locator('input[placeholder="regular expression…"]').last();
    await regexInput.fill('(unclosed-group');

    await expect(
        page.getByText(/invalid|never fire|no usable patterns/i).first()
    ).toBeVisible({ timeout: 15000 });

    // The valid phrase pattern must still persist (siblings are not blocked).
    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return JSON.stringify(r?.settings?.dynamicActions ?? []).includes('roll for initiative');
        }, { timeout: 15000 })
        .toBe(true);
});

test('the invalid-regex warning survives a mode switch and a fresh settings read; a valid regex keeps warnings empty', async () => {
    // The previous test left the invalid regex '(unclosed-group' persisted on
    // 'Curse of Strahd'. Switch away and back: the reload READ must RECALCULATE
    // the row warning from the persisted settings — not clear it.
    await page.getByText('Looking for work', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
    await expect(
        page.getByText(/invalid|never fire|no usable patterns/i).first()
    ).toBeVisible({ timeout: 15000 });

    // Restart-equivalent: a fresh getModeSettings read over IPC must carry the
    // recomputed warning without any update call.
    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return (r?.dynamicActionWarnings ?? []).some((w: any) => /not valid regex|never fire/i.test(String(w?.message)));
        }, { timeout: 15000 })
        .toBe(true);

    // Correcting the regex to a valid pattern clears the warnings — on the
    // update response AND on the next fresh read (a valid regex warns about
    // nothing).
    const regexInput = page.locator('input[placeholder="regular expression…"]').last();
    await regexInput.fill('roll for initiative|initiative');
    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return JSON.stringify(r?.settings?.dynamicActions ?? []).includes('roll for initiative|initiative');
        }, { timeout: 15000 })
        .toBe(true);
    await expect
        .poll(async () => {
            const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return (r?.dynamicActionWarnings ?? []).length;
        }, { timeout: 15000 })
        .toBe(0);
    await expect(page.getByText(/invalid|never fire|no usable patterns/i)).toHaveCount(0);
});

test('insert two documents via IPC, pin one through the UI, and unpin it', async () => {
    const r1 = await page.evaluate(async (id) => (window as any).electronAPI.modesAddTextDocument({
        modeId: id, displayName: 'Campaign notes.md', content: 'BAROVIA: The mists. Strahd watches.', pinned: false,
    }), createdModeId);
    const r2 = await page.evaluate(async (id) => (window as any).electronAPI.modesAddTextDocument({
        modeId: id, displayName: 'Castle Ravenloft.md', content: 'The Tome of Strahd lies in the library.', pinned: false,
    }), createdModeId);
    expect(r1?.success).toBe(true);
    expect(r2?.success).toBe(true);

    const docs = await page.evaluate(async (id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
    expect(docs.length).toBe(2);

    // The settings panel only refetches documents when the selected mode reloads;
    // raw-IPC inserts don't broadcast. Toggle selection to refresh the doc list first.
    await page.getByText('Looking for Work').first().click();
    await page.getByText('Curse of Strahd').first().click();
    await expect(page.getByText('Castle Ravenloft.md')).toBeVisible({ timeout: 10000 });

    // Pin the Castle document through the UI pin toggle.
    // Flat row: span sits directly in the row div; pin toggle is hover-revealed.
    const castleRow = page.getByText('Castle Ravenloft.md').locator('..');
    await castleRow.hover();
    await castleRow.locator('button[title="Pin document"]').click();

    await expect
        .poll(async () => {
            const ds = await page.evaluate(async (id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
            return ds.find((d: any) => d.displayName === 'Castle Ravenloft.md')?.pinned;
        }, { timeout: 15000 })
        .toBe(true);

    // Unpin again to prove round-tripping.
    const pinnedRow = page.getByText('Castle Ravenloft.md').locator('..');
    await pinnedRow.hover();
    await pinnedRow.locator('button[title="Unpin document"]').click();
    await expect
        .poll(async () => {
            const ds = await page.evaluate(async (id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
            return ds.find((d: any) => d.displayName === 'Castle Ravenloft.md')?.pinned;
        }, { timeout: 15000 })
        .toBe(false);
});

test('duplicate after a pending edit copies latest settings and document links', async () => {
    // Queue a pending User Prompt edit, then immediately duplicate: the flush
    // must land before the duplicate call.
    const textarea = page.locator('textarea').nth(1);
    const pendingMarker = `PENDING-${Date.now()}`;
    await textarea.fill(`barovia-first. ${pendingMarker}`);
    await page.locator('button[title="Duplicate mode"]').click();

    await expect
        .poll(async () => {
            const modes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
            const dup = modes.find((m: any) => m.name === 'Curse of Strahd Copy');
            if (!dup) return false;
            duplicateModeId = dup.id;
            return true;
        }, { timeout: 15000 })
        .toBe(true);

    const dupSettings = await page.evaluate(async (id) => (window as any).electronAPI.modesGetSettings(id), duplicateModeId);
    expect(String(dupSettings?.settings?.userPrompt)).toContain(pendingMarker);

    // Same document links with the same pin states; identical byte rows (no duplication).
    const [srcDocs, dupDocs] = await page.evaluate(async ([a, b]) => [
        await (window as any).electronAPI.modesGetDocuments(a),
        await (window as any).electronAPI.modesGetDocuments(b),
    ], [createdModeId, duplicateModeId]);
    expect(dupDocs.length).toBe(2);
    const srcDocIds = srcDocs.map((d: any) => d.documentId).sort();
    const dupDocIds = dupDocs.map((d: any) => d.documentId).sort();
    expect(dupDocIds).toEqual(srcDocIds);
    const srcPins = srcDocs.map((d: any) => `${d.displayName}:${d.pinned}`).sort();
    const dupPins = dupDocs.map((d: any) => `${d.displayName}:${d.pinned}`).sort();
    expect(dupPins).toEqual(srcPins);
});

test('switch modes after a pending edit never applies it to the other mode', async () => {
    // Test 9 left the DUPLICATE selected; make the ORIGINAL selected again first
    // (exact match — 'Curse of Strahd' is a substring of 'Curse of Strahd Copy').
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await page.getByText('User Prompt').first().isVisible();

    const textarea = page.locator('textarea').nth(1);
    const marker = `SWITCH-${Date.now()}`;
    await textarea.fill(`for-source-only. ${marker}`);

    // Immediately switch to the duplicate.
    await page.getByText('Curse of Strahd Copy').first().click();
    await page.waitForTimeout(500);

    const dupSettingsAfterSwitch = await page.evaluate(async (id) => (window as any).electronAPI.modesGetSettings(id), duplicateModeId);
    expect(String(dupSettingsAfterSwitch?.settings?.userPrompt)).not.toContain('SWITCH-');

    // The pending edit must still belong to the ORIGINAL mode.
    await expect
        .poll(async () => {
            const src = await page.evaluate(async (id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
            return String(src?.settings?.userPrompt ?? '');
        }, { timeout: 15000 })
        .toContain(marker);
});

test('out-of-order load completion: a slow mode-A load never overwrites mode-B state', async () => {
    // Currently on 'Curse of Strahd Copy'; switch back to the ORIGINAL so its
    // load starts, but delay ONLY that load's IPC responses in the page, then
    // switch to 'Looking for Work' (a mode with no documents). Releasing A's
    // stale responses afterwards must leave B's editor/documents authoritative.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByText('Castle Ravenloft.md')).toBeVisible({ timeout: 15000 });

    await page.evaluate((aId) => {
        const api = (window as any).electronAPI;
        const orig = {
            docs: api.modesGetDocuments.bind(api),
            sections: api.modesGetNoteSections.bind(api),
            settings: api.modesGetSettings.bind(api),
        };
        const resolvers: Array<() => void> = [];
        const delayFor = (id: string, p: Promise<any>) => {
            if (id !== aId) return p;
            return new Promise((resolve) => { resolvers.push(() => resolve(p)); });
        };
        api.modesGetDocuments = (id: string) => delayFor(id, orig.docs(id));
        api.modesGetNoteSections = (id: string) => delayFor(id, orig.sections(id));
        api.modesGetSettings = (id: string) => delayFor(id, orig.settings(id));
        (window as any).__releaseStaleA = () => resolvers.forEach((release) => release());
    }, createdModeId);

    // The wrapper was installed AFTER A's initial load resolved, so no A loads
    // are pending yet. Trigger a NEW A load whose responses will be gated, then
    // IMMEDIATELY back to B before A's gated responses are released.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await page.getByText('Looking for Work').first().click();

    // Wait for B's (fast, ungated) load to settle, THEN release A's stale ones.
    await page.waitForTimeout(1000);
    await page.evaluate(() => (window as any).__releaseStaleA?.());
    await page.waitForTimeout(500);

    // B's editor state must stay authoritative: the User Prompt textarea shows
    // B's content (never A's late-overwritten prompt), and none of A's document
    // rows render against the B selection.
    const userPromptValue = await page.locator('textarea').nth(1).inputValue();
    expect(userPromptValue).not.toContain('SWITCH-');
    expect(userPromptValue).not.toContain('barovia-first');
    await expect(page.getByText('Castle Ravenloft.md')).toHaveCount(0);
    await expect(page.getByText('Campaign notes.md')).toHaveCount(0);
});

test('a pin budget failure renders the error beside the affected document row', async () => {
    // Seed an unpinned document whose content exceeds the per-document pinned
    // limit (24,000 chars), then pin it through the UI. The pin must fail AND
    // the failure text must render inside the affected row's card — the New
    // Mode form is closed, so a create-form-only error surface would show
    // nothing at all.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    const add = await page.evaluate(async (id) => (window as any).electronAPI.modesAddTextDocument({
        modeId: id, displayName: 'Huge lore dump.md', content: `huge-${'x'.repeat(25_000)}`, pinned: false,
    }), createdModeId);
    expect(add?.success).toBe(true);

    // The panel only refetches documents on selection change; toggle selection.
    await page.getByText('Looking for Work').first().click();
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByText('Huge lore dump.md')).toBeVisible({ timeout: 15000 });

    // span's parent = inner flex row; its parent = the row card that also owns
    // the per-row error area.
    const rowCard = page.getByText('Huge lore dump.md').locator('..').locator('..');
    await rowCard.hover();
    await rowCard.locator('button[title="Pin document"]').click();

    await expect(rowCard.getByText(/pinned_document_too_large/)).toBeVisible({ timeout: 15000 });
    await expect
        .poll(async () => {
            const ds = await page.evaluate(async (id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
            return ds.find((d: any) => d.displayName === 'Huge lore dump.md')?.pinned;
        }, { timeout: 15000 })
        .toBe(false);
});

test('a permanently failed settings save surfaces in the panel and blocks the pending-edit switch', async () => {
    // Force the settings-save channel to fail permanently for this test only —
    // with a short delay. The injection MUST happen in the main process at the
    // ipcMain handler: the launcher window runs with contextIsolation, so the
    // contextBridge-exposed window.electronAPI object is non-extensible and its
    // properties are non-writable/non-configurable — assigning a mock to
    // window.electronAPI.modesUpdateSettings from the page is a silent no-op
    // that never reaches the app (the real save then succeeds and the switch
    // legitimately proceeds). Swapping the ipcMain handler via app.evaluate is
    // the only seam the isolation boundary cannot bypass. The 500ms delay
    // keeps the failed save IN FLIGHT at click time (filling the User Prompt
    // flushes IMMEDIATELY, not just on the 800ms debounce), so
    // handleSelectMode's awaited flush observes the rejection deterministically.
    // The original handler is stashed so the finally below can restore the REAL
    // one — later tests flush the requeued sentinel patch through it when they
    // switch away from 'Curse of Strahd'.
    await mockIpcFailure(app, 'modes:update-settings', 'simulated_disk_full', 500);
    try {
        await page.getByText('Curse of Strahd', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
        const textarea = page.locator('textarea').nth(1);
        await textarea.fill(`failure sentinel ${Date.now()}`);
        // Switch target: the mode row in the sidebar list, via the exact-text
        // pattern used everywhere else in this spec. The seeded preset label is
        // 'Looking for work' (lowercase w — factoryModePresets.ts) and getByText
        // with exact:true is case-sensitive whole-string, so the lowercase form
        // MUST be used ('Looking for Work' matches only case-insensitively).
        // The click's awaited flush surfaces the in-flight failure and the
        // switch must be BLOCKED (settings would otherwise be lost silently) —
        // the panel stays open on 'Curse of Strahd' with the error banner visible.
        await page.getByText('Looking for work', { exact: true }).first().click();
        await expect(page.getByText('simulated_disk_full').first()).toBeVisible({ timeout: 15000 });
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd');
    } finally {
        // Restore the GENUINE original handler captured before the mock was
        // installed. (The require()-based re-implementation this replaced was
        // dead code: app.evaluate scope has no `require`, so the "restore"
        // handler failed with `require is not defined` on every subsequent
        // save — that only stayed hidden because no later test flushed a save
        // through it.)
        await restoreIpcHandler(app, 'modes:update-settings');
    }
});

test('a failed mode deletion keeps the mode selected and surfaces the inline error', async () => {
    // modes:delete RESOLVES {success:false,error} on routine failures (e.g.
    // pro_required) — it does not reject — so the UI must inspect the result
    // object. Mock at ipcMain (the contextBridge surface is non-configurable;
    // see mockIpcFailure above for the stash-restore rationale).
    await mockIpcFailure(app, 'modes:delete', 'simulated_delete_blocked');
    try {
        // Select the duplicate (a disposable copy of 'Curse of Strahd').
        await page.getByText('Curse of Strahd Copy', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd Copy', { timeout: 15000 });

        await page.getByRole('button', { name: 'Delete this mode' }).click();

        // The structured failure must surface on the shared inline error
        // surface inside the open editor panel.
        await expect(page.getByText('simulated_delete_blocked').first()).toBeVisible({ timeout: 15000 });
        // The still-existing mode must remain selected in the editor...
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd Copy');
        // ...and in the sidebar list...
        await expect(page.getByText('Curse of Strahd Copy', { exact: true }).first()).toBeVisible();
        // ...and must still exist in the persisted mode list.
        const modes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        expect(modes.some((m: any) => m.id === duplicateModeId)).toBe(true);
    } finally {
        await restoreIpcHandler(app, 'modes:delete');
    }
});

test('a failed activation surfaces the inline error and does not activate the mode', async () => {
    await mockIpcFailure(app, 'modes:set-active', 'simulated_activation_blocked');
    try {
        // Cycle the selection through another mode so the panel reloads and any
        // stale banner from the previous test clears, then re-select the copy.
        await page.getByText('Looking for work', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
        await page.getByText('Curse of Strahd Copy', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd Copy', { timeout: 15000 });

        await page.getByRole('button', { name: 'Set Active', exact: true }).click();

        await expect(page.getByText('simulated_activation_blocked').first()).toBeVisible({ timeout: 15000 });
        const active = await page.evaluate(() => (window as any).electronAPI.modesGetActive());
        expect(active?.id ?? null).not.toBe(duplicateModeId);
    } finally {
        await restoreIpcHandler(app, 'modes:set-active');
    }
});

test('a failed template change keeps the selector on the current template and surfaces the inline error', async () => {
    await mockIpcFailure(app, 'modes:update', 'simulated_template_blocked');
    try {
        await page.getByText('Curse of Strahd', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });

        const beforeModes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        const templateBefore = beforeModes.find((m: any) => m.id === createdModeId)?.templateType;
        expect(templateBefore).toBeTruthy();

        // Click a DIFFERENT template tile. The grid tiles share labels with the
        // sidebar mode rows, so scope to the template grid container.
        const recruitingTile = page.locator('div.grid.grid-cols-2').getByRole('button', { name: 'Recruiting' });
        await recruitingTile.click();

        // The structured failure must surface on the shared inline error
        // surface; without a result check the UI treats the resolved
        // {success:false} as success and reloads unchanged state.
        await expect(page.getByText('simulated_template_blocked').first()).toBeVisible({ timeout: 15000 });
        // The selector must not optimistically move to Recruiting: the tile
        // never gains the active styling...
        await expect(recruitingTile).not.toHaveClass(/bg-bg-item-active/);
        // ...and the persisted template type is untouched.
        const afterModes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        expect(afterModes.find((m: any) => m.id === createdModeId)?.templateType).toBe(templateBefore);
    } finally {
        await restoreIpcHandler(app, 'modes:update');
    }
});

test('a failed settings load surfaces the inline error, inerts the settings controls, and never overwrites persisted settings', async () => {
    // Open the Modes panel when needed (keeps this test runnable standalone via -g).
    if (!(await page.getByText('User Prompt').first().isVisible().catch(() => false))) {
        await page.locator('button[title="Modes"]').first().click();
        await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });
    }

    // Self-sufficient: create a dedicated probe mode via IPC (the sidebar list
    // refreshes through the mode-changed broadcast triggered by set-active),
    // so this test carries no ordering dependency on earlier tests.
    const probeId = await page.evaluate(async () => {
        const api = (window as any).electronAPI;
        const existing = (await api.modesGetAll()).find((m: any) => m.name === 'E2E Load Failure Probe');
        const created = existing ?? (await api.modesCreateFromPreset({ presetId: 'dnd-dm-helper', name: 'E2E Load Failure Probe' }))?.mode;
        const activeBefore = await api.modesGetActive();
        await api.modesSetActive(created.id);
        if (activeBefore?.id && activeBefore.id !== created.id) await api.modesSetActive(activeBefore.id);
        return created.id as string;
    });
    expect(probeId).toBeTruthy();
    await expect(page.getByText('E2E Load Failure Probe', { exact: true }).first()).toBeVisible({ timeout: 15000 });

    // Capture the persisted settings through the REAL handler BEFORE mocking so
    // the post-recovery read can prove no blank-editor overwrite ever landed
    // (revision unchanged <=> no phantom revisionless save bumped it).
    await page.getByText('E2E Load Failure Probe', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('E2E Load Failure Probe', { timeout: 15000 });
    const before = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), probeId);
    expect(before?.success).toBe(true);
    expect(String(before?.settings?.systemPrompt ?? '').length).toBeGreaterThan(0);

    // Force the settings-load channel to fail (structured {success:false},
    // no delay needed — every mode selection re-reads settings through it).
    await mockIpcFailure(app, 'modes:get-settings', 'simulated_settings_load_failed');
    try {
        // Drive a FRESH load through the mocked channel: away…
        await page.getByText('Looking for work', { exact: true }).first().click();
        await expect(page.getByText('simulated_settings_load_failed').first()).toBeVisible({ timeout: 15000 });
        // …and back to the mode being audited.
        await page.getByText('E2E Load Failure Probe', { exact: true }).first().click();
        await expect(page.getByText('simulated_settings_load_failed').first()).toBeVisible({ timeout: 15000 });

        // The failure surfaces AND the revision-checked settings controls are
        // INERT until a successful load: a keystroke in the blank system
        // prompt can no longer dispatch a save with expectedRevision ===
        // undefined (the DB conflict check is skipped for undefined revisions,
        // so that save would permanently overwrite persisted settings).
        await expect(page.locator('textarea').nth(0)).toBeDisabled(); // System Prompt
        await expect(page.locator('textarea').nth(1)).toBeDisabled(); // User Prompt
        await expect(page.getByRole('button', { name: /Add trigger/ })).toBeDisabled();
        // A retry affordance re-drives the load.
        await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    } finally {
        await restoreIpcHandler(app, 'modes:get-settings');
    }

    // Recovery: the retry reloads the real settings and re-enables editing.
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('textarea').nth(0)).toBeEnabled({ timeout: 15000 });
    await expect(page.locator('textarea').nth(0)).toHaveValue(before.settings.systemPrompt);

    // The persisted row was NEVER overwritten by the blank unavailable state:
    // identical prompts AND an unchanged revision (any save would bump it).
    const after = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), probeId);
    expect(after?.success).toBe(true);
    expect(after?.settings?.systemPrompt).toBe(before.settings.systemPrompt);
    expect(after?.settings?.userPrompt).toBe(before.settings.userPrompt);
    expect(after?.revision).toBe(before.revision);
});
