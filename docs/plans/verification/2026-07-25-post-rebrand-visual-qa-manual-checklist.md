# Post-Rebrand Visual QA — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min; re-check `build/Release` native binaries per AGENTS.md if it fails). Where marked ×4, check all four combinations: dark/light (Settings → theme) × default/modern (meeting interface theme).

FIRST — focus-model checks (these exercise the one-tick `getFocusedWindow()===null`
heuristic, which is empirically reliable but not an Electron-documented guarantee;
run them before anything else and watch the main-process log for
`[Main] app-switch detected` lines to confirm the handler is the thing firing):

- [ ] Settings popup: open via gear, then move the mouse from the gear INTO the popup — it must NOT vanish mid-travel
- [ ] Settings popup: click elsewhere in the overlay → closes; clicking the gear while open → closes (toggle)
- [ ] Settings popup: click into another application (or Alt-Tab) → closes; log shows the app-switch line, and it does NOT appear during intra-app focus moves
- [ ] Model selector: click into another application → closes (new behavior); outside-click and item-pick closes still work
- [ ] Launcher file picker (e.g. profile import in Settings): opening and cancelling a native dialog causes no popup-related errors or unexpected closes elsewhere

Visual checks:

- [ ] Launcher "Start Iago" CTA (idle): light-gold band (#F0C020→#F0A000), no brown/dark lower edge; near-black label crisply legible
- [ ] Launcher CTA (meeting active): unchanged — white text on emerald/green
- [ ] "Audio Capture Issue" banner ×4: neutral glass container, amber icon + title only, body text neutral, buttons neutral
- [ ] "Transcription Not Configured" banner ×4: same neutral treatment
- [ ] Both banners stay fully legible with the overlay opacity slider at minimum (35%) — they are deliberately opacity-independent
- [ ] Settings popup + model selector: drag the opacity slider with each open — their panels track it live (no longer pinned at 65%)
- [ ] AI message cards in the meeting overlay dim/brighten with the opacity slider ×2 (default skin only, dark + light; modern-skin cards are deliberately static like the rest of the modern material)
- [ ] User chat bubble does NOT change with the slider (deliberate brand-accent fill)
- [ ] Whole UI renders Atkinson Hyperlegible — "Iago" reads unambiguously (capital I ≠ lowercase l) in HelpSettings and onboarding
- [ ] Launcher wordmark "Iago" is still CelebMF Light (brand display font)
- [ ] Disconnect network → relaunch app → no fallback-font flash and no missing fonts (all fonts bundled)

> macOS (NOT covered by this Windows checklist): the app-switch close path is
> expected to work for the settings popup but is a KNOWN no-op for the model
> selector in stealth flow (nonactivating panel shown with `activate:false`
> never becomes key, and the app never resigns active). See the Task 5
> KNOWN LIMITS comment in `electron/main.ts`; the follow-up fix, if it
> matters, is an NSWorkspace.didActivateApplication observer.
> Modern-skin note: AI message cards use a static fill under the modern skin
> (deliberate — modern surfaces get fixed values like their sibling tokens),
> so the opacity-slider card check applies to the default skin only.
