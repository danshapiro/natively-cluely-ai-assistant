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

// Out-of-order-load gate (main-process). Same stash/restore discipline as
// mockIpcFailure/restoreIpcHandler above: the genuine originals come from
// ipcMain._invokeHandlers — the ONLY IPC seam under contextIsolation, since
// assigning wrappers onto the non-configurable contextBridge window.electronAPI
// surface from the page is a silent no-op — and restoreIpcHandler puts the same
// stashed functions back. The installed wrapper passes every invocation to the
// real handler, but for calls whose modeId === gateForId the RESULT's
// fulfillment is parked in a release list (the real work still runs, the
// response is just delivered late), so the test can hold a mode-A load in
// flight, switch to mode B, let B settle, and only then deliver A's stale
// data. Per-channel invocation/gated counters on globalThis.__iagoE2eOooGate
// are the tamper-evidence: if the replacement ever silently stops running (a
// future bridge/preload change), the counts stay 0 and the polls/assertions
// that read them fail instead of the test passing vacuously.
const installOutOfOrderLoadGate = async (
    a: ElectronApplication,
    gateForId: string,
    channels: string[],
): Promise<void> => {
    await a.evaluate(
        ({ ipcMain }, payload: { gateForId: string; channels: string[] }) => {
            const anyIpc = ipcMain as any;
            const stash: Record<string, any> = ((globalThis as any).__iagoE2eHandlerStash ??= {});
            const ooo = ((globalThis as any).__iagoE2eOooGate = {
                calls: {} as Record<string, number>,
                gated: {} as Record<string, number>,
                held: [] as Array<() => void>,
            });
            for (const channel of payload.channels) {
                ooo.calls[channel] = 0;
                ooo.gated[channel] = 0;
                if (!(channel in stash)) {
                    const orig = anyIpc._invokeHandlers?.get?.(channel);
                    if (orig) stash[channel] = orig;
                }
                const real = stash[channel];
                if (!real) throw new Error(`installOutOfOrderLoadGate: no original handler stashed for ${channel}`);
                ipcMain.removeHandler(channel);
                ipcMain.handle(channel, (event: any, ...args: any[]) => {
                    ooo.calls[channel] += 1;
                    const result = Promise.resolve().then(() => real(event, ...args));
                    if (args[0] !== payload.gateForId) return result;
                    ooo.gated[channel] += 1;
                    return new Promise((resolve, reject) => {
                        ooo.held.push(() => { result.then(resolve, reject); });
                    });
                });
            }
        },
        { gateForId, channels },
    );
};

// Delivers every parked (gated) handler result. Idempotent: safe to call in a
// test's finally even when the race window already released everything.
const releaseOutOfOrderLoadGate = async (a: ElectronApplication): Promise<void> => {
    await a.evaluate(() => {
        const ooo = (globalThis as any).__iagoE2eOooGate;
        if (!ooo) return;
        const held = ooo.held.splice(0);
        for (const release of held) release();
    });
};

const outOfOrderLoadGateCounts = async (
    a: ElectronApplication,
): Promise<{ calls: Record<string, number>; gated: Record<string, number> }> => {
    return a.evaluate(() => {
        const ooo = (globalThis as any).__iagoE2eOooGate ?? { calls: {}, gated: {} };
        return { calls: { ...ooo.calls }, gated: { ...ooo.gated } };
    });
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

test('open Modes settings, toggle None, create a D&D DM Helper mode, and it activates and selects it', async () => {
    await page.locator('button[title="Modes"]').first().click();
    // Factory seeding activates General; the page opens with it selected, and
    // the None row turns it off with an empty editor.
    await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByLabel('Mode name')).toHaveValue('General');
    await page.getByRole('button', { name: 'None', exact: true }).click();
    await expect(page.getByText('Choose a mode on the left to activate and edit')).toBeVisible({ timeout: 15000 });
    expect(await page.evaluate(() => (window as any).electronAPI.modesGetActive())).toBeNull();
    await page.getByText('General', { exact: true }).first().click();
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

    // The persisted mode list must reflect the creation through IPC, and the
    // new mode is immediately the persisted active mode (no create-for-later).
    const modesList = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
    expect(modesList.some((m: any) => m.id === createdModeId)).toBe(true);
    const activeAfterCreate = await page.evaluate(() => (window as any).electronAPI.modesGetActive());
    expect(activeAfterCreate?.id).toBe(createdModeId);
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

    // Pin the Castle document through the UI pin toggle (tooltip: plain words).
    const castleRow = page.getByText('Castle Ravenloft.md').locator('..');
    await castleRow.locator('button[title="Always include in every answer"]').click();

    await expect
        .poll(async () => {
            const ds = await page.evaluate(async (id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
            return ds.find((d: any) => d.displayName === 'Castle Ravenloft.md')?.pinned;
        }, { timeout: 15000 })
        .toBe(true);

    // Unpin again to prove round-tripping.
    const pinnedRow = page.getByText('Castle Ravenloft.md').locator('..');
    await pinnedRow.locator('button[title="Include only when relevant"]').click();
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
            const dup = modes.find((m: any) => m.name === 'Curse of Strahd (copy)');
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
    // (exact match — 'Curse of Strahd' is a substring of 'Curse of Strahd (copy)').
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await page.getByText('User Prompt').first().isVisible();

    const textarea = page.locator('textarea').nth(1);
    const marker = `SWITCH-${Date.now()}`;
    await textarea.fill(`for-source-only. ${marker}`);

    // Immediately switch to the duplicate.
    await page.getByText('Curse of Strahd (copy)').first().click();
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
    // Mode A = 'Curse of Strahd' (has documents; its persisted User Prompt
    // carries the SWITCH- marker from the previous test); mode B = the seeded
    // 'Looking for work' preset (no documents, different prompts). The race:
    // park A's settings/documents load responses IN FLIGHT at the ipcMain
    // handler, switch to B and let B's faster load fully settle, then deliver
    // A's stale data — the modeStateLoader token guard must discard it, leaving
    // B's editor/documents authoritative.
    //
    // The gating MUST live in the main process: the launcher window runs with
    // contextIsolation, so the contextBridge window.electronAPI object is
    // non-configurable and assigning wrappers onto window.electronAPI.modesGet*
    // from the page is a silent no-op (the earlier shape of this test did
    // exactly that — the deferred resolvers were never reached and the test
    // passed vacuously; see the mockIpcFailure comment for the full
    // non-configurable-bridge rationale). The gate's per-channel counters are
    // the tamper-evidence: if the injection is ever neutered again, the polls
    // below FAIL instead of the test passing without gating anything.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
    await expect(page.getByText('Castle Ravenloft.md')).toBeVisible({ timeout: 15000 });
    // If a stale A response were ever delivered over B's state, the User Prompt
    // textarea would show this marker — verify A actually carries it up front.
    await expect(page.locator('textarea').nth(1)).toHaveValue(/SWITCH-/, { timeout: 15000 });

    // Ground truth for B through the REAL handlers, before any gating.
    const bMode = await page.evaluate(async () => {
        const modes = await (window as any).electronAPI.modesGetAll();
        const b = modes.find((m: any) => m.name === 'Looking for work');
        if (!b) return null;
        const settings = await (window as any).electronAPI.modesGetSettings(b.id);
        return { id: b.id as string, settings };
    });
    expect(bMode?.id).toBeTruthy();
    expect(bMode?.settings?.success).toBe(true);
    expect(typeof bMode?.settings?.revision).toBe('number');
    const bSystemPrompt = String(bMode.settings.settings.systemPrompt ?? '');
    const bUserPrompt = String(bMode.settings.settings.userPrompt ?? '');
    // B's prompts must discriminate "B delivered" from "editor blanked by the
    // switch" / "A delivered late": non-empty system prompt, no A markers.
    expect(bSystemPrompt.length).toBeGreaterThan(0);
    expect(bSystemPrompt).not.toContain('SWITCH-');
    expect(bUserPrompt).not.toContain('SWITCH-');
    expect(bUserPrompt).not.toContain('barovia-first');

    const gatedChannels = ['modes:get-settings', 'modes:get-documents'];
    await installOutOfOrderLoadGate(app, createdModeId, gatedChannels);
    try {
        // Clicking the already-selected mode is a setSelectedModeId no-op (the
        // load effect keys on selectedModeId), so A must first be LEFT to arm a
        // fresh re-entrant load. Step to B (passes through the gate — only A's
        // id is deferred) and let B settle through the pass-through…
        await page.getByText('Looking for work', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
        await expect(page.locator('textarea').nth(0)).toHaveValue(bSystemPrompt, { timeout: 15000 });

        // …now start a NEW load for A whose fulfillment the gate parks.
        await page.getByText('Curse of Strahd', { exact: true }).first().click();

        // Deterministic in-flight proof: the gate saw AND deferred both
        // channels for A before we switch to B. If the injection is ever
        // neutered (e.g. back to no-op page-side assignments) this poll times
        // out — the test cannot pass with a dead gate.
        await expect
            .poll(async () => {
                const { gated } = await outOfOrderLoadGateCounts(app);
                return gatedChannels.every((ch) => (gated[ch] ?? 0) >= 1);
            }, { timeout: 15000 })
            .toBe(true);

        // Switch to B while A's responses are still parked. B's (pass-through)
        // load must fully settle BEFORE A's stale data is released.
        await page.getByText('Looking for work', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
        await expect(page.locator('textarea').nth(0)).toHaveValue(bSystemPrompt, { timeout: 15000 });
        await expect(page.locator('textarea').nth(1)).toHaveValue(bUserPrompt, { timeout: 15000 });

        // Deliver A's stale settings/documents NOW — out of order, after B's
        // load completed — and give the discarded deliveries a window in which
        // they would (wrongly) render. Everything visible must stay B's.
        await releaseOutOfOrderLoadGate(app);
        await page.waitForTimeout(500);
        await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work');
        await expect(page.locator('textarea').nth(0)).toHaveValue(bSystemPrompt);
        const userPromptValue = await page.locator('textarea').nth(1).inputValue();
        expect(userPromptValue).toBe(bUserPrompt);
        expect(userPromptValue).not.toContain('SWITCH-');
        expect(userPromptValue).not.toContain('barovia-first');
        await expect(page.getByText('Castle Ravenloft.md')).toHaveCount(0);
        await expect(page.getByText('Campaign notes.md')).toHaveCount(0);

        // Injection audit: the injected handler RAN (calls) and actually
        // deferred ≥1 response per gated channel (gated). A future bridge
        // change that restores the silent-no-op shape keeps these at 0 and
        // fails here.
        const { calls, gated } = await outOfOrderLoadGateCounts(app);
        for (const ch of gatedChannels) {
            expect(calls[ch] ?? 0, `${ch}: injected handler must have been invoked`).toBeGreaterThanOrEqual(1);
            expect(gated[ch] ?? 0, `${ch}: ≥1 response for mode A must have been deferred`).toBeGreaterThanOrEqual(1);
        }

        // The persisted-revision half of the guarantee: after the stale storm,
        // an edit to B still saves through the revision-checked queue and the
        // persisted revision advances by exactly that save — no phantom write
        // from A's late state ever landed either (a stale deliver would also
        // have failed the field assertions above).
        const editMarker = `OOO-B-${Date.now()}`;
        await page.locator('textarea').nth(1).fill(bUserPrompt ? `${bUserPrompt} ${editMarker}` : editMarker);
        await expect
            .poll(async () => {
                const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), bMode.id);
                return String(r?.settings?.userPrompt ?? '');
            }, { timeout: 15000 })
            .toContain(editMarker);
        const bAfter = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), bMode.id);
        expect(bAfter?.revision).toBeGreaterThan(bMode.settings.revision);

        // Leave B exactly as found (later tests navigate through this preset).
        await page.locator('textarea').nth(1).fill(bUserPrompt);
        await expect
            .poll(async () => {
                const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), bMode.id);
                return String(r?.settings?.userPrompt ?? '');
            }, { timeout: 15000 })
            .toBe(bUserPrompt);
    } finally {
        // Release anything still parked (idempotent — a failure above must not
        // wedge later tests), then put the GENUINE originals back.
        await releaseOutOfOrderLoadGate(app);
        for (const ch of gatedChannels) await restoreIpcHandler(app, ch);
    }
});

test('out-of-order load gate: the main-process injection seam is verifiably live', async () => {
    // Guard for the race test above: that test reads the gate's per-channel
    // counters to prove its injection actually ran. If a future bridge/preload
    // change silently neuters ipcMain handler replacement, THIS test fails on
    // its own — the race test's counter poll can then never pass vacuously.
    // Fully self-sufficient: one raw bridge invoke through the gate, no UI
    // navigation beyond having the panel open, no ordering dependency on
    // earlier tests.
    if (!(await page.getByText('User Prompt').first().isVisible().catch(() => false))) {
        await page.locator('button[title="Modes"]').first().click();
        await expect(page.getByText('User Prompt').first()).toBeVisible({ timeout: 15000 });
    }

    const probeId = await page.evaluate(async () => {
        const api = (window as any).electronAPI;
        const existing = (await api.modesGetAll()).find((m: any) => m.name === 'E2E OOO Gate Probe');
        return (existing ?? (await api.modesCreateFromPreset({ presetId: 'dnd-dm-helper', name: 'E2E OOO Gate Probe' }))?.mode)?.id as string;
    });
    expect(probeId).toBeTruthy();

    const channel = 'modes:get-settings';
    await installOutOfOrderLoadGate(app, probeId, [channel]);
    try {
        // Kick off a raw bridge invoke for the probe: the gate MUST defer it.
        await page.evaluate((id) => {
            const state: any = { settled: false, value: undefined };
            void (window as any).electronAPI.modesGetSettings(id).then(
                (v: any) => { state.settled = true; state.value = v; },
                (e: any) => { state.settled = true; state.value = { success: false, error: String(e) }; },
            );
            (window as any).__oooGateProbe = state;
        }, probeId);

        // Replacement-active proof: the injected handler ran AND is holding the
        // probe's result. (With the old page-side no-op shape this poll times
        // out — the counters only ever move inside the real ipcMain wrapper.)
        await expect
            .poll(async () => (await outOfOrderLoadGateCounts(app)).gated[channel] ?? 0, { timeout: 15000 })
            .toBeGreaterThanOrEqual(1);
        // Deferral proof: even given a generous delivery window, the invoke
        // stays pending while parked (a leaking gate would resolve it).
        await page.waitForTimeout(500);
        expect(await page.evaluate(() => (window as any).__oooGateProbe.settled)).toBe(false);

        // Release: the GENUINE handler's data flows through to the renderer.
        await releaseOutOfOrderLoadGate(app);
        await expect
            .poll(async () => page.evaluate(() => (window as any).__oooGateProbe.settled), { timeout: 15000 })
            .toBe(true);
        const value = await page.evaluate(() => (window as any).__oooGateProbe.value);
        expect(value?.success).toBe(true);
        expect(String(value?.settings?.systemPrompt ?? '').length).toBeGreaterThan(0);

        const { calls, gated } = await outOfOrderLoadGateCounts(app);
        expect(calls[channel] ?? 0, `${channel}: injected handler must have been invoked`).toBeGreaterThanOrEqual(1);
        expect(gated[channel] ?? 0, `${channel}: ≥1 response for the probe must have been deferred`).toBeGreaterThanOrEqual(1);
    } finally {
        await releaseOutOfOrderLoadGate(app);
        await restoreIpcHandler(app, channel);
    }
});

test('a pinned-document refetch held across a mode switch never lands mode-A rows under mode B', async () => {
    // Round-16 Finding 2: the document mutation handlers refetch with the mode
    // captured at click time and write the returned collection WITHOUT
    // re-checking the live selection. Pin a mode-A document, hold the
    // post-mutation refetch IN FLIGHT at the ipcMain gate, switch to mode B
    // and let B's pass-through load settle, then deliver A's stale rows — the
    // handler must discard them (B's editor keeps B's rows).
    //
    // Probe mode B with its own uniquely named document, created through the
    // REAL handlers (same self-sufficient pattern as the load-failure probe
    // test: the set-active toggle drives the mode-changed broadcast that
    // refreshes the sidebar).
    const probeB = await page.evaluate(async () => {
        const api = (window as any).electronAPI;
        const existing = (await api.modesGetAll()).find((m: any) => m.name === 'E2E Stale Refetch Probe');
        const created = existing ?? (await api.modesCreateFromPreset({ presetId: 'general', name: 'E2E Stale Refetch Probe' }))?.mode;
        const activeBefore = await api.modesGetActive();
        await api.modesSetActive(created.id);
        if (activeBefore?.id && activeBefore.id !== created.id) await api.modesSetActive(activeBefore.id);
        const docs = await api.modesGetDocuments(created.id);
        if (!docs.some((d: any) => d.displayName === 'probe-b-doc.md')) {
            const add = await api.modesAddTextDocument({
                modeId: created.id, displayName: 'probe-b-doc.md', content: 'probe b content', pinned: false,
            });
            if (!add?.success) throw new Error(`probe doc seed failed: ${add?.error}`);
        }
        return created.id as string;
    });
    expect(probeB).toBeTruthy();
    await expect(page.getByText('E2E Stale Refetch Probe', { exact: true }).first()).toBeVisible({ timeout: 15000 });

    // Select mode A and let its documents fully render BEFORE the gate is
    // installed — the gate parks only modes:get-documents(A) calls made after
    // this point (the mutation's refetch); B's own loads pass through.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
    await expect(page.getByText('Castle Ravenloft.md')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Campaign notes.md')).toBeVisible({ timeout: 15000 });

    const channel = 'modes:get-documents';
    await installOutOfOrderLoadGate(app, createdModeId, [channel]);
    try {
        // Pin A's document: the pin mutation channel is NOT gated, so the
        // mutation succeeds against A immediately; only the post-mutation
        // REFETCH (modes:get-documents(A)) is parked.
        const aRow = page.getByText('Castle Ravenloft.md').locator('..');
        await aRow.hover();
        await aRow.locator('button[title="Always include in every answer"]').click();

        // Tamper-evidence: the refetch for A was invoked AND is being held —
        // if the injection is ever neutered this poll times out instead of the
        // test passing without gating anything (same discipline as the
        // out-of-order load tests above).
        await expect
            .poll(async () => (await outOfOrderLoadGateCounts(app)).gated[channel] ?? 0, { timeout: 15000 })
            .toBeGreaterThanOrEqual(1);

        // Switch to B while A's refetch is still parked. B's load passes the
        // gate (different modeId) and fully settles.
        await page.getByText('E2E Stale Refetch Probe', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('E2E Stale Refetch Probe', { timeout: 15000 });
        await expect(page.getByText('probe-b-doc.md')).toBeVisible({ timeout: 15000 });

        // Deliver A's stale refetch NOW — after B settled. The handler must
        // confirm A is still the selection (it is not) and drop the rows: no
        // A row may render under B's editor, and B's own row must stay put.
        await releaseOutOfOrderLoadGate(app);
        await page.waitForTimeout(500);
        await expect(page.getByLabel('Mode name')).toHaveValue('E2E Stale Refetch Probe');
        await expect(page.getByText('Castle Ravenloft.md')).toHaveCount(0);
        await expect(page.getByText('Campaign notes.md')).toHaveCount(0);
        await expect(page.getByText('probe-b-doc.md')).toBeVisible();

        // Follow-up action on B targets B's row ids only: pin B's document
        // through the UI and confirm the persisted pin lands on B.
        const bRow = page.getByText('probe-b-doc.md').locator('..');
        await bRow.hover();
        await bRow.locator('button[title="Always include in every answer"]').click();
        await expect
            .poll(async () => {
                const docs = await page.evaluate((id) => (window as any).electronAPI.modesGetDocuments(id), probeB);
                return docs.find((d: any) => d.displayName === 'probe-b-doc.md')?.pinned;
            }, { timeout: 15000 })
            .toBe(true);

        // Restore the genuine handler BEFORE any further read of A's channel:
        // while the gate is installed, modes:get-documents(A) invocations are
        // still parked — a raw persisted-state read through the page would
        // deadlock the test (nothing is left to release them until the
        // finally). The gate's race-scenario work is done at this point.
        await restoreIpcHandler(app, channel);

        // A's rows were never mutated by anything after the switch.
        const aDocs = await page.evaluate((id) => (window as any).electronAPI.modesGetDocuments(id), createdModeId);
        // The pre-switch pin legitimately landed on A itself (A was selected
        // at click time); every other A row must be exactly as before.
        expect(aDocs.find((d: any) => d.displayName === 'Castle Ravenloft.md')?.pinned).toBe(true);
        expect(aDocs.some((d: any) => d.displayName === 'Campaign notes.md')).toBe(true);
    } finally {
        await releaseOutOfOrderLoadGate(app);
        await restoreIpcHandler(app, channel);
    }
});

test('a note-section delete refetch held across a mode switch never lands mode-A sections under mode B', async () => {
    // Round-16 Finding 2, note-section half: handleDeleteSection refetches with
    // the click-time mode and wrote the returned rows without a selection
    // check. Same gate discipline as the document test above. Probe mode B
    // uses the SALES preset so its seeded section titles ('Account context',
    // 'Pain points', …) differ from mode A's dnd-dm-helper-seeded titles
    // ('Scene state', 'Rulings and consequences', …) — the DOM assertions
    // discriminate.
    const probeB = await page.evaluate(async () => {
        const api = (window as any).electronAPI;
        const existing = (await api.modesGetAll()).find((m: any) => m.name === 'E2E Stale Sections Probe');
        const created = existing ?? (await api.modesCreateFromPreset({ presetId: 'sales', name: 'E2E Stale Sections Probe' }))?.mode;
        const activeBefore = await api.modesGetActive();
        await api.modesSetActive(created.id);
        if (activeBefore?.id && activeBefore.id !== created.id) await api.modesSetActive(activeBefore.id);
        return created.id as string;
    });
    expect(probeB).toBeTruthy();
    await expect(page.getByText('E2E Stale Sections Probe', { exact: true }).first()).toBeVisible({ timeout: 15000 });

    // Select mode A and let its seeded sections render BEFORE gating.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
    await expect(page.getByText('Scene state', { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Rulings and consequences', { exact: true })).toBeVisible({ timeout: 15000 });

    const channel = 'modes:get-note-sections';
    await installOutOfOrderLoadGate(app, createdModeId, [channel]);
    try {
        // Delete A's 'Rulings and consequences' section: the delete channel is
        // NOT gated, so the mutation succeeds against A; only the
        // post-mutation REFETCH (modes:get-note-sections(A)) is parked. The
        // section row holds exactly one button (the always-visible delete
        // affordance).
        const aRow = page.getByText('Rulings and consequences', { exact: true }).locator('..').locator('..');
        await aRow.hover();
        await aRow.locator('button').click();

        // Tamper-evidence: the refetch for A was invoked AND is being held.
        await expect
            .poll(async () => (await outOfOrderLoadGateCounts(app)).gated[channel] ?? 0, { timeout: 15000 })
            .toBeGreaterThanOrEqual(1);

        // Switch to B while A's refetch is parked; B's pass-through load of
        // its OWN sections fully settles.
        await page.getByText('E2E Stale Sections Probe', { exact: true }).first().click();
        await expect(page.getByLabel('Mode name')).toHaveValue('E2E Stale Sections Probe', { timeout: 15000 });
        await expect(page.getByText('Account context', { exact: true })).toBeVisible({ timeout: 15000 });
        await expect(page.getByText('Pain points', { exact: true })).toBeVisible({ timeout: 15000 });

        // Deliver A's stale refetch NOW: B's editor must keep B's sections —
        // no A-titled row may appear.
        await releaseOutOfOrderLoadGate(app);
        await page.waitForTimeout(500);
        await expect(page.getByLabel('Mode name')).toHaveValue('E2E Stale Sections Probe');
        await expect(page.getByText('Scene state', { exact: true })).toHaveCount(0);
        await expect(page.getByText('NPCs and secrets', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Account context', { exact: true })).toBeVisible();

        // Follow-up action on B targets B's section ids only: delete B's
        // 'Pain points' through the UI; the persisted B sections lose exactly
        // that row, and A's persisted sections are untouched by anything after
        // the switch (only the pre-switch 'Rulings and consequences' delete
        // landed on A).
        const bRow = page.getByText('Pain points', { exact: true }).locator('..').locator('..');
        await bRow.hover();
        await bRow.locator('button').click();
        await expect
            .poll(async () => {
                const sections = await page.evaluate((id) => (window as any).electronAPI.modesGetNoteSections(id), probeB);
                const titles = (sections ?? []).map((s: any) => s.title);
                return titles.includes('Account context') && !titles.includes('Pain points');
            }, { timeout: 15000 })
            .toBe(true);

        // Restore the genuine handler BEFORE any further read of A's channel:
        // while the gate is installed, modes:get-note-sections(A) invocations
        // are still parked — a raw persisted-state read through the page would
        // deadlock the test (nothing is left to release them until the
        // finally). The gate's race-scenario work is done at this point.
        await restoreIpcHandler(app, channel);

        const aSections = await page.evaluate((id) => (window as any).electronAPI.modesGetNoteSections(id), createdModeId);
        const aTitles = (aSections ?? []).map((s: any) => s.title);
        expect(aTitles).toContain('Scene state');
        expect(aTitles).not.toContain('Rulings and consequences'); // the pre-switch delete legitimately landed on A itself
    } finally {
        await releaseOutOfOrderLoadGate(app);
        await restoreIpcHandler(app, channel);
    }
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
    await rowCard.locator('button[title="Always include in every answer"]').click();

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
    // keeps the failed save IN FLIGHT while the clicked rail row's awaited
    // flush drains the pending (debounced) edit through the mocked channel,
    // so handleSelectMode's flush observes the rejection deterministically.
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
        // The previous test leaves its sentinel patch pending on 'Curse of
        // Strahd': the blocked switch is the point there, so its failed save
        // was requeued with the 800ms debounce still armed. Whether that
        // debounce-redriven retry was dispatched through the still-installed
        // mock (fails again at T+~1300ms; requeued with no timer left) or
        // through the just-restored real handler (lands; the queue drains)
        // races THIS test's start — a copy-row click that lands while the
        // mocked redrive is still in flight observes its failure and the
        // selection switch blocks BY DESIGN (that blocking is precisely what
        // the previous test proves), leaving the source selected for the full
        // assertion timeout. Drain the leftover deterministically: each
        // copy-row click is a flush trigger; once the in-flight mocked redrive
        // settles, the next flush saves through the real handler, the sentinel
        // lands in the persisted settings, and the selection reaches the copy.
        const leftoverPrompt = await page.locator('textarea').nth(1).inputValue();
        await expect
            .poll(async () => {
                await page.getByText('Curse of Strahd (copy)', { exact: true }).first().click();
                const persisted = await page.evaluate(
                    (id) => (window as any).electronAPI.modesGetSettings(id).then((r: any) => String(r?.settings?.userPrompt ?? '')),
                    createdModeId,
                );
                const nameNow = await page.getByLabel('Mode name').inputValue();
                return persisted === leftoverPrompt && nameNow === 'Curse of Strahd (copy)';
            }, { timeout: 15000 })
            .toBe(true);

        // Deletion asks first: the danger button opens a confirm, and the
        // confirm's action is what reaches the (mocked, failing) channel.
        await page.getByRole('button', { name: 'Delete this mode' }).click();
        await page.getByRole('button', { name: 'Delete mode', exact: true }).click();

        // The structured failure must surface on the shared inline error
        // surface inside the open editor panel.
        await expect(page.getByText('simulated_delete_blocked').first()).toBeVisible({ timeout: 15000 });
        // The still-existing mode must remain selected in the editor...
        await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd (copy)');
        // ...and in the sidebar list...
        await expect(page.getByText('Curse of Strahd (copy)', { exact: true }).first()).toBeVisible();
        // ...and must still exist in the persisted mode list.
        const modes = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
        expect(modes.some((m: any) => m.id === duplicateModeId)).toBe(true);
    } finally {
        await restoreIpcHandler(app, 'modes:delete');
    }
});

test('a failed activation surfaces the inline error and does not activate or select the mode', async () => {
    // With the unified rail, a row click IS the activation request: choosing a
    // mode flushes pending edits, calls modes:set-active, and only selects on
    // success. Move to 'Looking for work' FIRST (channel still genuine), then
    // install the failure mock, then try to activate the copy: the banner
    // shows the failure, the selection stays on 'Looking for work', and the
    // persisted active mode never moves.
    await page.getByText('Looking for work', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
    const activeBefore = await page.evaluate(() => (window as any).electronAPI.modesGetActive());
    expect(activeBefore?.name).toBe('Looking for work');

    await mockIpcFailure(app, 'modes:set-active', 'simulated_activation_blocked');
    try {
        await page.getByText('Curse of Strahd (copy)', { exact: true }).first().click();

        await expect(page.getByText('simulated_activation_blocked').first()).toBeVisible({ timeout: 15000 });
        // The selection must NOT have moved: the editor still shows the mode
        // that was active before the failed click.
        await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work');
        const active = await page.evaluate(() => (window as any).electronAPI.modesGetActive());
        expect(active?.id ?? null).toBe(activeBefore?.id);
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

        // Click a DIFFERENT template tile — a discarding action, so it asks
        // first. The grid tiles share labels with the sidebar mode rows, so
        // scope to the template grid container.
        const recruitingTile = page.locator('div.grid.grid-cols-2').getByRole('button', { name: 'Recruiting' });
        await recruitingTile.click();
        await page.getByRole('button', { name: 'Switch to Recruiting' }).click();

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

test('renaming a mode to an existing name shows an inline error and does not save', async () => {
    // The collision check is a UI-level quality-of-life aid (not a database
    // invariant): the typed name stays, a plain message explains why nothing
    // saved, and the persisted rows are untouched.
    await page.getByText('Curse of Strahd (copy)', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd (copy)', { timeout: 15000 });

    const nameInput = page.getByLabel('Mode name');
    await nameInput.fill('Curse of Strahd');
    await nameInput.blur();

    await expect(page.getByText(/already exists/i).first()).toBeVisible({ timeout: 5000 });
    const persisted = await page.evaluate(() => (window as any).electronAPI.modesGetAll());
    expect(persisted.find((m: any) => m.id === duplicateModeId)?.name).toBe('Curse of Strahd (copy)');
    expect(persisted.filter((m: any) => m.name === 'Curse of Strahd')).toHaveLength(1);

    // Success path: a real rename shows the brief Saved acknowledgement and
    // persists. (Restoring the typed name to the CURRENT name is a deliberate
    // no-op — no save, no ack.)
    await nameInput.fill('Strahd duplicate');
    await nameInput.blur();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect
        .poll(async () => (await page.evaluate(() => (window as any).electronAPI.modesGetAll()))
            .find((m: any) => m.id === duplicateModeId)?.name, { timeout: 15000 })
        .toBe('Strahd duplicate');

    // Restore the copy's name so later tests keep finding it.
    await page.getByLabel('Mode name').fill('Curse of Strahd (copy)');
    await page.getByLabel('Mode name').blur();
    await expect
        .poll(async () => (await page.evaluate(() => (window as any).electronAPI.modesGetAll()))
            .find((m: any) => m.id === duplicateModeId)?.name, { timeout: 15000 })
        .toBe('Curse of Strahd (copy)');
    await expect(page.getByText('Curse of Strahd (copy)', { exact: true }).first()).toBeVisible({ timeout: 15000 });
});

test('jump-in trigger priority keeps fractional 0..1 precision end-to-end and rejects invalid entries visibly', async () => {
    // The persisted priority model is fractional in 0..1 (the electron
    // normalizer: clampNumber(t.priority, 0.5, 0, 1)) and the shipped D&D
    // triggers carry 0.9 / 0.86. UI contract (chosen to match the model, NOT
    // a percentage): the field shows the raw 0..1 value; accepted edits are
    // parsed with parseFloat, kept at two-decimal precision, and clamped into
    // [0, 1]; empty/non-numeric text AND out-of-range numbers (e.g.
    // percentage-style "80") are REJECTED with a per-row inline error and
    // never reach the save queue.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });

    const persistedPriority = async (type: string) => {
        const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
        return (r?.settings?.dynamicActions ?? []).find((a: any) => a.type === type)?.priority;
    };
    // dm_rules_question ships first in the D&D preset with priority 0.9.
    expect(await persistedPriority('dm_rules_question')).toBe(0.9);

    // Locate the dm_rules_question row by its label input's current value
    // ('Help with ruling'): label input's parent = the trigger's header row;
    // its parent = the row card that also owns the per-row error area (same
    // shape as the document pin-budget row above).
    const triggerCardByLabel = async (labelText: string) => {
        const labels = page.locator('input[placeholder="Trigger label…"]');
        const idx = await labels.evaluateAll(
            (nodes, wanted) => nodes.findIndex(n => (n as HTMLInputElement).value === wanted),
            labelText,
        );
        expect(idx, `trigger row labelled "${labelText}" must be rendered`).toBeGreaterThanOrEqual(0);
        return labels.nth(idx).locator('..').locator('..');
    };
    const rulesCard = await triggerCardByLabel('Help with ruling');
    const priorityInput = rulesCard.locator('input[title="Priority"]');
    // Display contract: raw model value, not truncated to an integer.
    await expect(priorityInput).toHaveValue('0.9');

    // Fractional edit 0.9 → 0.8: parseInt('0.8') would queue 0 — assert the
    // persisted value keeps the two-decimal precision through the real save.
    await priorityInput.fill('0.8');
    await expect
        .poll(() => persistedPriority('dm_rules_question'), { timeout: 15000 })
        .toBe(0.8);

    // Reload the mode's settings through the REAL read path (switching away
    // and back re-drives modesGetSettings into the editor): the field must
    // reflect the stored value, not a reparse artifact.
    await page.getByText('Looking for work', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Looking for work', { timeout: 15000 });
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });
    await expect(priorityInput).toHaveValue('0.8', { timeout: 15000 });

    // Snapshot the persisted revision: rejected entries must queue NOTHING
    // (the save queue's debounce is 800ms — wait past it, then prove no
    // write landed by revision + value).
    const revBefore = (await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId))?.revision;
    expect(typeof revBefore).toBe('number');

    // Percentage-style entry is out of the 0..1 contract: visible per-row
    // rejection beside the edited row, no queued save.
    await priorityInput.fill('80');
    await expect(rulesCard.getByText(/between 0 and 1/i)).toBeVisible({ timeout: 5000 });

    // Non-numeric entry: same rejection path, still nothing queued.
    await priorityInput.fill('abc');
    await expect(rulesCard.getByText(/between 0 and 1/i)).toBeVisible({ timeout: 5000 });

    await page.waitForTimeout(1500); // > 800ms save-queue debounce
    expect(await persistedPriority('dm_rules_question')).toBe(0.8);
    const revAfter = (await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId))?.revision;
    expect(revAfter).toBe(revBefore);
});

test('jump-in trigger priority rejects numeric-prefix trailing garbage (strict full-string validation)', async () => {
    // Round-12 Finding 2: parseFloat("0.8oops") === 0.8, so without a strict
    // full-string check the mixed case was silently ACCEPTED — error cleared,
    // save queued — violating the visible-rejection contract the purely
    // non-numeric ("abc") and out-of-range ("80") cases already follow.
    await page.getByText('Curse of Strahd', { exact: true }).first().click();
    await expect(page.getByLabel('Mode name')).toHaveValue('Curse of Strahd', { timeout: 15000 });

    const persistedPriority = async (type: string) => {
        const r = await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId);
        return (r?.settings?.dynamicActions ?? []).find((a: any) => a.type === type)?.priority;
    };
    // The round-11 priority test (serial predecessor) left the row at 0.8.
    expect(await persistedPriority('dm_rules_question')).toBe(0.8);

    const labels = page.locator('input[placeholder="Trigger label…"]');
    const idx = await labels.evaluateAll(
        (nodes, wanted) => nodes.findIndex(n => (n as HTMLInputElement).value === wanted),
        'Help with ruling',
    );
    expect(idx, 'trigger row labelled "Help with ruling" must be rendered').toBeGreaterThanOrEqual(0);
    const rulesCard = labels.nth(idx).locator('..').locator('..');
    const priorityInput = rulesCard.locator('input[title="Priority"]');
    await expect(priorityInput).toHaveValue('0.8', { timeout: 15000 });

    // Rejected entries must queue NOTHING (debounce is 800ms — wait past it,
    // then prove no write landed by revision + value).
    const revBefore = (await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId))?.revision;
    expect(typeof revBefore).toBe('number');

    await priorityInput.fill('0.8oops');
    await expect(rulesCard.getByText(/between 0 and 1/i)).toBeVisible({ timeout: 5000 });

    await page.waitForTimeout(1500); // > 800ms save-queue debounce
    expect(await persistedPriority('dm_rules_question')).toBe(0.8);
    const revAfter = (await page.evaluate((id) => (window as any).electronAPI.modesGetSettings(id), createdModeId))?.revision;
    expect(revAfter).toBe(revBefore);
});
