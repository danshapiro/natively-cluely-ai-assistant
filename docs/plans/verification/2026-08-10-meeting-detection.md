# Meeting detection — Windows manual verification checklist

Run on the Windows box after `npm run dist` per AGENTS.md. WSL cannot execute any of this.

## Pre-flight spike (research risk #1 — do this FIRST, ~1 h)
- [ ] New-Teams USAGE recording. Identity is already confirmed: the live registry dump on this
      box (2026-08-10) shows `MSTeams_8wekyb3d8bbwe` as a packaged child key under BOTH
      `ConsentStore\microphone` and `ConsentStore\webcam`, and ZERO `msedgewebview2.exe`
      entries. But Teams mic consent is currently `Value=Prompt` with NO
      `LastUsedTimeStart`/`LastUsedTimeStop` values (never used). Join a real Teams meeting,
      grant the OS mic consent prompt, then run
      `reg query "HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\MSTeams_8wekyb3d8bbwe"`
      and confirm Start/Stop values get written (Stop `0x0` while in the meeting).
- [ ] Stop-write release latency (A2 residual): end a capture (e.g. stop a Sound Recorder or
      Zoom session) while polling the app's mic key at 1 s; measure how fast
      `LastUsedTimeStop` flips `0x0` → timestamp. It must be ≤ the end-grace default (25 s)
      or auto-end will lag the real meeting end.

## Detector fundamentals
- [ ] Launch Iago; `[Main] MeetingDetector initialized` in the log; CPU stays quiet with the 3 s reg poll.
- [ ] Start a Zoom meeting → after ~12 s dwell, the floating prompt window (default surface)
      shows "Meeting detected / Zoom is using your microphone."
- [ ] Toast viability (§7 pre-ship gate — the default was ALREADY flipped to 'window' on the
      V5 AUMID evidence): set Prompt surface → Notification and verify whether toasts display
      AT ALL under the dynamic AUMID (`com.iago.assistant.${mode}`, main.ts:7620, never
      matches installer appId `com.iago.assistant`, package.json:86; no ToastActivatorCLSID;
      the portable target has no Start-Menu shortcut). If they DO display: check whether
      action buttons render (Electron `actions` are macOS-only) and that body-click opens the
      launcher; then optionally flip the default back to `'toast'` and/or consider pinning a
      stable AUMID — a follow-up product decision (interacts with the disguise modes'
      per-mode AUMIDs).
- [ ] Launcher shows the ask banner while a prompt is live; banner "Start meeting" starts
      recording; overlay opens with `auto-detected · Zoom` badge (lower-left).
- [ ] Meeting record persists with `source: 'auto-detected'`.

## Flows
- [ ] §2a: banner "Not a meeting" → no recording; Zoom re-detection within 10 min is silent;
      Settings → Recent detections shows Declined then Muted (cooldown).
- [ ] §2d: focus the launcher during the cooldown → escalation offer "Zoom prompts are muted for
      10 minutes." + "Ignore Zoom always"; after ignoring, detections are silent and Settings →
      Ignored apps shows Zoom with a Remove button; Remove re-enables prompting immediately.
- [ ] §2b: set mode to Start automatically; detection shows T5 + countdown surfaces (tray shows
      "Zoom · recording in {n} s — Cancel"); let it reach 0 → recording starts; repeat and Cancel.
- [ ] §2b race: press START MEETING during a countdown → countdown cancels, manual recording runs.
- [ ] §2c: end the Zoom meeting (>2 min old) → T6 + grace strip "ending in 0:25" + banner grace
      variant; "Keep recording" → badge gains "· kept" and later mic releases don't end it;
      explicit stop works. Repeat and let grace expire → T8 "…· Zoom · auto-detected."
- [ ] §2c.6: end a Zoom meeting <2 min old → recording continues (no grace).
- [ ] §2c.7 flap: during grace, unmute/rejoin Zoom → grace cancels silently.
- [ ] §2e cold start: with Zoom holding the mic, launch Iago → T4 "already using" prompt; leave
      the meeting before answering → prompt retracts.
- [ ] §2f: start a manual recording, then join Zoom → zero UI; ledger shows Suppressed (recording).
- [ ] Discord: idle in a voice channel (mic only) → no prompt ever; enable the webcam in Discord →
      "Call detected" prompt appears. (Discord is NOT installed on the dev box — this item is
      unverifiable until it is; the webcam ConsentStore schema itself was verified live
      2026-08-10.)
- [ ] Sleep: sleep the machine during an auto recording → wake → verify the meeting row EXISTS
      in the DB and is finalized (the placeholder save completes via the teardown drain shortly
      AFTER resume) AND T9 "Iago suspended with your system. Recording saved." appears.
- [ ] Modern Standby runway (electron#47739 caveat): on Modern Standby (S0ix) hardware, observe
      whether the 'suspend' handler's dispatch completes before the freeze (log line present at
      suspend) or only on wake — either way the meeting must be finalized after resume.

## Surfaces
- [ ] v2 window (default surface): verify 348×192 frameless card, top-center 48 px below the
      top edge on the cursor's display, never steals focus, absent from screen-share/capture
      (content protection, incl. the FIRST frame — the win32 opacity shield must prevent any
      pre-protection flash or capture leak), stays above the meeting app after hide/show
      ('screen-saver' z-order re-assert), absent from taskbar; countdown ring ticks live.
      Note: the window is deliberately NOT draggable in Phase 1 (electron#42282 —
      `-webkit-app-region: drag` is broken under `focusable:false` on Win11).
- [ ] Tray: status line reflects mode; pending items appear/disappear per phase with no zombie
      entries; Pause detection freezes everything and flips to Resume detection.
- [ ] Settings: all rows render; master toggle greys rows 2–7; countdown select enabled only in
      auto mode; Advanced sliders persist across restart (check settings.json) and take effect
      (e.g. dwell 3 s prompts faster; grace 60 s counts from 60).
- [ ] Focus Assist ON: toast suppressed but banner + tray still carry the prompt; ledger shows
      Expired for unanswered prompts.
