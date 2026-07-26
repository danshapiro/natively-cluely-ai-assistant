# Atkinson Font Follow-ups — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min; re-check `build/Release` native binaries per AGENTS.md if it fails). Where marked ×2, check dark and light themes (Settings → theme).

- [ ] Launcher "Start Iago" CTA: label renders in Atkinson Hyperlegible, not CelebMF — compare its capital I against the wordmark's CelebMF capital I (the two must look clearly different; Atkinson's I carries distinguishing feet), and letter spacing still reads balanced (tracking was tuned for CelebMF — flag if too loose/tight)
- [ ] Launcher wordmark "Iago" (hero h1): STILL CelebMF Light — unchanged brand display face
- [ ] Previously-bypassed surfaces render Atkinson ×2: Cropper toolbar ("Select area" label), the whole Profile Intelligence pane, the Permissions toaster including its CTA button
- [ ] Chat input placeholder on a fresh/blank-keybind profile: "Ask anything on screen or conversation, or Ctrl + Shift + H for selective screenshot" WITH three bordered key chips — not "or  for" with an empty gap
- [ ] Chat input placeholder after clearing the shortcut (Settings → Hotkeys → Selective Screenshot → trash icon): fallback chips Ctrl + Shift + H still shown immediately (no restart)
- [ ] All shortcut chips (chat placeholder, Settings popup footer shortcuts, Help → Global System Shortcuts): readable text labels (Ctrl/Alt/Shift), no missing-glyph tofu boxes, no mac symbols (⌘ ⇧ ⌥) on Windows
- [ ] Help → Getting Started mock chat input: its chips match the real chat placeholder exactly (same keys, same labels)
- [ ] Product ratification — chips-as-hint: with no keybind registered, the placeholder/Help chips advertise the RECOMMENDED hotkey (pressing it does nothing until the user opts in via Settings). Git history confirms the blank opt-in baseline is deliberate design, but this hint UX has no prior written sign-off — judge it in the rendered app and flag if it misleads (registration-aware chips would be a backend/IPC follow-up, out of this plan's scope)

> Known limits / deliberate behavior: fallback chips advertise the RECOMMENDED hotkey even when no keybind is registered (blank opt-in baseline) — the chips are a hint, not a registration claim. Weight mapping is expected: Atkinson ships 400/700 only, so font-medium (500) resolves to the REAL 400 face (renders identical to regular — no synthesis occurs) and font-semibold (600) uses the real 700 face — verify the FAMILY is Atkinson, and flag if the CTA reads too light (font-semibold is the no-new-files remedy).
