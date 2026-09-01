# Meeting Detection — UI/UX Design Specification

| Field | Value |
|---|---|
| Status | Draft — implementation-ready |
| Date | 2026-08-10 |
| Platform | Windows 10/11 only (macOS support later) |
| Depends on | `MeetingDetector` service (specified separately) |

## 1. Overview

`MeetingDetector` (main process) watches which app holds the
microphone and emits state events. This document specifies everything
the user sees and touches for meeting detection: notifications, the
prompt window, launcher, overlay, tray, and settings. It does not
specify detection rules or audio behaviour.

Product stance: Iago never records on its own. Detection exists to
remove the "I forgot to start Iago" failure mode, not to automate
capture. Every recording starts with an explicit user action, unless
the user has deliberately opted into auto-start mode.

### 1.1 Goals

- G1. One detection costs the user at most two clicks to record, from any surface.
- G2. Nothing records silently: prompt-by-default; auto-start is opt-in
  and always announces a cancellable countdown.
- G3. Dismissals are cheap and reversible, with a clear escalation
  ladder: session-only, then 10-minute cooldown, then ignore-always.
- G4. Auto-ended meetings are undoable via "Keep recording" for 25 s.
- G5. Stealth parity with the overlay: the prompt window is
  content-protected and excluded from screen capture.
- G6. Detection still works when Windows Focus Assist suppresses toast
  notifications (the v2 prompt window is the fully specified fallback).

### 1.2 Non-goals

- Detection heuristics, app classification lists, and mic-watch
  internals (owned by the `MeetingDetector` specification).
- Calendar-driven prompts or joins (see §8).
- macOS, browser-extension, and per-app auto-start rules (see §8).
- Any change to the audio, STT, or summary pipelines.
- Localization of the copy strings in this document.

## 2. UX flows

Detector states referenced: IDLE -> EVALUATING -> PROMPTING (Ask mode)
or COUNTDOWN (Auto mode) -> RECORDING (auto) -> ENDING_GRACE -> finalize;
plus per-app COOLDOWN and IGNORED. Outcomes are written to a detections
ledger that backs "Recent detections" (§3.7).

### 2a. Ad-hoc detect -> prompt -> record (Ask me, default)

1. EVALUATING: detector confirms a known app holds the mic. No UI.
2. PROMPTING: toast T1-T3 fires (§3.1) — title by category, body names
   the app and asks "Start recording this {category}?". Actions:
   "Yes" / "No". 30 s lifetime, sound on, per the CalendarManager
   notification pattern.
3. "Yes" -> shim calls
   `AppState.startMeeting({ source: 'auto-detected', detectedApp })`.
   Overlay opens with the provenance badge (§3.5); detector enters
   RECORDING (auto); toast closes.
4. Toast body click (no action) -> launcher opens and shows the
   detected-but-undecided banner (§3.4); the decision stays pending
   until acted on there or the prompt times out.
5. Timeout with no interaction chooses No: outcome `expired` ->
   tier-2 cooldown (§2d). If the launcher opens during that cooldown
   it shows the quiet muted line with Undo, not the full banner.
6. "No" -> outcome `declined` + cooldown (§2d); identical effect to
   the timeout default.

### 2b. Auto-start countdown -> cancel (Start automatically mode)

1. COUNTDOWN: toast T5 shows the static text "Recording starts in
   {n} s" (native toasts cannot live-update). In the v2 surface the
   window shows a live ring and number (§3.2); the launcher banner
   counts down too.
2. Countdown hits 0 without cancel -> recording starts exactly as in
   §2a step 3. Auto-start never fires while any recording is active.
3. "Cancel" on any surface -> outcome `cancelled`; no recording; the
   app enters the standard 10-minute cooldown — a cancel is a
   dismissal, not a preference change.
4. "Start now" skips the remainder and starts immediately.
5. Duration is user-set: 5 / 10 / 15 / 30 s, default 10 (§3.7).

### 2c. End detected -> grace -> "Keep recording" -> finalize

1. While RECORDING (auto), the app releases the mic -> ENDING_GRACE; a
   25 s timer starts. Toast T6 appears; the overlay shows the grace
   strip (§3.5).
2. "Keep recording" before timeout -> outcome `kept-recording`: the
   recording continues with manual semantics. Auto-end is disarmed for
   the rest of the session (later mic releases are ignored; only the
   15-minute silence timeout or an explicit stop ends it). The badge
   gains "kept" (§3.5).
3. "End now" or timeout -> finalize: identical teardown to
   `AppState.endMeeting()`; toast T8 confirms; outcome `ended`.
4. Silence timeout: 15 min of mic-held silence -> the same grace flow
   with toast T7 ("No speech for 15 minutes...").
5. System sleep during a session -> end immediately (no UI possible);
   on wake, toast T9 is queued ("Iago suspended with your system").
6. Minimum session rule: auto-end never engages before the recording
   is 120 s old — first-minutes mic blips (device renegotiation,
   driver churn) must not end a meeting.
7. ENDING_GRACE while the mic is re-acquired by the same app -> grace
   cancels silently and the session continues (flap protection).

### 2d. "No" (decline) and "Ignore this app always"

1. Tier 1, session: "No" (internal action `not-a-meeting`) -> outcome
   `declined`; only this mic session is suppressed. No other state
   changes.
2. Tier 2, automatic: every dismissal (`declined`, `expired`,
   `cancelled`) starts a 10-minute per-app cooldown. Detections during
   cooldown show no prompt and are logged as `suppressed-cooldown`.
3. Escalation offer: on the next launcher focus during a cooldown, a
   Radix toast reads "Zoom prompts are muted for 10 minutes." with the
   action "Ignore Zoom always".
4. Tier 3, persistent: that action appends the app id to
   `meetingDetectionIgnoredApps` (outcome thereafter:
   `suppressed-ignored`). Fully silent; removable only in Settings.
5. Removal from the Settings ignore list re-enables prompting for the
   app immediately; any active cooldown for it is cleared.

### 2e. Cold start — meeting already in progress

1. App launch: the detector runs an immediate scan before normal
   polling begins.
2. A known app already holding the mic -> PROMPTING/COUNTDOWN exactly
   as live detection, governed by the current mode (Ask shows T1-T3;
   Auto runs the full countdown). Prompt-by-default still applies.
3. One copy refinement: the body gains "already" (toast T4): "Zoom is
   already using your microphone. Start recording this meeting?" —
   cold-start truthfulness.
4. Mic released while the cold-start prompt is pending -> the prompt
   retracts (outcome `expired`) so the user cannot commit to a dead
   meeting. If the user already clicked Start, the recording stands —
   user intent wins, and the 120 s minimum rule (§2c.6) protects it.
5. Cold start during an active cooldown or ignore -> silent (§2f).

### 2f. Detection during manual recording, cooldown, or ignore

1. Any recording with `source` 'manual' or 'calendar' active -> every
   detection event is a no-op: no toast, no banner, no tray item;
   ledger entry `suppressed-recording`. Auto-end never applies to a
   manual/calendar recording.
2. COOLDOWN: no prompt of any kind. The launcher (when next visible)
   shows the quiet muted line "Zoom prompts muted until 14:32 · Undo";
   Undo exits cooldown without adding an ignore.
3. IGNORED: silent indefinitely; visible only in Settings (§3.7,
   "Ignored apps") and the ledger.
4. Priority order when several rules apply: active recording > ignore
   list > cooldown > mode (off / ask / auto).

## 3. Surfaces and copy

Copy rules for every string: sentence case; periods in bodies; no
exclamation marks; no emoji. Placeholders: `{App}` = detected app
display name, `{n}` = seconds remaining, `{dur}` = meeting duration.

### 3.1 v1 — native toasts (Electron `Notification`)

Title varies by detected app category, per the fixed mapping:

| Category | Apps | Title |
|---|---|---|
| meeting | Zoom, Teams, Webex, supported browsers | Meeting detected |
| call | Discord, WhatsApp | Call detected |
| huddle | Slack | Huddle detected |

Toast inventory (actions listed in exact left-to-right order; Windows
toasts support at most two action buttons):

| ID | When | Title | Body | Actions |
|---|---|---|---|---|
| T1 | Detect, meeting category, Ask mode | Meeting detected | {App} is using your microphone. Start recording this meeting? | Yes · No |
| T2 | Detect, call category | Call detected | {App} is using your microphone. Start recording this call? | Yes · No |
| T3 | Detect, huddle category | Huddle detected | {App} is using your microphone. Start recording this huddle? | Yes · No |
| T4 | Cold start, any category | (per T1–T3) | {App} is already using your microphone. Start recording this {category}? | (per T1–T3) |
| T5 | Auto mode, COUNTDOWN | Meeting starting | {App} is using your microphone. Recording starts in {n} s. | Start now · Cancel |
| T6 | Mic released, ENDING_GRACE | Meeting ended | {App} released the microphone. Recording stops in 25 s. | Keep recording · End now |
| T7 | Silence timeout (15 min) | Meeting quiet | No speech for 15 minutes. Recording stops in 25 s. | Keep recording · End now |
| T8 | Finalized auto-detected meeting | Meeting ended | {dur} · {App} · auto-detected. | Open summary |
| T9 | Finalized due to system sleep | Meeting ended | Iago suspended with your system. Recording saved. | Open summary |

Construction follows the CalendarManager precedent:
`new Notification({ title, body, actions: [{type:'button',text:...},{type:'button',text:...}], sound: true })`,
emitted by the detection manager and consumed in `main.ts`. Toast
lifetime is 30 s; expiring equals dismissal (outcome `expired`).

### 3.2 v2 — prompt window (`?window=meeting-prompt`)

Frameless `BrowserWindow`, 348 x 192 px, always-on-top,
`focusable: false`, `skipTaskbar: true`,
`setContentProtection(true)` — the same stealth posture as
`overlayWindow`, created per the `ModelSelectorWindowHelper` pattern.
One instance exists at a time; destroyed on resolve. Both variants
share a shell: status dot (pulsing amber for ask, red for countdown),
category title, close "x" at right. Phase 1 limitation: the window is
fixed top-center and NOT draggable — `-webkit-app-region: drag` does not
work under `focusable: false` on Windows 11
(https://github.com/electron/electron/issues/42282).

Ask variant copy:
- Title: "Meeting detected" / "Call detected" / "Huddle detected"
- Body: "{App} is using your microphone." / "Start recording this {category}?"
- Primary button: "Yes"
- Ghost button: "No"
- Footer hint (10 px, 50% opacity): "Ignored prompts mute {App} for 10 minutes."
- The 30 s prompt timeout and the "No" button have the same effect:
  no recording + dismissal cooldown.

Countdown variant copy:
- Title: "Meeting starting"
- Left column: SVG ring + live number, updated per `tick`
- Body: "{App} is using your microphone." / "Recording starts in {n} s."
- Primary button: "Start now"; ghost button: "Cancel"

The window never takes keyboard focus; dismissal is via its buttons,
the launcher banner, the tray item, or timeout (§7).

### 3.3 Tray menu additions (`AppState.createTray`)

Inserted above "Quit", after a separator:
1. Status item (disabled): "Meeting detection · Ask me" / "· Start
   automatically" / "· Off"; while RECORDING (auto): "Recording · {App}".
2. Pending item (visible only during PROMPTING): "{App} detected —
   Start meeting" (click starts the recording immediately).
3. Pending item (visible only during COUNTDOWN): "{App} · recording in
   {n} s — Cancel".
4. Pending item (visible only during ENDING_GRACE): "{App} ended —
   Keep recording".
5. Check item "Pause detection" / "Resume detection"; pausing flips
   the master toggle off without touching mode or duration settings.

### 3.4 Launcher banner (detected-but-undecided)

Full-width strip at the top of `Launcher.tsx`, above the START MEETING
CTA; amber 2 px left border; visible whenever a prompt is live. Ask:
"{App} is using your microphone. Start recording this {category}?" +
"Yes" / "No".
Countdown: "Recording starts in {n} s." + "Start now" / "Cancel".
Grace: "{App} released the mic — keep recording?" + "Keep recording" /
"End now". Cooldown quiet variant: "{App} prompts muted until 14:32 ·
Undo". The banner is the guaranteed-visible fallback when toasts are
suppressed (§7) and the only keyboard-operable prompt surface.

### 3.5 Overlay provenance badge

Small pill in the lower-left corner of `IagoInterface.tsx`, rendered
only while `Meeting.source === 'auto-detected'`: "auto-detected ·
{App}". After "Keep recording": "auto-detected · {App} · kept". 12 px,
60% opacity, ghost background, pointer-events off. It inherits the
overlay's content protection, so provenance never leaks into screen
shares. During ENDING_GRACE a strip directly above it shows: "{App}
released the mic · ending in 0:{ss}" with an inline "Keep recording"
button.

### 3.6 End-of-meeting notification

Toasts T8/T9 (§3.1). Fires only for auto-detected recordings — manual
meetings keep today's silent finalize. "Open summary" focuses the
launcher on the finished meeting's summary view.

### 3.7 Settings -> "Meeting detection" (SettingsOverlay.tsx)

Rows in order:
1. Checkbox "Detect meeting apps using the microphone" (master
   toggle; off freezes every detection state and greys out rows 2–6).
2. Radio "When a meeting is detected": "Off — never prompt" /
   "Ask me — show a prompt" (default) / "Start automatically — record
   after a countdown".
3. Select "Countdown length": 5 s / 10 s / 15 s / 30 s (default 10 s;
   enabled only in auto mode).
4. Select "Prompt surface": "Notification" / "Floating
   window" — the v1/v2 switch; hint beneath: "Use the floating window
   if prompts never appear during presentations."
5. "Ignored apps": one row per entry, "{App} · ignored on {date}" with
   a "Remove" button; empty state: "No ignored apps."
6. "Recent detections": the last 20 ledger rows, each "{time} · {App}
   · {outcome label}"; labels: Recorded, Declined, Expired, Cancelled,
   Muted (cooldown), Ignored, Suppressed (recording), Kept recording,
   Ended. Footer link: "Clear history".

7. **Advanced** (collapsed group beneath the rows above; every detector tunable is exposed):
   - Slider `End grace` — seconds before an auto-detected recording stops after the app releases
     the mic. 5–120, default 25.
   - Slider `Minimum session` — seconds a recording must be old before auto-end may engage.
     0–600, default 120.
   - Slider `Dismissal cooldown` — minutes an app's prompts stay muted after a dismissal.
     1–120, default 10.
   - Slider `Detection dwell` — seconds an app must hold the microphone before a prompt fires, measured from the OS-recorded acquisition time (LastUsedTimeStart), not from when Iago first observes it.
     3–60, default 12.

## 4. ASCII wireframes

4.1 v2 prompt window — ask variant (348 x 192):

+--------------------------------------------------+
| (o)  Meeting detected                          x |
|--------------------------------------------------|
|                                                  |
|  Zoom is using your microphone.                  |
|  Start recording this meeting?                   |
|                                                  |
|  [ Yes ]                              [ No ]     |
|                                                  |
|  Ignored prompts mute Zoom for 10 minutes        |
+--------------------------------------------------+

4.2 v2 prompt window — auto / countdown variant:

+--------------------------------------------------+
| (*)  Meeting starting                          x |
|--------------------------------------------------|
|                                                  |
|   .-----.    Zoom is using your microphone.      |
|  |   9   |   Recording starts in 9 s.            |
|   '-----'                                        |
|                                                  |
|  [ Start now ]                      [ Cancel ]   |
+--------------------------------------------------+
(frameless, always-on-top, capture-excluded, no taskbar entry)

4.3 End-detected toast (T6):

+--------------------------------------------------+
| Iago                                           x |
|  Meeting ended                                   |
|  Zoom released the microphone.                   |
|  Recording stops in 25 s.                        |
|  [ Keep recording ]                [ End now ]   |
+--------------------------------------------------+

4.4 Launcher banner (ask variant; countdown swaps copy and buttons):

+==================================================+  <- launcher top
| | Zoom is using your microphone. Start recording |
| | this meeting?  [ Yes ]               [ No ]    |
+==================================================+
|                                                  |
|                  [  START MEETING  ]             |
|                   (home screen)                  |
+--------------------------------------------------+

4.5 Overlay provenance badge + ending-grace strip (overlay bottom edge):

+--------------------------------------------------+
|                                                  |
|                 ...meeting content...            |
|                                                  |
|  Zoom released the mic - ending in 0:19  [Keep]  |
|  [ auto-detected - Zoom ]                        |
+--------------------------------------------------+

4.6 Settings — Meeting detection section:

+--------------------------------------------------+
| Meeting detection                                |
| [x] Detect meeting apps using the microphone     |
|                                                  |
| When a meeting is detected                       |
|   ( ) Off - never prompt                         |
|   (*) Ask me - show a prompt                     |
|   ( ) Start automatically - record w/ countdown  |
|       Countdown length          [ 10 s        v] |
|                                                  |
| Prompt surface  [ Notification           v] |
| Use the floating window if prompts never appear  |
| during presentations.                            |
|                                                  |
| Ignored apps                                     |
|   Discord - ignored on Aug 4              Remove |
|                                                  |
| Recent detections                    Clear history|
|   14:02 - Zoom    - Recorded                     |
|   13:40 - Discord - Muted (cooldown)             |
+--------------------------------------------------+

## 5. State -> UI mapping

| Detector state | Toast / prompt window | Launcher | Overlay | Tray |
|---|---|---|---|---|
| IDLE | none | normal home | hidden | status line only |
| EVALUATING | none (transient, never rendered) | normal home | hidden | status line only |
| PROMPTING (ask) | T1–T4 toast or v2 ask window | banner: ask variant | hidden | "{App} detected — Start meeting" |
| COUNTDOWN (auto) | T5 toast or v2 countdown window | banner: countdown variant | hidden | "Cancel countdown" |
| RECORDING (auto) | none | normal home | overlay + provenance badge | "Recording · {App}" |
| ENDING_GRACE | T6/T7 toast | banner: grace variant | grace strip over badge | "Keep recording" |
| COOLDOWN (per app) | none | quiet muted line + Undo | unaffected | status only |
| IGNORED (per app) | none | none | unaffected | none (Settings only) |
| any state + manual recording active | all suppressed | per manual recording | per manual recording | per manual recording |

Global rule: at most one live prompt surface at a time. A second
detection while one is pending replaces it (the older prompt resolves
as `expired`); both ledger rows are kept. RECORDING (auto) adds the
badge; ENDING_GRACE stacks the grace strip on top of it.

## 6. Component and IPC inventory

### 6.1 New React components (renderer, `src/`)

| Component | File | Mount point | Props |
|---|---|---|---|
| `MeetingPromptWindow` | `src/windows/MeetingPromptWindow.tsx` | `App.tsx` via `?window=meeting-prompt` | none (fully IPC-driven) |
| `MeetingPromptCard` | `src/components/meeting/MeetingPromptCard.tsx` | inside the prompt window | `{ variant: 'ask' \| 'countdown'; appName: string; category: MeetingAppCategory; secondsLeft?: number; onAction(a: PromptAction): void }` |
| `LauncherDetectBanner` | `src/components/meeting/LauncherDetectBanner.tsx` | `Launcher.tsx`, directly above the START MEETING CTA | none (subscribes to `onMeetingDetectionChanged` internally) |
| `OverlayProvenanceBadge` | `src/components/meeting/OverlayProvenanceBadge.tsx` | `IagoInterface.tsx`, lower-left corner | `{ appName: string; kept: boolean }` |
| `EndingGraceStrip` | `src/components/meeting/EndingGraceStrip.tsx` | `IagoInterface.tsx`, directly above the badge | `{ appName: string; secondsLeft: number; onKeep(): void }` |
| `MeetingDetectionSettings` | `src/components/meeting/MeetingDetectionSettings.tsx` | `SettingsOverlay.tsx`, new "Meeting detection" section | none (reads/writes AppSettings via IPC) |

Cooldown/ignore escalation reuses the existing Radix `ui/toast.tsx`;
no new toast primitive is added.
### 6.2 IPC channels

Renderer -> main (invoked via `electronAPI`; registered with
`safeHandle` in `ipcHandlers.ts`):

```ts
type PromptAction =
  | 'start'           // "Yes" — PROMPTING confirm
  | 'not-a-meeting'   // "No" — tier-1 dismiss; also the timeout default
  | 'ignore-always'   // tier-3, from the escalation toast
  | 'cancel-auto'     // cancel a running countdown
  | 'start-now'       // skip the remainder of a countdown
  | 'keep-recording'  // ENDING_GRACE undo
  | 'end-now'         // ENDING_GRACE confirm
  | 'undo-cooldown';  // launcher quiet-line undo

// { detectionId: string; action: PromptAction } -> Promise<void>
'meeting-detection:respond'
// () -> Promise<MeetingDetectionSnapshot>
'meeting-detection:get-state'
// () -> Promise<RecentDetection[]>
'meeting-detection:get-recent'
// { appId: string } -> Promise<void>
'meeting-detection:remove-ignored'
// () -> Promise<void>
'meeting-detection:clear-recent'
```

Main -> renderer (`webContents.send`; subscribed through
`electronAPI.onMeetingDetection*(cb)`, each returning an unsubscribe
function, per existing convention):

```ts
'meeting-detection:prompt'    // MeetingPromptPayload — open a prompt
'meeting-detection:tick'      // { detectionId: string; secondsLeft: number }
'meeting-detection:grace'     // { detectionId: string; secondsLeft: number }
'meeting-detection:resolved'  // { detectionId: string; outcome: DetectionOutcome }
'meeting-detection:changed'   // MeetingDetectionSnapshot — full state sync
```

Shared payload types (declared once, imported by main, preload, and
renderer):

```ts
type MeetingAppCategory = 'meeting' | 'call' | 'huddle';

type DetectionOutcome =
  | 'recorded' | 'declined' | 'expired' | 'cancelled'
  | 'suppressed-cooldown' | 'suppressed-ignored' | 'suppressed-recording'
  | 'kept-recording' | 'ended';

interface MeetingPromptPayload {
  detectionId: string;
  appId: string;
  appName: string;
  category: MeetingAppCategory;
  mode: 'ask' | 'auto';
  countdownSeconds?: number;  // present only in auto mode
}

interface MeetingDetectionSnapshot {
  detectorState: 'idle' | 'evaluating' | 'prompting'
    | 'countdown' | 'recording-auto' | 'ending-grace';
  activePrompt?: MeetingPromptPayload;
  cooldowns: Array<{ appId: string; appName: string; until: number }>;
}

interface RecentDetection {
  at: number;
  appName: string;
  outcome: DetectionOutcome;
}
```

electronAPI wrappers (naming per existing precedent):
`respondToMeetingDetection`, `getMeetingDetectionState`,
`getMeetingDetectionRecent`, `removeIgnoredMeetingApp`,
`clearMeetingDetectionRecent`, `onMeetingDetectionPrompt`,
`onMeetingDetectionTick`, `onMeetingDetectionGrace`,
`onMeetingDetectionResolved`, `onMeetingDetectionChanged`.

**Implementation additions (2026-08-10):** `MeetingPromptPayload.coldStart?: boolean` (T4 copy);
`MeetingDetectionSnapshot.session?: { detectionId; appId; appName; kept }` (overlay badge);
`RecentDetection.appId` (per-app actions); `DetectionOutcome` gains `'start-failed'` (the
optimistic auto-start was rolled back because `AppState.startMeeting` failed or never
confirmed — host↔core start contract); the respond payload is
`{ detectionId?: string; appId?: string; action: PromptAction }` — cooldown-scoped actions
(`undo-cooldown`, `ignore-always`) target an app id. Settings IPC:
`'meeting-detection:get-settings'` / `'meeting-detection:set-setting'` (invoke) and
`'meeting-detection:settings-changed'` (broadcast), with wrappers
`getMeetingDetectionSettings` / `setMeetingDetectionSetting` / `onMeetingDetectionSettingsChanged`.

### 6.3 New `AppSettings` fields (SettingsManager.ts)

```ts
/** Master switch for microphone-based meeting detection. Default: true. */
meetingDetectionEnabled?: boolean;
/** Behaviour on detection: 'off' | 'ask' (prompt) | 'auto' (countdown then record). Default: 'ask'. */
meetingDetectionMode?: 'off' | 'ask' | 'auto';
/** Countdown length in seconds for auto mode. Default: 10. */
meetingDetectionCountdownSec?: 5 | 10 | 15 | 30;
/** Prompt surface: native toast (v1) or frameless floating window (v2). Default: 'window' —
 *  the § 7 pre-ship gate was exercised pre-ship: the runtime AUMID (`com.iago.assistant.${mode}`)
 *  never matches the installer appId, so Windows toast display is unproven (plan decision #4). */
meetingDetectionPromptSurface?: 'toast' | 'window';
/** App ids permanently suppressed via "Ignore this app always". Default: []. Capped at 50; remove oldest on overflow. */
meetingDetectionIgnoredApps?: string[];
/** Advanced — ENDING_GRACE length in seconds after the app releases the mic. Default: 25. Clamp 5–120. */
meetingDetectionEndGraceSec?: number;
/** Advanced — minimum session age in seconds before auto-end may engage. Default: 120. Clamp 0–600. */
meetingDetectionMinSessionSec?: number;
/** Advanced — per-app cooldown after any dismissal, in minutes. Default: 10. Clamp 1–120. */
meetingDetectionCooldownMin?: number;
/** Advanced — detection dwell (debounce) in seconds before a prompt fires. Default: 4. Clamp 3–60. */
meetingDetectionDwellSec?: number;
```

### 6.4 Meeting provenance

`Meeting.source` (DatabaseManager.ts) gains exactly one value:
`'manual' | 'calendar' | 'auto-detected'`. `AppState.startMeeting()`
remains the only entry point; detections call it with
`{ source: 'auto-detected', detectedApp: string }`. `endMeeting()` is
unchanged — every finalize path (grace timeout, "End now", sleep)
converges on it.

## 7. Edge cases and accessibility

- Focus Assist suppression (the v1 risk): Windows Focus Assist
  (priority/alarms-only, plus auto-rules for duplicate display,
  presenting, full-screen apps, and scheduled hours) silently swallows
  toasts, and there is no API to query whether a toast was shown.
  Mitigations, in order: (1) detection is never notification-only —
  the launcher banner and tray item exist for the full prompt
  lifetime; (2) the ledger records `expired`, so silent misses are
  visible in "Recent detections"; (3) Settings row 3.7.4 switches to
  the v2 floating window, which Focus Assist does not govern at all;
  (4) pre-ship decision gate — if dogfooding shows suppression is
  common, flip the default surface to 'window'; §3.2 is fully
  specified so no redesign is needed.
- Multi-monitor: the v2 window opens on the display containing the
  detected app's foreground window; if that is unknown, the display
  under the cursor; last fallback, the primary display. It anchors
  top-center of the work area, 48 px below the top edge, and is
  re-clamped on every display-change or DPI event. Exactly one window
  at a time — never one per monitor, never spanning monitors.
- Screen-share stealth: the v2 window calls
  `setContentProtection(true)` and is excluded from screen capture and
  task-switcher thumbnails, matching `overlayWindow`. Native toasts
  cannot be excluded from capture on Windows — a documented v1
  limitation; stealth-first users should select the floating window.
- Keyboard and focus: the v2 window is `focusable: false` and shown
  with `showInactive()`; it never steals focus from the meeting app
  and is intentionally not keyboard-operable (Esc does nothing). The
  keyboard path is the launcher banner: it is in tab order ("Yes"
  first), activates on Enter/Space, and is reachable within
  two tabs of launcher open. Tray items work with arrows/Enter. Native
  toasts follow Windows' own keyboard model (notification center via
  Win+Shift+V).
- Screen reader: the v2 window root has `role="alertdialog"` and
  `aria-label` "{title}: {App} is using your microphone. Start
  recording this {category}?" (ask variant). The
  countdown number is an `aria-live="polite"` region announcing 10,
  5, and the final 3, 2, 1 (no per-second spam). The banner uses
  `role="status"`. Buttons carry explicit labels, e.g. "Yes — start
  recording this meeting (Zoom)", "No — don't record; mute Zoom for
  10 minutes", "Cancel auto-start countdown".
- Flapping / rapid re-detection: every dismissal implies a 10-minute
  cooldown, so same-app prompt loops are impossible; retraction (mic
  released mid-prompt) sends `resolved`/`expired` and tears the prompt
  down in the same frame; a new detection replaces a live one (§5
  global rule); the UI renders ticks up to 4 Hz with interpolated ring
  animation, no flicker.
- Prompt while the launcher is hidden to tray: the toast is primary;
  the tray gains its pending item (§3.3); a toast body click opens the
  launcher scrolled to the banner. If the prompt resolves while
  hidden, the tray item is removed silently — no zombie entries.
- Countdown races: pressing the launcher's START MEETING CTA during a
  countdown cancels the countdown and records manually; quitting the
  app mid-countdown abandons the detection (nothing records on
  restart); system sleep during a countdown cancels it.
- Cooldown clock: cooldowns store absolute end timestamps; sleep/wake
  does not extend them.

## 8. Out of scope / future work

- Calendar-layer UI: join/prompt from calendar events, and the
  precedence rules between calendar prompts and detection prompts.
- macOS (different mic-attribution APIs) and Linux.
- Browser extension for per-tab attribution of web meetings.
- Per-app mode rules ("auto-start for Zoom, ask me for Discord").
- Detection from system audio alone (no mic in use).
- Meeting-type classification beyond the three fixed categories.
- Localization of any copy in this document.
