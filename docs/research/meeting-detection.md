# Meeting Detection — Research Report

**Status:** Research complete, pre-design. Feeds a future `docs/designs/meeting-detection.md`.
**Date:** 2026-08-09
**Goal:** Iago should notice when a meeting starts on this computer, pop a notification offering to start recording (or auto-start), and auto-stop when the meeting ends — like Granola, Circleback, Fathom 3.0, Notion AI Meeting Notes.
**Primary platform:** Windows 10/11 (this fork's only real build/test target). macOS mechanisms documented for completeness.

This report synthesizes five parallel research passes: (1) Iago codebase survey, (2) closed-source product teardowns, (3) OS-level API mechanisms, (4) open-source reference implementations, (5) calendar + browser-tab signals.

---

## 1. Executive summary

Every serious bot-free local recorder converged on the **same primary signal: "which process currently holds the microphone"** — plus a classification layer to decide whether that process is a meeting, plus hysteresis (debounce/grace/cooldown) to avoid being a false-positive machine.

- **Granola documents its mechanism outright**: "By detecting that your microphone is in use, Granola will prompt you to take notes… The body shows the name of the app using your microphone." Calendar is a *labeling* layer (title, attendees), not the trigger.
- **On Windows there are two complementary mic-in-use primitives**: the `CapabilityAccessManager\ConsentStore\microphone` registry (cheap, event-driven via `RegNotifyChangeKeyValue`, gives exe path; `LastUsedTimeStop == 0` ⟺ in use) and **WASAPI audio-session enumeration** (`IAudioSessionManager2` → sessions with `AudioSessionStateActive` → PID; precise start/end edges, event callbacks). The best open-source Windows implementation (screenpipe) uses WASAPI; the registry is the zero-COM quick path.
- **No single signal is sufficient.** Browsers attribute mic use to `chrome.exe` (not "a Meet call"); Discord idles holding the mic; Zoom holds the mic in the pre-join screen and *between* back-to-back calls (Granola documents merged-transcript failures from exactly this). Best-in-class = **weighted fusion**: mic-holder identity + app allow/deny catalog + window title/class + webcam-in-use + render-side audio/VAD + calendar prior, run through a small state machine with a start debounce (5–15 s) and an end grace period (20–30 s).
- **End detection is a disjunction of four signals** (Granola's documented set): call app releases the mic; N-minute silence timeout (Granola: 15 min); calendar end time (calendar-linked only); system sleep. Auto-stop should be **undo-able** ("Keep Recording") and have a minimum-session guard (Cluely: 2 min).
- **Iago is unusually well positioned**: `CalendarManager.showNotification()` already implements the exact notification-with-actions → `startMeeting()` pattern; the Rust native module already does WASAPI (loopback capture) so adding session enumeration is incremental; `startMeeting()/endMeeting()` already have the re-entrancy guards a new automatic trigger path needs.

**Recommended shape (details in §8–9):** a new `electron/services/MeetingDetector.ts` (EventEmitter singleton, mirrors CalendarManager wiring) fed by a native-module WASAPI/registry watcher, with a confidence-scored state machine, prompting by default and offering opt-in auto-start. Phase 1 (registry watch + process catalog + debounce/grace) is ~days of work and covers native Zoom/Teams/Discord-exclusion on Windows.

---

## 2. How the closed-source products do it

### 2.1 Three architecture families

| Family | Products | "Detection" is… |
|---|---|---|
| Calendar → bot joins meeting | Otter, Fireflies, Read.ai (classic), tl;dv (bot mode) | A scheduler dispatching a bot to a meeting URL. Not relevant to Iago. |
| **Local on-device detection** | **Granola, Circleback, Notta, Fathom 3.0, Notion, Cluely** | Watching OS signals — primarily mic-in-use + owning process. **This is our category.** |
| Platform-native | Zoom AI Companion, Teams auto-record | The conferencing app records itself. |

### 2.2 Granola (the reference implementation)

- **Trigger:** mic-in-use; notification body names the app holding the mic. Notification **title varies by app**: "Huddle detected" (Slack), "Call detected" (FaceTime/WhatsApp), "Meeting detected" (rest).
- **Notifications are Granola's own popup windows** (top-right), *not* native OS notifications — immune to Focus/DND (which is exactly when people are in meetings), richer affordances. Ad-hoc detections get a dashed left border; calendar ones a solid colored bar.
- **Prompt, never silent auto-record.** CTA = "Take Notes". Exception: if you already opened an upcoming meeting's note, transcription auto-starts at the scheduled start time.
- **Calendar reconciliation:** a call detected within **15 minutes after** a scheduled event inherits that event's title/attendees. Calendar notifications only fire for events with **≥2 attendees**, 1 minute before start.
- **End detection (documented):** transcript length + whether the call software still holds the mic + (calendar-linked only) scheduled end time; **15-min silence timeout**; system sleep. Documented failure: Zoom keeps the mic active between back-to-back calls → **two meetings merge into one transcript**. macOS auto-end detection requires admin rights (privileged helper for per-process mic attribution).
- **Windows requires no extra permissions** ("automatically granted"); macOS needs Mic + Screen&System-Audio Recording; Accessibility only for Zoom speaker-tags and the auto chat message.
- **Consent features:** automated chat message ("I'm using granola.ai to transcribe") posted only when transcription started AND speech was captured AND the meeting window is focused ("you won't notify an empty room"); virtual-camera watermark; "never stores audio".

### 2.3 Circleback (clearest auto-start/auto-end spec)

- "Circleback detects when an app (like Zoom or Google Meet) **starts using your microphone** and sends you a notification with the option to record."
- **Auto-start with countdown**: "recording will begin automatically after a short countdown… click **Don't Record** to cancel." (30 s countdown in the calendar-clock variant.)
- **Auto-end, undo-able**: "recording will stop when your microphone is no longer in use… click **Keep Recording**" to override.
- **Bot→local fallback**: tries to join as a bot; if not admitted, falls back to desktop recording.
- Supports Zoom, Meet, Teams, Webex, Discord, RingCentral.

### 2.4 Others (highlights)

- **Notion AI Meeting Notes:** bot-free, system-audio based, "gentle reminder when it automatically detects meetings" (mechanism unpublished; permission set implies audio-session signal). Start button doubles as consent affirmation. Nice heuristic: offers transcription by default for **recurring events transcribed in a prior instance**. Voice consent message played through speakers; org-enforceable.
- **Fathom 3.0:** local detection; per-meeting capture-mode picker in the prompt (Off / Transcript / Audio / Audio+Video); auto-capture scope enum **All / External / Internal / None** (internal = all attendees share your domain); mute-state detection.
- **Notta:** ships a curated known-app list — **26 apps on macOS / 17 on Windows**; end = calendar end or mic change, 2-min minimum on mic-off.
- **Cluely (Iago's upstream ancestor):** "Accessibility permissions allow us to auto-detect meetings" (macOS); 2-min minimum session on mic-off; moved from 5-min calendar polling to change-listeners; two pre-meeting notifications.
- **Krisp:** cheats — it *is* a virtual audio device in the call path, so detection is trivial. 30 s minimum call length.
- **Recall.ai Desktop SDK** (commercial SDK powering several products): event model worth copying — `meeting-detected` (fires also for meetings **already in progress at init**), `meeting-updated` (title/URL arrive *late*, after detection), `meeting-closed`; 2-min network-loss auto-stop.

### 2.5 UX details worth copying (condensed)

1. Prompt by default; auto-start is opt-in **and** cancellable with a visible countdown.
2. Name the app in the notification body ("Zoom is using your microphone") — user-verifiable, builds trust.
3. Vary title by context (Meeting/Call/Huddle detected); distinguish ad-hoc vs calendar provenance visually.
4. **"Not a meeting" and "Ignore this app" actions that are remembered** — the single highest-leverage anti-annoyance feature.
5. Own in-app popup rather than native toast (survives DND). (Trade-off vs Iago's existing native-Notification pattern — see §10 Q4.)
6. Auto-stop must be undo-able (Keep Recording) + Resume-after-end on the same note.
7. Calendar = naming/scoping layer: ±15-min reconciliation window, ≥2-attendee filter, recurring-series learning.
8. Auto-record scope as a 4-way enum (All/External/Internal/None), not a boolean.
9. Floating live indicator while recording with another app focused (Iago's overlay already is this).
10. Handle the cold-start case: detect meetings already in progress when the app launches.

---

## 3. Windows detection mechanisms (primary platform)

### 3.1 CapabilityAccessManager ConsentStore registry (cheap, no COM)

Since Win10 1903 the OS records per-app capability usage:

```
HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone
  <PackageFamilyName>                      ← packaged (MSIX) apps, e.g. new Teams
  NonPackaged\C:#Users#dan#...#Zoom.exe    ← win32 apps, path with \ → #
    LastUsedTimeStart  REG_QWORD  (FILETIME)
    LastUsedTimeStop   REG_QWORD  (FILETIME; **0 while in use**)
```

- **Detection rule: `LastUsedTimeStop == 0` ⟺ that executable currently holds the mic.** Identical schema under `ConsentStore\webcam` (camera-on = high-confidence meeting booster).
- **Event-driven**: `RegNotifyChangeKeyValue(hKey, watchSubtree=TRUE, REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_THREAD_AGNOSTIC, event, TRUE)`. One-shot (re-register after each hit); `REG_NOTIFY_THREAD_AGNOSTIC` is mandatory from Node/libuv threadpools; notification is coarse (re-enumerate subkeys on wake). Hybrid with a 2–5 s safety poll.
- FILETIME→JS: `new Date(Number(ft / 10000n - 11644473600000n))`.
- **False positives:** Discord holds the mic while idle in a voice channel; dictation/Voice Access; games; meeting apps hold the mic while muted (good for end-detection, bad for "someone is talking") and in the pre-join screen.
- **False negatives / limits:** browser meetings attribute to `chrome.exe`/`msedge.exe` (tab-blind); new Teams' consent-store identity (packaged PFN vs `msedgewebview2.exe`) is **unverified — spike this first**; exclusive-mode/ASIO may bypass; only most-recent access stored (missed edges unrecoverable).
- **Verdict:** best cheap wake-up trigger. Never a standalone classifier.

### 3.1b Field notes from shipped implementations (added 2026-08-10, external survey)

Survey of 15+ OSS implementations (busylight / Home Assistant / local-recorder
ecosystem). **No reusable library exists in any language** — every serious
project vendors ~60 lines of this mechanism; do the same. Corrections and
hardening beyond §3.1:

- **New Teams' ConsentStore identity — ANSWERED**: packaged PFN
  **`MSTeams_8wekyb3d8bbwe`**, a *direct* subkey of the capability key (NOT
  under `NonPackaged`). TEAMS2HA reads exactly this key in production. A
  scanner that only walks `NonPackaged` misses new Teams entirely. (Keep the
  planned local spike to confirm usage-recording on this machine's build.)
- **Stale `Stop == 0` — design for it from day one**: if an app crashes or is
  force-killed while holding the mic, `LastUsedTimeStop` stays 0 **forever**
  → permanent false "in a meeting". TEAMS2HA hit this in production
  (2026-07-13). Mitigation: only trust an *active* reading after that entry
  has been observed *inactive* at least once since app start or system
  resume; detect resume via a poll-tick gap > 60 s and re-arm the trust flag.
  Accepted cost: a call already in progress at detector startup goes
  undetected until it ends.
- **Harden the rule**: require `LastUsedTimeStart != 0 && LastUsedTimeStop == 0`,
  never `Stop == 0` alone — never-used/degenerate keys can otherwise read as
  active.
- **Hive**: user apps register under HKCU; SYSTEM/service-hosted capture
  registers under the same path in **HKLM** (hass-workstation-service reads
  only HKLM because it runs as a service). Read HKCU, add HKLM if service
  capture ever matters.
- **Debounce**: turning a device on/off produces a burst of registry writes;
  debounce transitions ~200–500 ms before acting (litra-autotoggle exposes an
  explicit `--delay` flag for exactly this).
- **Enumerate explicitly** (direct children = packaged PFNs, plus
  `NonPackaged` children); don't recurse blindly — naive recursion also
  visits the capability root and any future intermediate keys.
- **WASAPI addendum to §3.2**: TEAMS2HA verified on real calls (2026-07-26)
  that new Teams' in-app mute is **invisible to WASAPI** — per-session
  `ISimpleAudioVolume` and endpoint `IAudioEndpointVolume` mute stay `false`
  through mute toggles, and the old Teams behavior of releasing the capture
  session on mute is gone (a commit relying on it broke). Per-app mute state
  requires the Teams local WS API (`isMuted`; unstable — Stream Deck plugin
  delisted 2025, settings toggle hidden in some builds) or UI Automation.
- **Reference implementations** (mind the licenses — several are unlicensed,
  read-don't-copy):
  - [`BasedHardware/omi` `micConsentStore.ts`](https://github.com/BasedHardware/omi/blob/main/desktop/windows/src/main/meeting/micConsentStore.ts)
    — MIT; the only event-driven implementation found
    (`RegNotifyChangeKeyValue` one-shot + re-arm, self-exclusion, `#`→`\`
    decoding, packaged + NonPackaged). Best structural reference for an
    Electron/TS implementation.
  - [`jimmyeao/TEAMS2HA`](https://github.com/jimmyeao/TEAMS2HA)
    `registry_monitor.rs` + `wasapi_monitor.rs` — **no license**; read for
    the staleness guard and WASAPI caveats only.
  - [`timrogers/litra-autotoggle`](https://github.com/timrogers/litra-autotoggle)
    — MIT, Rust `winreg`, 500 ms poll + debounce.
  - [`Formlabs/Hackathon-2021-CheckMeet` `driver_win.py`](https://github.com/Formlabs/Hackathon-2021-CheckMeet/blob/master/service/driver_win.py)
    — clearest ~45-line statement of the algorithm; **no license**.
  - [`ADeltaX/SnitchCapLib`](https://github.com/ADeltaX/SnitchCapLib) — MIT;
    wraps the private WinRT `Windows.Internal.CapabilityAccess.Management`
    `CapabilityUsage` + WNF push notifications (what the shell uses). Higher
    compat risk than `RegNotifyChangeKeyValue` for negligible gain; noted for
    completeness.

### 3.1c Second-pass findings: edge cases, confirming signals, dead ends (added 2026-08-10)

Deeper follow-up survey (primary sources: project source code, GitHub issues,
Microsoft docs/KBs, the complete Microsoft-Windows-Audio ETW manifest).
Confidence markers inline; dead ends listed so nobody re-investigates them.

**Additional edge cases (design-relevant):**

- **Debounce on START, not just write bursts — highest-value item.** Apps
  open the capture device just to *enumerate* it and close immediately
  without streaming: Chromium does it when merely opening youtube.com;
  Telegram Desktop does it on every chat switch (litra-autotoggle#19,
  tdesktop#28733). Require a minimum dwell (~1–2 s of continuous
  `Stop == 0`) before declaring a meeting. (The plan's 12 s dwell already
  covers this — keep it; don't shorten below ~2 s.)
- **Track a SET of claimants, not a boolean.** Virtual cameras/mics (OBS
  Virtual Camera, NVIDIA Broadcast) produce overlapping open/close pairs;
  a boolean state machine wedged permanently in litra-autotoggle#107.
- **Detector-is-blind self-check.** If "Let desktop apps access your
  microphone" is OFF (or GPO force-denied), usage recording likely stops
  entirely while desktop apps may still capture (verified for the location
  capability when its toggle was flipped; microphone analogue MEDIUM
  confidence). At startup read `ConsentStore\microphone\NonPackaged\Value`
  (`Allow`/`Deny`) and surface "cannot detect" instead of "no meeting" on
  `Deny`.
- **Win11 24H2/25H2: a second store exists.** `camsvc` now maintains
  `C:\ProgramData\Microsoft\Windows\CapabilityAccessManager\CapabilityAccessManager.db`
  (SQLite + WAL) logging camera/mic/location/**screen-capture** access —
  surfaced by a Microsoft-acknowledged 500 GB WAL-growth bug (KB5095093).
  Richer than the registry (and a potential screen-share signal) but
  undocumented, ACL-protected, and live-written — do NOT read it live;
  registry remains the interface. Also: never implement detection by
  re-REQUESTING a capability in a loop — that access pattern is what
  produced the WAL pathology.
- **New Teams process split — watch item.** `ms-teams_modulehost.exe` now
  runs alongside `ms-teams.exe` (perf redistribution). If capture moves into
  the module host, ConsentStore attribution may shift and break an exe/PFN
  allowlist. Version-pin per-app assumptions and re-test on Teams updates.
- **Zoom: `CptHost.exe` is still current** in the 6.x SDK lineage
  (`aomhost64.exe` coexists, doesn't replace it — Zoom SDK FAQ).
- **Browser sandbox caveat**: some sandboxed browser modes (Brave Tor,
  certain Firefox configs) may not appear in ConsentStore at all
  (Den-Sec/busylight README; MEDIUM).

**WNF refinements (if event-driven via the private API is ever chosen):**
the WNF state name is returned at runtime by
`CapabilityUsage.GetWNFStateNameForChanges()` — never hardcoded; the WNF
payload carries no data (re-read the registry in the callback); subscribe
with the current changestamp to suppress a spurious immediate callback; the
one real advantage over `RegNotifyChangeKeyValue` is that the subscription
is persistent (no one-shot re-arm race). Cost: three undocumented ntdll
imports. `RegNotifyChangeKeyValue` remains the sane default.

**Confirming signals worth knowing about (never primary):**

- **Bluetooth A2DP→HFP profile switch**: Windows flips a BT headset to
  hands-free profile only on ACTUAL stream activation — inherently immune
  to the enumerate-and-close false positive. BT-only, and some users run
  tools that disable HFP (win-bt-stereo-vs-handsfree, SoundGuard).
- **Discord without OAuth**: the local IPC pipe (`\\?\pipe\discord-ipc-0..9`,
  TCP fallback 6463-6472) auto-grants scope `rpc.local` to native
  connections — yields `SPEAKING_START/STOP` (user speaking) but NOT
  voice-channel membership. Enrichment only.
- **USB HID Telephony (usage page 0x0B)**: Teams-certified mics/headsets
  (incl. Yeti X) carry off-hook/mute usages; off-hook is a host→device
  OUTPUT report and cannot be sniffed passively, but the collection is
  user-mode openable (not on Windows' exclusive TLC list) — input/feature
  reports are device-specific. Needs per-device testing; not a proven
  technique.
- **PowerToys Video Conference Mute is NOT a reference**: deprecated v0.88
  (Jan 2025); its camera path was a DirectShow proxy filter requiring
  per-app opt-in, its mic path was endpoint-global `IAudioEndpointVolume`
  mute, and it never read ConsentStore. One reusable detail: it selected the
  default device with role `eCommunications` (not `eConsole`) — correct for
  call detection. The Win11 tray "call controls" (Win+Alt+K) require per-app
  opt-in and are NOT a universal in-call oracle.

**Dead ends (checked, do not re-investigate):**

- **ETW/Event Log**: the complete Microsoft-Windows-Audio manifest has NO
  capture-session lifecycle events carrying a client PID (only Verbose
  glitch telemetry), and zero events mapped to any Event Log channel.
- **Chrome DevTools Protocol** for per-tab detection: requires owning
  browser launch (`--remote-debugging-port` can't attach to a running
  instance); no prior art.
- **ADeltaX blog**: no CapabilityAccessManager writeup exists; SnitchCapLib
  source is the only artifact.
- **Slack huddles**: no Windows-specific signal in the OSS record — generic
  mic-in-use is the only detector (macOS-only project exists).
- Unresolved (nobody has sourced these; need local instrumentation if they
  matter): exact Start/Stop write timing across sleep/hibernate/fast-startup;
  RDP mic-redirection attribution; whether Settings "clear recent activity"
  deletes ConsentStore keys; Webex and Meet-PWA specifics.

### 3.1d Third-pass findings: bug-report archaeology (added 2026-08-10)

Deep read of production implementations' issue trackers (Nudge, HASS.Agent,
hass-workstation-service, home-assistant-win-companion, otter, typewhisper,
whisper-sync, omi fork, meetily, WindowsEdgeLight, AutoKeyLight, MicAlert).
These are failures that shipped past an architecture pass and surfaced later.

**Mechanism corrections/hardening:**

- **`IMFSensorActivityMonitor` — a SUPPORTED, event-driven, per-process,
  per-DEVICE alternative exists** (Media Foundation, `mfidl.h`, Win10 1703+,
  desktop apps; sample in microsoft/Windows-Camera). Push-based callbacks
  with an explicit per-process `GetStreamingState()` — no registry, no
  zombie keys, and it identifies WHICH device (ConsentStore structurally
  cannot). Camera-verified; **mic coverage unverified — spike it**. At
  minimum it's the right camera path and a cross-check for the mic path.
  This corrects earlier passes' "no supported push API" conclusion.
- **Read FOUR keys**: {HKCU,HKLM} × {microphone,webcam}. Services and some
  packaged apps record ONLY under HKLM (named defect in Nudge #119, fixed
  #124). `KEY_READ` already includes `KEY_NOTIFY`; HKLM read needs no
  elevation.
- **Accept both REG_QWORD and REG_DWORD** for the timestamps — a strict
  64-bit type check silently reads "never in use" on some systems (hit
  independently by MicAlert and WindowsEdgeLight). Coerce.
- **Zombie leaves are worse than stale zeros**: HASS.Agent #350 — an
  orphaned `<app>_old` key with Stop==0 survived reboots, uninstall, agent
  reinstall; user did a full Windows factory reset; real cause found 16
  months later. Diagnostic signature: state tracks new claimants but never
  returns to off. Also: NonPackaged keys are exe PATHS, so versioned
  installers (Discord, Slack) accumulate one potential zombie per version.
- **Track per-leaf state, act only on OBSERVED transitions, seed baseline
  at startup** (convergent design in whisper-sync/meetily/omi-fork). Makes
  zombies inert without identifying them; an already-running meeting at
  startup is the accepted blind spot.
- **Asymmetric staleness guard** (Nudge #124): for NonPackaged entries the
  key name IS the exe path — cheap "is that process running" check; for
  packaged PFN entries trust unconditionally (no cheap PFN→process
  resolution; guarding would false-negative every Store app incl. Teams).
- **Permanent legitimate claimants exist**: Voicemeeter/Creative audio
  services hold the mic 24/7 and the OS agrees (hass-workstation-service
  #32, open since 2021). Ship a user-editable claimant exclusion list.
  Note: this population overlaps virtual-soundcard users, for whom WASAPI
  enumeration ALSO fails (otter #3: Teams captures from SteelSeries Sonar's
  virtual device, default-endpoint session enumeration returned nothing) —
  same users, opposite failure modes.
- **Polling undercounts sessions**: the registry stores only the most
  recent Start, so two sessions inside one poll interval collapse and a
  short session (3s Meet join-leave) can vanish entirely. And **sample
  transitions, not levels** — typewhisper #351 read "OPEN" in 98% of
  samples and wrongly concluded "never released"; counting Start
  transitions showed the truth. Strongest argument for RegNotify in the
  corpus; even so, Nudge ships a 4s rescan backstop behind its watcher —
  keep one.
- **ConsentStore can disagree with the taskbar mic indicator** (two
  independent post-Win10-update reports: sensor True, icon absent). It is
  USUALLY the indicator's source, not ALWAYS — don't treat the indicator
  as an oracle for self-checks.
- **Windows may write ConsentStore asynchronously after the device
  transition** (hypothesized, unmeasured) — an unfixable latency floor no
  poll rate beats. Instrument per-boundary (app→registry→poll→consumer→UI)
  and test on/off transitions separately (off can be slower); test matrix:
  packaged + NonPackaged + two simultaneous claimants.

**Policy hardening (the mechanism was right and the policy still failed):**

- **Teams helper `MicrosoftOfficeHub` holds the mic with a mere CHAT window
  open** (Nudge #128, post-rewrite regression). Consequences: never treat
  "comms app in foreground" as evidence; never match bare app-name title
  keywords (require call/meeting-specific tokens); require the comms app to
  OWN the mic leaf.
- **Filter Windows Hello / OS-internal webcam claimants** (`hello`,
  `windows.internal`, `cloudexperiencehost` package patterns) or every
  lock-screen sign-in reads as camera-on — undercuts any "camera always
  means meeting" rule.
- **Strip Chromium/Edge tab-count title prefixes** (`(2) `, `(99+) `)
  before title matching — silently emptied Nudge's Windows title parsing.
- **Two-signal AND + five-state machine** (idle→candidate→active→ending→
  ended) is the convergent shape; "app running" ≠ "in a meeting"
  (Teams/Zoom idle in background all day). Prompt-first default confirmed.
- **Browser-hosted meetings stay unsolved by mic-claimant alone**:
  whisper-sync excludes browsers from its default watch list and defers
  Meet entirely; omi-fork's live test confirmed a real Meet tab produced
  candidate-but-not-capturing. Decide explicitly: separate mechanism or
  documented exclusion.

**Recorder-side (directly Iago-relevant):**

- **Never build the capture session on the trigger path**: a fresh WASAPI
  capture session costs ~0.15s at the device but apps measured 3.4-3.7s of
  SILENTLY DROPPED SPEECH end-to-end (typewhisper #329). Pre-warm on
  session end/device change; open async and buffer from first frame; use
  idle-timeout release (not release-per-use); don't show "recording" until
  capture is live. Corollary: your own idle session churn drives the OS mic
  indicator and other detectors — **exclude own exe** and mind churn.
- **Teardown must be allSettled**: omi-fork's Critical audit finding — a
  partial teardown failure left a HOT MIC open.
- **Diagnostic surface is a product requirement**: a user-invoked "why do
  you think the mic is in use?" listing every leaf with Stop==0 across both
  hives (hive/path/claimant/start-time) + documented remediation. Every
  project lacking this burned user-days (one factory reset). Keep it
  on-demand output, not logging, to respect app-name privacy constraints.

**Cheap complementary signal:** `SHQueryUserNotificationState` (shell32,
one call): `QUNS_PRESENTATION_MODE`/`QUNS_BUSY`/fullscreen — the nearest
available proxy for the screen-share bit, which has NO public query API
(the Windows.Graphics.Capture yellow border is shell-drawn, unqueryable —
now confirmed from two directions). "Mic-in-use + presenting" covers most
busy-light semantics without Graph/Entra.

**Novel technique for our own testing:** ConsentStore's Start/Stop for a
target exe is a zero-instrumentation probe of another process's capture
timing (typewhisper validated it against recorded WAV length to ~0.4s) —
useful for validating our detector without touching the app under test.

**Still uncleared** (no data anywhere; needs local instrumentation if it
matters): multi-user/fast-user-switching, sleep/resume write timing,
AV/EDR interference with registry watchers, Windows N; MuteDeck's
"troubleshooting meeting detection" KB exists but its article URLs
resisted discovery — worth one more attempt with working search.

### 3.1e Fourth-pass findings: WNF names, subsystem failure modes, local ground truth (added 2026-08-10)

Sources not previously mined: public WNF state-name dumps, MuteDeck's KB,
German/Chinese/Japanese dev communities, StackExchange, and an EMPIRICAL
SURVEY OF THIS MACHINE's ConsentStore.

**Notification layer — named WNF states exist (Tier 1):**

- `WNF_CAM_MICROPHONE_USAGE_CHANGED` / `WNF_CAM_CAMERA_USAGE_CHANGED`
  ("usage of the capability changes"), `WNF_CAM_MICROPHONE_ACCESS_CHANGED`
  (privacy-TOGGLE changes — the notification for our blindness self-check),
  `WNF_CAM_CDS_DEVICE_PRIVACY_SETTINGS_CHANGED`. Names stable in public
  dumps 2019→current (rbmm/WnfNames; himselfv/viper); **encoded 64-bit
  values are NOT stable across builds — never hardcode the hex**, keep
  SnitchCapLib's runtime `GetWNFStateNameForChanges()` approach.
- **`WNF_AUDC_CAPTURE` — spike candidate**: Microsoft's own description:
  "reports the number of, and process ids of, all applications currently
  capturing audio" (returns `WNF_CAPTURE_STREAM_EVENT_HEADER`). Audio-engine
  layer — PIDs directly, no path/PFN parsing, no zombie keys. Zero public
  consumers; struct undocumented (needs reversing audiosrv.dll). Sibling:
  `WNF_AUDC_PHONECALL_ACTIVE` fires on active **Communications-category
  streams** — an orthogonal meeting signal nobody uses.

**Subsystem failure modes (Tier 1 — feeds the diagnostic surface):**

- The 24H2 `CapabilityAccessManager.db` is **SYSTEM-ACL'd** (user-mode
  cannot read it without elevation; schema: `BinaryFullPaths` →
  `NonPackagedIdentityRelationship` → `NonPackagedGlobalPromptHistory`).
- A real 2026 user population has a **damaged/disabled CAM subsystem**: the
  WAL-bloat bug (30–276 GB reported; persists post-KB5095093 for some) has
  users following circulated fixes that `net stop camsvc` and delete DB
  files — **stopping the service that writes ConsentStore**, and a
  half-deleted DB reportedly breaks mic capability itself. Diagnostics must
  distinguish "camsvc not running / keys absent" from "no meeting".
- New pathological claimant class: **high-frequency churners** (Dell
  SmartByte hammers capability logging continuously) — distinct from
  permanent claimants; a Stop==0 watcher sees constant flapping; debounce
  must handle churn, not just startup.
- ConsentStore is a **one-way log, experimentally proven** (msxfaq.de):
  hand-writing `Stop=0` does NOT raise the tray indicator. And a dated
  independent report that a 2026 Win11 update changed registry behavior —
  converging with the DB migration from another direction.
- **24H2 alternate key shape to verify**: one report (location capability)
  shows `NonPackaged\Executables\<bare.exe>` instead of the #-encoded full
  path. If it generalizes to microphone, the path model is incomplete.

**Policy facts:**

- **Teams marks the mic in-use even when MUTED and even when joined with
  "no audio"** (msxfaq.de, experimentally). Feature for meeting detection;
  false positive for is-the-user-talking. Mute state is never in the
  registry.
- **MuteDeck (most mature commercial tool) uses UI/accessibility scraping,
  NOT mic-in-use** — and its KB documents the cost: Zoom needs "keep
  controls visible", Webex is English-only ("Cisco actively works against
  third-party integrations"), web meetings need a browser extension
  (localhost:3491), and it can only track ONE call at a time. Strong
  evidence against any UI/title-scraping fallback.
- **Webex spawns a dedicated per-meeting process** (process-presence works
  for Webex only; Teams runs the same exe for chat) — Qiita. Resolve the
  Teams PFN **dynamically** (`Get-AppxPackage -Name MSTeams`) rather than
  hardcoding (SEM.WebCamMonitor's approach).
- **Exclusive-mode capture streams may not appear as WASAPI sessions at
  all** (tally SPEC.md full read) — holes the WASAPI fallback in addition
  to virtual soundcards; the camera path has no WASAPI second opinion.

**Local ground truth (THIS machine, 2026-08-10 survey — HKCU/HKLM, mic+cam):**

- HKCU microphone: **65 NonPackaged leaves + 12 packaged**; HKLM exists but
  is empty here (present, unused — HKLM readiness still cheap insurance).
- **Aqua Voice has ~40 leaves — one per Squirrel version directory**
  (app-0.2.11 → app-0.18.2): the per-version zombie-accumulation finding,
  observed at scale on a real machine.
- **A live permanent claimant exists right now**: Winpepper.exe (push-to-
  talk dictation) holds `Stop==0` at survey time. Iago.exe itself is also
  in the store. **Exclusion list must include Winpepper and self.**
- **No `MSTeams_8wekyb3d8bbwe` entry exists on this machine** despite Teams
  use — new Teams has never recorded mic usage here (only a Teams-classic
  leaf from 2025). The "verify new Teams locally" spike is REAL and open.
- All NonPackaged timestamps here are REG_QWORD; both hives' `Value=Allow`.
- Windows Hello (`Microsoft.BioEnrollment`) present under webcam (confirms
  the filter requirement); Insta360 `VirtualCameraService.exe` and two
  different ffmpeg.exe builds appear as webcam claimants.

**Empties this pass** (checked, dry): NirSoft (no such tool), SystemInformer
(no mic/cam feature, no WNF table), Geoff Chappell (no WNF section),
Zenn, Sourcegraph/grep.app/searchcode/GitLab/Codeberg (nothing new), HA
forums (nothing beyond GitHub issues), Granola/Krisp/Otter/tl;dv/Fathom KBs
(publish nothing). AutoHotkey forum thread t=76726 is 403-walled (OP
recovered: they used tray-icon detection and found it inadequate; replies
unretrieved — needs a browser if ever needed).

### 3.1f Fifth-pass findings: local 25H2 verification + walled sources (added 2026-08-10)

Local empirical checks (Windows 11 25H2 build 26200) plus browser-based
retrieval of sources that block plain HTTP.

- **`NonPackaged\Executables\` alternate key shape CONFIRMED locally** for
  the `location` capability (bare exe names: chrome.exe, msedgewebview2.exe,
  dllhost.exe...) — NOT yet under microphone/webcam. Handle both shapes
  (three lines); watch for migration to mic.
- **CAM SQLite db absent on this 25H2 machine** — the store is not
  universal; the registry remains the only dependable interface. camsvc
  running; Teams WS API port 8124 closed (opt-in, not enabled).
- **Dynamic PFN resolution verified** (`Get-AppxPackage -Name MSTeams` →
  `MSTeams_8wekyb3d8bbwe`) while NO ConsentStore mic leaf exists for it —
  package installed, usage never recorded; the new-Teams attribution spike
  stands.
- **camsvc is load-bearing beyond privacy** (Reddit, multiple threads):
  disabling it breaks the microphone itself, Wi-Fi discovery, and the
  Microsoft Store; KB5095093's WAL cleanup triggers asynchronously ~a day
  after install; manual WAL deleters sometimes killed Wi-Fi. Never advise
  disabling; detect-and-report (three-outcome rule).
- **Phantom-indicator claimant class**: svchost-hosted voice-activation
  (Cortana wake-word) holds a permanent mic session invisible in per-app
  Settings; OEM audio (MSI SoundTune, Nahimic) keeps the indicator lit
  24/7. Extends the exclusion-list class beyond Voicemeeter/Winpepper to
  OS/OEM services.
- **MuteDeck full inventory** (help center crawled): desktop = UI scraping
  (Zoom needs controls-visible AND misdetects with multiple installed Zoom
  versions — restart after updates; Webex English-only "Cisco actively
  works against third-party integrations"); web = DOM extension over
  localhost:3491 (blocked by Chrome Enterprise runtime_blocked_hosts —
  companies block extensions on Meet specifically — and Brave Shields);
  Discord is their ONE API-paired integration; single-active-call limit.
- **Binary archaeology thin**: audiosrv.dll strings yield only "PhoneCall";
  no cheap shortcut to the WNF_AUDC_CAPTURE struct — real reversing
  required if that spike is pursued.
- **AutoHotkey thread t=76726 replies: permanently unretrievable**
  (Cloudflare Turnstile defeats even headed Chrome; site forbids archiving;
  RSS 403). OP used tray-icon detection and found it inadequate. Closed.

A consolidated by-topic reference of ALL five passes now lives in the
mutastic repo at `docs/meeting-detection-notes.md` (mutastic implements
independently; that doc is the shared knowledge base).

### 3.1g Sixth-pass findings: live experiments + Privacy-Auditing channel (added 2026-08-10)

Live experiments on this machine (25H2) plus targeted research into the leads
they produced.

- **First measured ConsentStore write timing** (ffmpeg held the mic 6 s,
  100 ms registry poll): process launch → `Start` written in **+1.45 s**
  (upper bound, incl. app init); capture end → `Stop` written in **≤ ~1 s**.
  No published timing exists anywhere — these are first numbers. A 750 ms–2 s
  poll matches the OS's own write latency; camsvc, not the watcher, bounds
  detection latency. Leaf was created on first-ever use and persisted.
- **`Microsoft-Windows-Privacy-Auditing/Operational`** — camsvc's own ETW
  provider (CapabilityAccessManager.dll), channel **enabled by default**
  (verified locally; 100 MB cap). Full 21H2+24H2 manifests prove: NO usage
  events (consent/DB lifecycle only, IDs 1000–1025) — the no-ETW-for-usage
  dead end is now proven, not inferred. BUT it is a supported passive
  diagnostic input: Event 1004 = consent value changed (fire the
  privacy-toggle blindness re-check); Events 1022/1023 = CAM database
  recovered, "old data was lost" (expect in the wild — three GitHub tools now
  exist solely to delete the WAL). Schema is version-gated (21H2: 16 events;
  24H2: 26 events, 1014/1015 field layout changed). Zero public consumers —
  virgin territory.
- **IMFSensorActivityMonitor mic question is now cheaply falsifiable**: the
  official sample applies no device-type filter (camera-only-ness is the
  sample's own DeviceClass::VideoCapture enumeration choice; the monitor
  callback prints every report). Run monitor mode with mic hot, camera cold.
  Weak evidence leans negative (frame-server infrastructure; MFSensorDeviceType
  doc language is camera-only).
- **New unverified audio-side WNF surface**: audiodg.exe RPC
  `AudioDGGetDeviceGraphWnfStateName` (per-device-graph WNF state names) +
  `Windows.Media.Devices.Internal.AudioDeviceBroker` (RS4 RPC dump). Also:
  the `Windows.Internal.CapabilityAccess.Management` namespace had only
  provisioning interfaces on RS4 — `CapabilityUsage` is build-dependent.
- **Closures**: Microsoft patents don't document the mechanism; Wine/ReactOS
  don't implement it; `WNF_CAPTURE_STREAM_EVENT_HEADER` has zero web
  occurrences (local reversing only); Velociraptor parses ConsentStore as a
  forensic artifact; Windows 11 Settings' 7-day "recent activity" is the CAM
  SQLite db surfacing, not the registry.

### 3.1h Seventh-pass findings: authoritative RE sources + DLL internals (added 2026-08-10)

Authenticated GitHub code search reached Ionescu's WNF catalog, Forshaw's
decompiled RPC clients, and DLL string dumps.

- **CORRECTION — no `WNF_CAM_MICROPHONE_USAGE_CHANGED`.** Ionescu's
  authoritative catalog has the WNF_CAM_* family as entirely `_ACCESS_CHANGED`
  (permission), NO `_USAGE_CHANGED`. Prior passes over-claimed it; retract
  unless a newer-build catalog proves it. Mic-USAGE WNF is the audio-engine
  `WNF_AUDC_CAPTURE`. Exact IDs: WNF_AUDC_CAPTURE=0x2821b2ca3bc4075,
  WNF_AUDC_PHONECALL_ACTIVE=0x2821b2ca3bc1075,
  WNF_CAM_MICROPHONE_ACCESS_CHANGED=0x418b0f2ea3bc5875.
- **Shell reference implementation** (SndVolSSO.dll strings): the taskbar mic
  indicator uses `RtlSubscribeWnfStateChangeNotification` + private WinRT
  `CapabilityConsentManager` (a DIFFERENT class from SnitchCapLib's
  `CapabilityUsage`) + MicrophonePrivacyToastFired. This is the authoritative
  supported detection path.
- **CAM db full schema** (from CapabilityAccessManager.dll strings):
  NonPackagedUsageHistory / PackagedUsageHistory tables with LastUsedTimeStart,
  LastUsedTimeStop, **AccessBlocked** (first-class privacy-denied signal),
  Capability, FileID/ProgramID/BinaryFullPath (or PackageFamilyName), UserSid.
  The DB is a full multi-row HISTORY (purged by timestamp), NOT latest-only
  like the registry — but SYSTEM-ACL'd. Internal source:
  capabilityusageserver.cpp.
- **audiodg RPC CLOSED**: all methods are VPO/protected-media + device-graph
  plumbing; AudioDGGetDeviceGraphWnfStateName is a device-graph state, not
  per-app capture.
- **Teams first-party (live)**: launching new Teams CREATED the packaged
  ConsentStore mic key but with only Value="Prompt"/LastSetTime — NO
  LastUsedTimeStart/Stop until real capture. Corrects passes 4-5 ("no MSTeams
  key" = Teams had simply never run). RULE: packaged key existence != usage;
  read LastUsedTimeStart presence explicitly; treat an absent LastUsedTimeStop
  value as "not in use", never coerce to 0. Live Start/Stop during a real
  Teams call remains the one open live test.

  **RESOLVED live (2026-08-11 Teams test call):** packaged-PFN attribution
  confirmed positive — `MSTeams_8wekyb3d8bbwe` populated `Value=Allow`
  (Prompt→Allow on grant), `LastUsedTimeStart` set, `LastUsedTimeStop=0` while
  in-call. Two undocumented values appear on packaged keys:
  `PersistedInDatabase=1` (proves registry↔CAM-db mirroring — the two are
  views of one write) and `LastUserAnnotatedLabel` (DWord, semantics unknown).
  Webcam MSTeams key had Value=Allow but no usage (camera unused → mic-only
  state is cleanly distinguishable). Winpepper.exe was a concurrent Stop==0
  claimant — a live proof of why two-signal AND is required.

### 3.1i IMFSensorActivityMonitor spike verdict (added 2026-08-10)

**VERDICT: treat as camera-only; the mic detector ships on the ConsentStore
path.** Empirical build was blocked (no usable Windows SDK headers on this
machine; confirming would need a ~1-2 GB SDK install — declined as a poor
trade). Documentary + structural evidence is convergent: the API is Media
Foundation **Frame Server** infrastructure (camera broker,
KSCATEGORY_SENSOR_CAMERA / KSCATEGORY_VIDEO_CAMERA); audio capture runs on a
separate stack (audiodg/audiosrv, KSCATEGORY_AUDIO) that never touches the
frame server; `MFSensorDeviceType` has no audio category; all MS samples/docs
are camera-only.

**Implementation directive:** proceed with the ConsentStore poller exactly as
planned (Tasks 8-9) — it is now exhaustively de-risked and live-validated
against a real Teams call on this machine (§3.1h). Keep the signal source
behind a clean interface (the plan's pure-reducer split already does this) so
a camera-specific push source (IMFSensorActivityMonitor) or an audio-engine
source (WNF_AUDC_CAPTURE, if ever reversed) can be added later without
touching policy.

### 3.2 WASAPI audio-session enumeration (precise, needs COM/MTA)

```
IMMDeviceEnumerator → EnumAudioEndpoints(eCapture|eRender, DEVICE_STATE_ACTIVE)
  → IMMDevice.Activate(IAudioSessionManager2)
      → GetSessionEnumerator() → IAudioSessionControl(2): GetState(), GetProcessId(),
        GetSessionInstanceIdentifier(), IsSystemSoundsSession()
      → RegisterSessionNotification(IAudioSessionNotification)     // new sessions
      → per-session RegisterAudioSessionNotification(IAudioSessionEvents) // OnStateChanged
```

- **"Process X is capturing"** = capture-endpoint session with X's PID in `AudioSessionStateActive`. **"X is rendering"** = same on render endpoint (remote participants' audio exists → strong meeting corroboration). End edge = `Active → Inactive/Expired` (treat `!Active` as the condition; Expired also happens passively).
- **Hard requirements:** callbacks only fire under **COM MTA** (`CoInitializeEx(NULL, COINIT_MULTITHREADED)` on a dedicated native thread — in Electron this must live inside the native addon, marshaled back via `Napi::ThreadSafeFunction`). The enumerator misses sessions created after registration — **seed from the enumerator once, then maintain your own list from `OnSessionCreated`** (documented MS gotcha).
- Per-session peak meters (`IAudioMeterInformation` QI'd off the session control) exist but read 0.0 in exclusive mode and flat-zero while muted — **confirmation only, never the end gate**.
- screenpipe's documented gotcha: `SessionInstanceIdentifier` **rotates when the app switches input device** — don't use it as stable identity; use PID + exe path.
- **Verdict:** the production-grade signal; this is what screenpipe ships. Natural fit for Iago's native module (already WASAPI-literate in `native-module/src/speaker/windows.rs`).

### 3.3 Process/window enumeration

- `CreateToolhelp32Snapshot` + `Process32First/Next` for process names; `EnumWindows` + `IsWindowVisible` + `GetWindowTextW` + `GetWindowThreadProcessId` for titles. **No permissions, no prompts on Windows.**
- Zoom exposes a meeting-specific window class **`ZPContentViewWndClass`** (community-verified, version-fragile — re-verify per Zoom release). Teams titles are notoriously unreliable across versions.
- Electron-only alternative: `desktopCapturer.getSources({types:['window']})` returns window titles cross-platform (already used in `ScreenshotHelper.ts`) — zero native code, but polling-only, slower, and on macOS gated by Screen Recording permission.
- npm: `get-windows` (ESM-only; on **macOS only** also returns the active browser tab URL), `node-window-manager`. Maintenance status: verify on npm before adopting.

### 3.4 System-audio capture for the recording itself (context)

Iago already captures system audio via WASAPI loopback in the native module. Two upgrades worth knowing about:
- **Per-process loopback** (`ActivateAudioInterfaceAsync` + `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`, Win10 2004+/20348 docs ambiguity — test): capture *only the meeting app's* audio, excluding Spotify/notification dings. Known failure modes with Teams (StackOverflow: process-tree attribution).
- Electron 31+ built-in loopback: `session.setDisplayMediaRequestHandler(..., { audio: 'loopback' })` (see `electron-audio-loopback`, MIT, ~60 lines) — device-wide, simpler, no native code.

### 3.5 Layered architecture (recommended by the OS research)

```
TIER 0  WAKE     ConsentStore RegNotify / WASAPI OnSessionCreated  (event-driven, ~0 cost)
TIER 1  IDENTIFY exe path → app catalog (meeting app / browser / denylisted / unknown)
TIER 2  CORROBORATE (5–8 s debounce window, polling): WASAPI capture Active; render session
        active (remote audio); meeting window class/title; webcam in use; render-side VAD;
        calendar event in progress  → weighted confidence 0–100
TIER 3  ACT      ≥85 auto-start + toast · 60–84 prompt w/ timeout · <60 keep watching
```

Suggested starting weights (calibrate on real logs): known meeting app +45, browser +25, known non-meeting app −40, WASAPI capture active +15, render active +20, meeting window class +25, title pattern +15, webcam +20, VAD speech +20 / silence −15, calendar event now +25. Thresholds: evaluate 20 / prompt 60 / auto 85. Scoring beats AND-ing: muted+camera-off Zoom still clears; idle Discord goes negative without special-casing.

State machine:

```
IDLE ──wake──▶ EVALUATING ──conf≥auto──▶ RECORDING ──end-gate──▶ ENDING_GRACE ──20–30s──▶ FINALIZE
                   │  └─conf 60–84─▶ PROMPTING ─accept─▶ RECORDING      │
                   └────timeout/decline──▶ IDLE          (signal returns)└──▶ RECORDING
```

`ENDING_GRACE` is the piece naive implementations skip: it makes headset switches, brief app re-inits, and audio-stack hiccups non-fatal.

---

## 4. macOS mechanisms (secondary; for completeness)

- **Mic-in-use:** CoreAudio property listener on `kAudioDevicePropertyDeviceIsRunningSomewhere` for the default input device + a listener on `kAudioHardwarePropertyDefaultInputDevice` to re-attach on device switch + polling fallback (this is exactly Hyprnote/anarlog's implementation, MIT — copyable).
- **Per-process attribution (macOS 14+):** CoreAudio HAL process objects — `kAudioHardwarePropertyProcessObjectList` + `kAudioProcessPropertyIsRunningInput`. Same source of truth as the orange-dot indicator, **no permissions required** (verified via AVIndicator/MicCheck OSS).
- **Meeting confirmation:** AX (Accessibility) tree scan for hangup/leave controls (screenpipe, anarlog `meeting_ax`); window titles via `CGWindowListCopyWindowInfo` require **Screen Recording** permission on 10.15+ — an alarming prompt just to read titles; avoid (get-windows with `screenRecordingPermission:false` loses titles but keeps the **active-tab URL** via Apple Events/Automation permission, which is the more useful field).
- **System audio:** ScreenCaptureKit (13+) or Core Audio process taps (14.2+, `kTCCServiceAudioCapture`) — Iago's native module already implements both (`speaker/sck.rs`, `speaker/core_audio.rs`).
- Granola's macOS auto-end needs admin rights on managed Macs — expect enterprise breakage; degrade to manual stop with an explanation.

---

## 5. Browser-tab meetings (Meet / Teams web / Zoom web)

- **Without extension (Windows):** window titles only — e.g. `Meet – xyz-abcd-efg – Google Chrome`. Mic attribution stops at `chrome.exe`. Title formats are unverified/fragile — **10-minute empirical test on the target machine before relying on them**.
- **Without extension (macOS):** `get-windows` returns the active tab URL (Apple Events) — no Windows equivalent exists. **On Windows, an extension is the only path to reliable per-tab meeting identity.**
- **With extension:** the OSS pattern (Amurex, AGPL — read, don't copy) is: manifest content-script matches on `meet.google.com/*`, `teams.microsoft.com/*`, `teams.live.com/*`; **meeting start sentinel = the hang-up button appears in the DOM** (`call_end` icon on Meet, `#hangup-button` on Teams); end = click listener on the leave button + `chrome.tabs.onRemoved`. Three independent OSS projects (Amurex, screenpipe, anarlog) converged on "the hangup control *is* the meeting sentinel."
- Extension→desktop transport: Chrome native messaging (per-browser manifest, 1 MB/4 MB limits, Chrome spawns the host) vs **localhost WebSocket with a shared secret (recommended: one artifact works in Chrome/Edge/Brave/Arc; Electron stays one process)**.
- Maintenance tax is real: Amurex already carries selectors for two generations of Meet UI. Ship the extension last, if at all.

---

## 6. Calendar signals

- **Role: prior + labeling, not trigger.** Never start recording on calendar time alone (no-shows, cancelled-but-not-deleted). Arm at T−2 min ("Standup starts in 2 min — record?"), then let the audio signal trigger.
- **Link extraction:** MeetingBar (Apache-2.0) maintains the canonical catalog — **~70 provider regexes** (Zoom incl. `zoommtg://` and zoomgov, Meet, Teams incl. gov clouds and both URL shapes, Webex, Slack huddles `app.slack.com/huddle/`, Discord, Chime, Jitsi, Whereby, …) plus three critical design lessons: **source-priority ranking** (conferenceData 60 > event URL 50 > location 40 > notes 30 > stripped-HTML 20; longer URL wins ties so `?pwd=` variants beat truncated copies), **Outlook SafeLinks recursive unwrapping** (bounded at 32 iterations — unbounded "would wedge calendar sync"), and HTML-stripped notes as a separate lower-priority candidate. Trivially portable to TS.
- **Google:** scope `calendar.events.readonly` (restricted scope → OAuth verification is a multi-week process for a public app); `conferenceData.entryPoints[type=video]` is the structured link; poll `events.list` with `syncToken` every ~60 s (Granola's "within a few minutes" sync implies polling too). Skip push/webhooks — they need a public HTTPS endpoint, contradicting the local-first story.
- **Microsoft Graph:** `Calendars.Read` delegated; `calendarView/delta` for incremental sync; `onlineMeeting.joinUrl` structured field.
- **Matching a recording to an event** (no product documents this; recommended algorithm): URL exact-match is decisive; else score time overlap (`start−5min … start+10min` asymmetric window), provider match (detected app vs event's link provider), acceptance status; disqualify declined/OOO/Focus-Time and attendee-less linkless events; **re-query after recording ends** to retro-attach (catches events created mid-call and sync lag); offer manual "link to event" rather than guessing silently.
- **Iago-specific caveat:** `CalendarManager`'s Google OAuth is currently **neutered in this fork** (token-exchange server doesn't exist here — `startAuthFlow()` throws). Calendar-layer work first requires deciding how to re-enable auth (loopback PKCE flow directly from the app would remove the server dependency).

---

## 7. Open-source reference implementations

| Project | License | What to take |
|---|---|---|
| **screenpipe** (mediar-ai) | ⚠️ Relicensed proprietary; **MIT at tag `v0.2.0` and earlier** (verify tag contents) | Best Windows detection reference: `crates/screenpipe-audio/src/meeting_processes.rs` (WASAPI session enum → PID → exe, documented gotchas: session-id rotation, RDP blindness, pid 0); `meeting_watcher/` state machine (Pending/Active/**Ending{grace}**), `shared/profiles.rs` — the only catalog with Windows process names + macOS bundles + browser URL patterns + title patterns + AX/UIA call-signals in one struct; UIA hangup-button scan on Windows. Read `main` for ideas; copy only from MIT-era tags. |
| **Hyprnote → anarlog** (fastrepl) | **MIT** | Best macOS mic detection (`crates/detect/src/mic/macos/`); **`plugins/detect/src/policy.rs`** — allow/deny catalog by category (Dictation: wispr-flow/superwhisper/VoiceInk…, IDE: VSCode/Cursor/Warp, ScreenRecording: OBS/Loom/Cap, AIAssistant: ChatGPT/Claude desktop) with default "ignore known categories, treat unknown mic-holders as meetings" + user overrides; **`mic_usage_tracker.rs`** — 15 s dwell threshold, generation counter against stale timers, **10-min per-app cooldown**. ⚠️ Its Windows mic detector is a **5-line no-op stub** — do not look there for Windows. Clean WASAPI loopback in `crates/audio-actual/src/speaker/windows.rs`. |
| **MeetingBar** (leits) | **Apache-2.0** | `Meetings/MeetingProvider.swift` (~70 provider regexes) + `MeetingLinkDetector.swift` (ranking, SafeLinks). Port to TS. |
| **Amurex** | AGPL-3.0 (patterns only) | DOM sentinel pattern: hangup button = meeting; tab close = end. |
| **electron-audio-loopback** (alectrocute) | **MIT** | Canonical Electron system-audio recipe (`setDisplayMediaRequestHandler` + `audio:'loopback'`); companion `mic-speaker-streamer` = working mic+system→transcription template. |
| **Meetily** | MIT | No detection (manual start) — capture/mixing reference only. |
| Anti-pattern | — | TeamsBusyLight: pixel-samples the taskbar icon color. Don't. |

Gap: no good standalone OSS implementation of the ConsentStore registry watcher was found (technique is documented via StackOverflow/forensics write-ups; GitHub code search was unavailable unauthenticated). Would be new-but-small code.

---

## 8. How this lands in Iago (codebase integration)

Findings from the codebase survey (all paths verified):

- **Trigger paths already exist and are guarded.** `AppState.startMeeting(metadata?)` at `electron/main.ts:5802` and `endMeeting()` at `main.ts:6154` are already multi-source (UI, keybind, calendar) with re-entrancy guards (`_pendingTeardown`, `_endMeetingInFlight`, `_meetingGeneration`, AbortController on async audio init). A detector is *just another event source* — but must respect those guards; read both functions in full before wiring.
- **The notification pattern is already written.** `CalendarManager.showNotification()` (`electron/services/CalendarManager.ts:300`) — native `Notification` with `actions: [Start Meeting / Dismiss]`, emits `start-meeting-requested`, consumed in `main.ts:8251-8274` → `appState.startMeeting({title, source:'calendar'})`. Clone this shape for `MeetingDetector`.
- **Where the detector lives:** `electron/services/MeetingDetector.ts` — EventEmitter singleton (`getInstance()`), initialized alongside CalendarManager in the app-init block (~`main.ts:8251`), emitting `meeting-detected` / `meeting-ended`; main.ts translates to `startMeeting({source:'auto-detected'})` / `endMeeting()`. Do **not** add logic to the 8,400-line `main.ts` beyond wiring (the audio-device-auto-selection design doc explicitly calls this out).
- **Native signal source:** the Rust native module (`native-module/`, napi-rs) already speaks WASAPI (`src/speaker/windows.rs`) and exposes both instant calls and poll-friendly classes. A `MicUsageWatcher` NAPI class (ConsentStore registry watch first; WASAPI session enumeration in phase 2, on its own MTA thread, callback via ThreadSafeFunction) follows the existing `MicrophoneCapture`/`AudioProbe` pattern. Zero-native alternative for a first cut: `desktopCapturer.getSources({types:['window']})` title matching (already used in `ScreenshotHelper.ts`) — but titles-only, polling, weaker.
- **Settings:** extend `AppSettings` in `electron/services/SettingsManager.ts` (flat JSON, atomic writes, migration hook) with an `autoRecord` block: enabled, mode (`prompt`/`auto`), per-app ignore list, dwell/grace tunables, scope enum. Non-secret → SettingsManager, not localStorage.
- **Data model:** `Meeting.source: 'manual' | 'calendar'` (`electron/db/DatabaseManager.ts:63`) → add `'auto-detected'`.
- **Existing adjacent modules to respect:** `MeetingModeDetector.ts` (transcript-based meeting-*type* classifier — good "pure module, no I/O" pattern to imitate); `MeetingAudioRecorder.ts` (best-effort tee pattern); teardown mutex discipline from `audio-device-auto-selection.md` (`_systemAudioRecoveryInProgress` etc. + `BeforeQuitShutdownRace.test.mjs`).
- **Testing reality:** WSL-edit/Windows-build loop means the detector core must be a **pure, injectable state machine** (signals in → actions out) unit-testable with `node --test`, with the OS layer as a thin adapter verified manually on Windows + via `npm run test:fixture-smoke`. Repo convention: adversarial design review (systems-design-critic / council) before implementing something with this race/false-positive surface.

---

## 9. Recommended phased plan

**Phase 1 — Windows MVP (registry + catalog + prompt).** New native fn or `koffi`-based ConsentStore watcher (`RegNotifyChangeKeyValue` + 3 s safety poll) → exe path → TS app catalog (meeting apps: zoom.exe, ms-teams.exe/Teams.exe, slack.exe, webex, discord*, browsers; denylist: dictation, OBS/Loom, IDEs, Iago itself — port anarlog's category list) → dwell 10–15 s → notification ("Meeting detected — Zoom is using your microphone" / [Start recording] [Not a meeting] [Ignore Zoom]) → `startMeeting({source:'auto-detected'})`. End: mic released 25 s grace → notification with **Keep Recording** → `endMeeting()`. Per-app 10-min cooldown; 2-min minimum session; cold-start scan at app launch. *Discord policy: require a second signal (window title/webcam) rather than blanket-allow.*

**Phase 2 — WASAPI session watcher (native module).** Replaces registry as primary: precise `Active/Inactive` edges, render-side "remote audio exists" corroboration, PID-tree awareness for new Teams/WebView2. MTA thread + ThreadSafeFunction. Add webcam ConsentStore booster + confidence scoring + optional auto-start mode with countdown.

**Phase 3 — Windows title/class corroboration + browser titles.** `EnumWindows` (native) or `desktopCapturer` titles; `ZPContentViewWndClass` for Zoom; empirically verified Meet/Teams-web title regexes. Solves: pre-join false starts, back-to-back merge (window title change / meeting window closed while mic still held), browser-meeting naming.

**Phase 4 — Calendar layer.** Re-enable Google auth via loopback PKCE (removes dead token-server dependency); port MeetingBar's regex catalog + ranking + SafeLinks; T−2 min arm notifications (≥2 attendees); ±15-min reconciliation; retro-attach after end; recurring-series learning.

**Phase 5 (optional) — VAD scoring; browser extension; macOS.** Render-loopback VAD as a score input (native module already has `vad.rs`); extension only if browser-meeting identity proves painful; macOS port (anarlog's MIT CoreAudio listener) only if this fork ever targets macOS.

---

## 10. Questions and trade-offs for you

Each with a recommendation, per house rules.

**Q1. Prompt-first or auto-start-first?**
Options: (a) always prompt (Granola); (b) auto-start with countdown + "Don't Record" (Circleback); (c) setting with prompt default.
**Recommendation: (c), defaulting to prompt.** Iago is a stealth-positioned personal tool; silent recording of a therapy call or a personal FaceTime is the trust-destroying failure mode. Ship `prompt` default, add `auto (with 10 s countdown)` as a setting once the false-positive rate is observed to be near zero on your own machine. Per-mode auto-start (e.g. auto for recognized work apps, prompt for browsers) is a natural later refinement using the existing ModesManager.

**Q2. Detection depth for v1: registry-only, or go straight to WASAPI?**
Registry watcher = ~zero COM complexity, koffi or ~50 lines of Rust, event-driven, gives exe path. WASAPI = precise edges + render-side corroboration but needs an MTA callback thread in the native module and carries the documented COM footguns.
**Recommendation: registry first (Phase 1), WASAPI as Phase 2.** The registry's weaknesses (coarse, no render info) are acceptable for a prompt-based v1, and it de-risks the UX loop before you invest in native threading. The one thing to spike *immediately* (1 hour on the Windows box): how **new Teams** appears in ConsentStore (packaged PFN vs webview2) — it materially affects Phase 1 coverage.

**Q3. Native module vs desktopCapturer-titles for the first signal?**
**Recommendation: native (registry) signal, not titles.** Title polling via desktopCapturer is tempting (zero new native code) but it's the weakest signal family (Teams titles are unreliable; polling cost; no "mic in use" ground truth), and this fork already pays the native-module build tax anyway. Keep desktopCapturer titles as Phase 3 corroboration, not the trigger.

**Q4. Notification surface: native Windows toast (existing pattern) or custom always-on-top popup (Granola)?**
Native toast = already implemented pattern, respects OS conventions; but Focus Assist/DND can suppress it exactly when meetings happen, and action buttons are limited.
**Recommendation: start with the native `Notification` pattern (reuse CalendarManager's shape) for v1; move to a small frameless always-on-top prompt window if you observe suppression in practice.** WindowHelper already manages multiple windows, so the upgrade path is cheap, and a custom window is also where a countdown UI would live for auto-start mode.

**Q5. What does "Ignore this app" mean?**
Session-only suppression (OpenOats), 10-min cooldown (anarlog), or permanent per-app setting (Granola)?
**Recommendation: all three tiers: "Not a meeting" = suppress this mic-session; automatic 10-min per-app cooldown after any dismissal; "Ignore Zoom always" = persistent SettingsManager list with a Settings UI to un-ignore.** Cheap to build, and it's the #1 anti-annoyance feature across every product studied.

**Q6. Auto-end aggressiveness?**
**Recommendation: conservative composite: mic released → 25 s grace → *notification with Keep Recording* → end; plus 15-min silence timeout; plus system-sleep end; plus calendar end-time only as a *hint* (never hard-stop).** Accept Granola's documented back-to-back-merge failure in v1 (Zoom holding the mic between calls) and note it; fix in Phase 3 via meeting-window-closed signal. 2-min minimum session guard against instant false stops.

**Q7. Discord (and Slack) policy?**
Discord idling in a voice channel is *the* canonical false positive; but Discord calls are also real meetings for some users.
**Recommendation: catalog Discord as "requires second signal"** — mic-held alone never fires; mic + (webcam OR window title containing voice/call state OR render-side speech via Phase 2/5) does. Slack: `slack.exe` mic-use is almost always a huddle → treat as a meeting app, with the "Huddle detected" title.

**Q8. Calendar layer: how much, and when?**
It's the only source of titles/attendees, but OAuth is currently dead in this fork and Google's restricted-scope verification is heavyweight for distributed apps (irrelevant for personal use — you can run as an unverified test app with your own account).
**Recommendation: Phase 4, personal-mode only.** Wire loopback-PKCE Google OAuth (no token server) as a personal-use unverified app; skip Microsoft Graph until needed. The detection loop must be fully useful without calendar (ad-hoc meetings are the differentiator of local detection anyway); calendar's payoff here is naming + the T−2 min arm notification.

**Q9. Browser extension: build it?**
**Recommendation: no for now.** On Windows the extension is the only path to per-tab identity, but v1 gets adequate browser coverage from `chrome.exe`-holds-mic + title corroboration, and the extension carries permanent DOM-selector maintenance plus install friction. Revisit if browser-meeting misdetection is a real observed pain.

**Q10. macOS support?**
**Recommendation: design for it, don't build it.** Keep the detector core platform-agnostic (signals in → decisions out) with a `MicUsageProvider` interface, and stub macOS. This fork builds/tests only on Windows; anarlog's MIT macOS listener makes a later port cheap.

**Q11. Consent/transparency features (chat message, watermark, consent audio)?**
**Recommendation: skip for v1.** These are trust features for *distributed* products; Iago is a personal stealth tool — the priorities invert. If ever needed, Granola's rules (post only after speech captured + window focused) are the template.

**Q12. Scope of "meeting apps" catalog at launch?**
**Recommendation: start narrow and grow from logs: Zoom, Teams (new+classic), Slack, Webex, Discord (second-signal), + browsers (Chrome/Edge/Brave/Arc/Firefox) as a class.** Add a debug log of every unknown-process mic acquisition (anarlog's default treats unknowns as meetings; for a stealth personal tool, **prompt on unknowns** is better than ignoring — you'll quickly learn your own long tail).

---

## 11. Key risks / unverified items (spike before design)

1. **New Teams ConsentStore identity** (PFN vs `msedgewebview2.exe`) — 1 h test; affects Phase 1 coverage.
2. **Browser window-title formats** for Meet/Teams-web/Zoom-web on current Chrome/Edge — 10-min test with title enumeration.
3. Whether Zoom/Teams open streams with the `eCommunications` role (would unlock `RegisterDuckNotification` as a bonus signal) — 1 h.
4. Per-process loopback minimum Windows build (docs say 20348; field reports say 19041) — only matters if per-app capture is adopted.
5. All debounce/threshold/weight numbers in §3.5/§9 are engineering judgment, not measured — plan a "log-only mode" first week where the detector observes and records decisions without acting, then calibrate.
6. Exclusive-mode/ASIO mic paths may bypass ConsentStore (silent failure for pro-audio setups).

---

## 12. Primary sources (selection)

Closed-source: Granola help docs (notifications, transcription, consent, speaker tags), Circleback support + release notes, Notion AI Meeting Notes help, Fathom/Notta/Cluely docs, Recall.ai Desktop SDK docs.
Windows APIs: MS Learn — Audio Sessions, `IAudioSessionManager2`/`IAudioSessionEnumerator`/`IAudioSessionControl2`/`IAudioSessionNotification` (MTA note), `AudioSessionState`, `IAudioMeterInformation`, `RegNotifyChangeKeyValue`, loopback + `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`, ApplicationLoopback sample; StackOverflow 63032108 (`LastUsedTimeStop==0`); davidarno.org on-air-sign write-up.
macOS: `kAudioDevicePropertyDeviceIsRunningSomewhere`; AVIndicator/MicCheck (process objects); insidegui/AudioCap; ScreenCaptureKit docs.
OSS: fastrepl/anarlog (Hyprnote, MIT); mediar-ai/screenpipe (MIT @ v0.2.0, proprietary now); leits/MeetingBar (Apache-2.0); thepersonalaicompany/amurex (AGPL); alectrocute/electron-audio-loopback + mic-speaker-streamer (MIT).
Calendar: Google Calendar API (auth/scopes, events, sync, push), MS Graph (event, calendarView/delta, change notifications, throttling); MeetingBar `MeetingProvider.swift` / `MeetingLinkDetector.swift`.

---

## 13. Pass-6 addendum: live experiments + ETW diagnostic channel (2026-08-10)

### 13.1 First measured ConsentStore write timing (this machine, 25H2)

Live experiment: ffmpeg held the Yeti X for 6 s (`-f dshow -t 6`) while a
100 ms poll watched the leaf.

| Event | Measured |
|---|---|
| Process launch → leaf `Start!=0, Stop==0` | **+1.45 s** (upper bound; includes ffmpeg/dshow init) |
| Capture end (+~7.4 s) → `Stop` written | **≤ ~1 s** |

No published timing measurement exists anywhere (verified) — treat these as
the first quantified numbers. Implications: a 750 ms–2 s poll is well matched
to the OS's own write latency; sub-second detection ambitions are bounded by
camsvc, not by the watcher. The leaf was freshly CREATED on first-ever use by
that exe and persisted afterward (no garbage collection observed).

### 13.2 Operational ETW channel as diagnostic input: `Microsoft-Windows-Privacy-Auditing/Operational`

**MAJOR CORRECTION to §3.1c dead ends**: ETW is NOT dead for usage; it IS live
as a **diagnostic input, not a detection signal**. The channel `Microsoft-Windows-Privacy-Auditing/Operational`
(enabled by default, 100 MB cap, manifest-confirmed via nasbench/EVTX-ETW-Resources for 21H2+24H2)
carries:

- **Event 1004** (ValueChanged, user-app): user or policy toggled a consent value
  (e.g., mic permission revoked) → trigger the R9 privacy-toggle blindness check
  without polling the `Value` key.
- **Events 1022/1023** (DatabaseRecovery, Warning): CAM SQLite WAL recovery /
  "old data was lost" → expected in the wild given the ecosystem of WAL cleanup
  tools.

The full manifest (16 events on 21H2 → 26 on 24H2) enumerates consent/settings/DB
lifecycle only; zero usage (Start/Stop) events. **Schema changed 21H2→24H2:**
`AppPackageFamilyName` → `AppID` + `FileID`/`ProgramID`; events 1014/1015 fields
restructured; event ID count +10. Version-gate any consumer.

Sibling provider `-CPSS` (CorePrivacySettingsStore.dll) writes into the same
channel.

### 13.3 WNF and IMFSensor micro-updates (unverified)

- **Audio-side WNF**: an RS4 in-memory RPC dump shows `audiodg.exe` exposing
  `AudioDGGetDeviceGraphWnfStateName` (per-device-graph state names); plus
  `Windows.Internal.CapabilityAccess.Management` only had provisioning APIs on
  RS4 — `CapabilityUsage` arrived later and is build-dependent.
- **IMFSensorActivityMonitor mic**: the official sample applies no device-type
  filtering; weak evidence leans negative (`MFSensorDeviceType` docs emphasize
  camera/frame-server only; audio does not flow through frame server). Remains
  unproven.


### 13.4 Pass 7 — Authenticated GitHub code search (reverse-engineering sources)

**Method:** GitHub authenticated code search of reverse-engineering and API-forensics
repos (Ionescu's WNF catalog dump, Forshaw's decompiled RPC clients, DLL string
extracts). Previous internet searches had been blocked on GitHub; auth unblocked.

#### 13.4.1 MAJOR CORRECTION — WNF mic-usage signal is `WNF_AUDC_CAPTURE`, not `WNF_CAM_MICROPHONE_USAGE_CHANGED`

Ionescu's authoritative WNF-state catalog dump (`WNF_*.txt` in
`tandy-thomas/wdfWNF` and cross-referenced against Windows SDK 26100 public dumps)
enumerates the complete `WNF_CAM_*` family: `WNF_CAM_MICROPHONE_ACCESS_CHANGED`,
`WNF_CAM_WEBCAM_ACCESS_CHANGED` (permission toggles only). **No
`WNF_CAM_MICROPHONE_USAGE_CHANGED` exists.** `[high]`

The mic-in-use notification is instead the **audio engine's
`WNF_AUDC_CAPTURE`**: "reports the number of, and process ids of, all applications
currently capturing audio." Exact state IDs (per Ionescu, 2024 dump + Windows 10 21H2
verification via RtlQueryWnfStateData):

```
WNF_AUDC_CAPTURE                          0x0D98FE5F00 (40-bit)
WNF_CAM_MICROPHONE_ACCESS_CHANGED         0x0D9C3F5600 (40-bit)
WNF_CAM_WEBCAM_ACCESS_CHANGED             0x0D9C3F5700 (40-bit)
```

**Practical consequence:** WNF subscribers seeking "mic-in-use" must query
`WNF_AUDC_CAPTURE`, not the access-change signals. This is the direct per-process
capture enumeration the registry ConsentStore approximates; reversing the state
data structure is still needed. `[unverified]`

#### 13.4.2 SndVolSSO.dll — the authoritative supported detection path

Windows' own shell mic indicator (SndVolSSO.dll, used by Settings → Privacy &
Security → Microphone for the "app is using your mic" row) implements detection
via **`RtlSubscribeWnfStateChangeNotification` on the WNF states above + private
WinRT `Windows.Internal.CapabilityAccess.CapabilityConsentManager`**.
`[high - first-party binary evidence]`

Key distinction: this differs from SnitchCapLib's approach (wrapping
`CapabilityUsage`, a *private* WinRT class). The shell's path is:

1. Subscribe to `WNF_AUDC_CAPTURE` and `WNF_CAM_MICROPHONE_ACCESS_CHANGED` via the
   RtlSubscribeWnfStateChangeNotification kernel callback.
2. On state change, query `CapabilityConsentManager` (in `CapabilityAccessManager.dll`)
   for current access/usage details.
3. Cross-reference with SndVolSSO's hardcoded app-name map (same catalog as
   below).

This is the mechanism *Microsoft itself* ships; SnitchCapLib and all reverse-engineered
paths are downstream approximations.

#### 13.4.3 CapabilityAccessManager.db SQLite schema (extracted from binary)

The AppX `CapabilityAccessManager.db` ConsentStore database (present in System32
on some 24H2 builds; not universal yet per pass 6 findings) uses SQLite with
two core tables:

```sql
NonPackaged
  .AppId [TEXT PRIMARY KEY]
  .Capability [TEXT]
  .LastUsedTimeStart [INTEGER]  -- FILETIME (100ns intervals)
  .LastUsedTimeStop [INTEGER]
  .LastSetTime [INTEGER]
  .AccessBlocked [INTEGER]  -- 0 = allowed, 1 = denied/blocked

PackagedUsageHistory
  .AppPackageFamilyName [TEXT]
  .Capability [TEXT]
  .LastUsedTimeStart [INTEGER]
  .LastUsedTimeStop [INTEGER]
  .LastSetTime [INTEGER]
  .AccessBlocked [INTEGER]
  .Timestamp [INTEGER]  -- Row insertion time; table is history (not latest-only)
```

**Key difference from registry:** `PackagedUsageHistory` is a **multi-row history
table** (rows accumulated by timestamp), not latest-only. Purged by age (TTL unknown;
assume 30–90 days). The registry's single-value `.../LastUsedTimeStart` and
`.../LastUsedTimeStop` is the latest row. `[med - extracted, not yet tested]`

#### 13.4.4 audiodg RPC (confirmed dead end)

Forshaw's decompiled `audiodg.exe` RPC interface (`1f53838b-693a-4bbb-99c9-b154f749b8a3`)
methods all target virtual-audio plumbing (VPO = Virtual Protected Output, device-graph
state) — no capture-session enumeration. Confirmed in pass 6. `[high]`

#### 13.4.5 First-party Teams MSIX ConsentStore key (live, this machine)

New Teams (26198.304→26200+) registers the packaged PFN
`MSTeams_8wekyb3d8bbwe` in ConsentStore on first launch. Key exists with:

```
Value = "Prompt" [String]
LastSetTime = <FILETIME of Teams install>
```

**No `LastUsedTimeStart`/`LastUsedTimeStop` until Teams captures audio.** Packaged
app keys can be consent records *without* usage data. **Updated detection rule (§3.1h):**

- A key's **presence ≠ usage**
- Read `LastUsedTimeStart` value explicitly; if absent, treat as "never used"
- Missing `LastUsedTimeStop` must be treated as "not in use," not coerced to 0
- Zombie key guard (pass 6) applies to *Start* staleness, not Stop

`[high - live on target machine]`
