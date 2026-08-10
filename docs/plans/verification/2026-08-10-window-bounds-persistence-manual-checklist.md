# Window Bounds Persistence — Manual Verification Checklist (Windows)

Feature: the launcher window durably remembers position + size across
restarts, kills, and reinstalls; resets to default centered-top only when the
saved bounds are (almost) entirely off-screen. Overlay behavior is unchanged.

Build: commit + push, then in the Windows checkout (`%TEMP%\iago-build`):
`git fetch origin && git reset --hard origin/main`, `npm run dist`, install
`release\Iago-Setup-<version>.exe /S`. Saved state lives at
`%APPDATA%\Iago\window-bounds.json` (delete it to simulate a fresh install).

Note: Windows 11's "Remember window locations based on monitor connection"
OS setting can independently reposition windows on monitor changes; if
placements fight during multi-monitor tests, record that setting's state.

## Core persistence
- [ ] Fresh state (no `window-bounds.json`): launcher opens centered near the
      top of the primary monitor (unchanged default behavior).
- [ ] Move the launcher to a secondary monitor and resize it; quit via tray
      "Quit"; relaunch: it opens on the same monitor at the same position/size.
- [ ] Move the window; close it with the X button (hides to tray); reopen via
      tray "Show Iago": it appears where it was — it does NOT re-center.
- [ ] Move the window; kill the process via Task Manager (no graceful quit);
      relaunch: last position restored (debounced save survived the kill).
- [ ] Move the window with the move-window keybinds (arrow-key window
      movement); quit; relaunch: the keybind-moved position is restored.

## Show paths (guarded re-center)
- [ ] Move the window; tray **double-click**: it appears where it was — no
      re-center.
- [ ] With the window visible on a secondary monitor, launch the app again
      (second instance, e.g. Start menu while running): the existing window
      is shown/focused in place — it does NOT jump to the primary's center.
- [ ] Click a calendar reminder notification body: the window opens where it
      was — no re-center.

## Maximize
- [ ] Maximize; quit; relaunch: opens maximized; unmaximize returns the window
      to its last NORMAL (pre-maximize) bounds, not to the default placement.

## Off-screen guard
- [ ] Move the launcher to a secondary monitor; quit; disconnect that monitor;
      relaunch: window opens at the default centered position on the primary
      monitor (reset), not off-screen.
- [ ] Being on a secondary monitor is NOT treated as off-screen: with all
      monitors connected, a window on any monitor restores in place.
- [ ] Drag the launcher so only a ~150 px sliver stays visible at the right
      edge; quit; relaunch: it restores in place (NOT reset) and the visible
      top-bar sliver can still be grabbed to drag it back.

## Reinstall survival
- [ ] Move the window; quit; uninstall Iago (default uninstall — app data is
      kept); reinstall; launch: position restored across the reinstall.

## Mixed DPI
- [ ] With mixed-DPI monitors (e.g. 100% primary + 150% secondary): move the
      launcher to the non-primary-DPI monitor; quit; relaunch: window restores
      at the same visual position and size (no drift, growth, or shrink).

## Overlay unchanged
- [ ] Start a meeting: overlay appears centered near the top, as before.
- [ ] Drag the overlay elsewhere; end the meeting; start a new meeting: the
      overlay opens re-centered (per-meeting reset preserved).
