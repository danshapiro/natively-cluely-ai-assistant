# Manual Verification — Audio Auto-Selection (Windows, real hardware)

> Installed build: `4e6c998` (installed 2026-07-20). Checklist items below are drawn from the
> approved design (`docs/designs/audio-device-auto-selection.md`); two items were adjusted from
> the original plan text to match actually-shipped behavior (see inline notes).

- [ ] First launch after migration: both pills show `Auto ●` (pulsing) beside the two transcript lines.
- [ ] Start a meeting; speak. Mic pill latches to the correct concrete device name (or stays `Auto` if the winner IS the OS default — follow-default). User transcript shows the OPENING words (pre-roll worked).
- [ ] Other party talks: speaker pill latches independently; their words appear on the second line.
- [ ] No "Audio capture issue" banner appears while a side is ARMED and quiet.
- [ ] Click a pill → dropdown (Auto + devices + checkmark) in the tab-picker overlay idiom; pick a device → capture live-rebinds immediately and persists.
- [ ] Pick "Auto" from the dropdown → persists; side re-arms at next meeting start (live re-arm mid-meeting is a known deferred item — see `IagoInterface.tsx` `pickSourceDevice` TODO).
- [ ] Bluetooth-headset swap mid-meeting on a follow-default side: capture re-routes automatically (DefaultInput/OutputWatcher).
- [ ] Restart app: a concrete-latched side uses the device directly (no re-discovery); a follow-default side still follows the OS default.
- [ ] Unplug a pinned device before start: that side silently reverts to `Auto ●` (no fallback banner).
- [ ] Proven device goes silent (mute yourself): NO capture-issue warning.
- [ ] "Show my transcript" toggle hides only the user line; speaker line stays.
