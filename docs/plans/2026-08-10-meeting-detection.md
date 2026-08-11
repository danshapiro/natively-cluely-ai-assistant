# Meeting Detection (Phase 1 Detector + Full UI) Implementation Plan

> **REQUIRED READING (added 2026-08-10):** before implementing any detection task, read `docs/research/meeting-detection.md` sections **3.1b, 3.1c, 3.1d, 3.1e, 3.1f** — post-plan research addenda from three external survey passes. They CORRECT assumptions made in this plan, and each correction has been reconciled into the tasks below (second reconciliation pass, 2026-08-10). **Adopted — already folded into the tasks' verbatim code and tests:** new Teams' ConsentStore identity (packaged PFN `MSTeams_8wekyb3d8bbwe`, not NonPackaged); the hardened in-use rule `Start != 0 && Stop == 0`, never `Stop == 0` alone (3.1b — Task 3); REG_DWORD accepted alongside REG_QWORD (3.1d — Task 3); the consent-only-key skip (Task 3); a stale-`Start` zombie guard on baseline scans against zombie `Stop==0` / `<app>_old` leaves (3.1b/3.1d — Tasks 2 and 9); re-baselining held apps on system resume (3.1b trust re-arms at resume — Task 6). **Deliberate divergences — for these two, and ONLY these two, this plan overrides the addenda:**
>
> - **D1 — two HKCU roots, not the addenda's {HKCU,HKLM}×{microphone,webcam} four-key read (3.1d).** HKLM-only usage recording affects services and system-context apps (the Nudge #119 defect class); every Phase 1 catalog app is a user-session app, and the live sweep on the target box (`reports/validator-V1.md`) found all real meeting-app and deny-list entries under HKCU. Two roots also halve the per-tick `reg query` cost. Seam: `MIC_ROOT`/`WEBCAM_ROOT` are exported constants behind the injectable `RegQueryFn` (Task 8), so adding the HKLM roots later is a constants-level change; the Task 16 Windows checklist verifies each target app actually surfaces under HKCU.
> - **D2 — cold-start/resume scans MAY prompt; the addenda's strict never-prompt startup baseline seeding is rejected (3.1b/3.1d).** The addenda's stated accepted cost — "a call already in progress at detector startup goes undetected until it ends" — is the wrong trade for a meeting-recording tool whose primary job is catching meetings (decision #9). The zombie false-positive scenario that motivates baseline seeding (a crashed app leaving `Stop==0` forever) is bounded instead by the baseline-scan stale-`Start` guard (`eligibleCandidates` baseline option, Task 2; wired in Task 9), the 12 s dwell, and mid-prompt retraction; a residual same-day zombie is one dismiss/"Don't ask again" away, and cooldown/ignore state covers repeats.
>
> Everything else in the addenda (catalog identities, timing guidance, failure-mode catalogs) remains authoritative where this plan is silent.


> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Detect when a known meeting app holds the Windows microphone and offer to record — prompt-by-default toasts/floating-window, opt-in auto-start countdown, undoable auto-end with grace, full Settings/tray/launcher/overlay UI — per `docs/designs/meeting-detection-ui.md` and `docs/research/meeting-detection.md` §9 Phase 1.

**Architecture:** A pure, injectable state machine (`meetingDetectorCore.ts` — events in with explicit `nowMs`, effect-intent actions out, timers armed via actions and fired via injected events, per the `electron/audio/audioDiscoveryCore.mjs` testing philosophy in `docs/designs/audio-device-auto-selection.md` §6/§8) is hosted by a thin `MeetingDetector` EventEmitter singleton service. The service polls the Windows CapabilityAccessManager ConsentStore registry every 3 s through a `MicUsageProvider` adapter (`reg query` subprocess; interface seam left for a future native `RegNotifyChangeKeyValue` watcher), classifies exes via a pure app catalog, and translates core actions into effects: native `Notification` toasts (CalendarManager pattern), the v2 floating prompt window (ModelSelectorWindowHelper pattern), `AppState.startMeeting({source:'auto-detected', detectedApp})` / `AppState.endMeeting()`, tray updates, and `meeting-detection:*` IPC broadcasts. `main.ts` does wiring only.

**Tech Stack:** Electron (main + preload + React renderer), TypeScript (electron tsconfig, non-strict `noImplicitAny`), `node --test` + `node:assert/strict` `.test.mjs` unit tests importing compiled JS from `dist-electron/`, better-sqlite3 (no schema change needed), Windows `reg.exe` (no new npm/native dependencies).

## Global Constraints

- Worktree root (all paths relative to it): `/home/dan/code/iago/.worktrees/meeting-detection`. Branch: `meeting-detection`. Never push; never modify `~/.amplifier` or the Windows build checkout.
- **WSL is edit-only. Do NOT build, launch, or E2E-test the Electron app here** (AGENTS.md). Verification per task = (a) `npx tsc -p electron/tsconfig.json --noEmit`, (b) `node --test` on the pure modules, (c) no NEW test failures: `npm run build:electron` exit 0, then `node --test` on this plan's test files (`electron/services/__tests__/MeetingDetectorCore.test.mjs`, `MeetingDetectionSupport.test.mjs`, `MeetingDetectionCatalog.test.mjs` — whichever exist yet) plus any pre-existing suite the task edits. Do NOT gate on bare full-suite `npm test`: verified 2026-08-10 post-`npm ci`, the full sweep on this WSL machine is red at baseline (59 pre-existing failures, reproduced identically on current `main` — spot-checked `electron/audio/__tests__/CurlProviderPayloadValidation.test.mjs` and `electron/services/__tests__/HeuristicExtractor.test.mjs` standalone on both checkouts) and never terminates (hangs indefinitely inside `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` when run as the full suite; the same file passes standalone). There is no renderer typecheck script; renderer-touching tasks run `npx tsc --noEmit` (root tsconfig covers `src/`). There is no lint script.
- `docs/` is **gitignored** (`.gitignore:372`). Every commit that touches a file under `docs/` MUST use `git add -f <path>`.
- Unit tests live in `electron/services/__tests__/*.test.mjs` (that glob is in the default `npm test` sweep); they import compiled output from `dist-electron/electron/...` via `pathToFileURL` (see `electron/services/meeting/__tests__/MeetingNotesV3.test.mjs:1-25`). `npm test` runs `build:electron` first. No fake timers anywhere in the repo — time is injected via event `nowMs` fields.
- Conventions: `safeHandle` IPC registration in `initializeIpcHandlers` (`electron/ipcHandlers.ts:39-45`); action handlers return `{ success, error?, code? }`, getters return raw; preload wrappers added in 3 places (preload interface, preload object literal, `src/types/electron.d.ts` — no semicolons in the d.ts); `AppSettings` fields optional with `//` doc comments, defaults resolved at read (`x !== false` = default-true, `x === true` = default-false); EventEmitter manager singletons (`private constructor` + `getInstance()` + `init()`) wired in the `main.ts` init block with lazy `require` inside `try/catch`.
- Detection while a manual/calendar recording is active is a strict no-op. `AppState.startMeeting` (`main.ts:5802`) has **NO re-entrancy guard** — the detector must gate on `appState.getIsMeetingActive()` (`main.ts:1207`). `endMeeting()` (`main.ts:6154`) is idempotent. Respect `_pendingTeardown` / `_endMeetingInFlight` / `_meetingGeneration` by never adding meeting logic to `main.ts` beyond wiring.
- Copy rules (design doc §3): sentence case; periods in bodies; no exclamation marks; no emoji. All copy strings in this plan are verbatim from the design doc and must not be reworded.
- Timing defaults (engineering defaults grounded in the research doc's ranges — dwell 10–15 s, end grace, cooldown, and min-session per `docs/research/meeting-detection.md:218`; countdown default per the design doc §6.3; all user-tunable via Settings → Advanced): dwell 12 s (3–60), end grace 25 s (5–120), minimum session 120 s (0–600), per-app dismissal cooldown 10 min (1–120). Fixed: 3 s poll, 30 s toast/prompt lifetime, countdown 5/10/15/30 s (default 10).
- OMITTED from this phase (documented seams, not silent gaps): the 15-min silence timeout (the core handles a `silence-timeout` event and it is unit-tested, but no producer is wired — audio-pipeline integration lands later); native `RegNotifyChangeKeyValue` watcher (polling adapter behind `MicUsageProvider` interface). macOS: stub provider returning no detections.
- Fresh worktrees may have corrupt/incomplete `node_modules` (observed 2026-08-10: 0-byte sourcemaps and missing package dist files made `build:electron` fail). If `npm test` fails on build errors unrelated to your changes, run `npm ci` before the first verification gate and retry. Post-remediation finding (2026-08-10): even after `npm ci` restored `build:electron`, the bare full-suite `npm test` remains unusable as a gate on this machine — 59 failures pre-exist on current `main` and the full sweep hangs in `IntelligenceEngineScreenContext.test.mjs`. Gate on the targeted per-task command from the verification bullet above; if you ever run a broader sweep, judge it only by NEW failures relative to that recorded baseline.
- Detection-signal provenance (validated live 2026-08-10, `reports/validator-V1.md`): `LastUsedTimeStop == 0x0` is written AT ACQUISITION on the target box (the zero was observed mid-hold in a passive read-only dump), and the parser contract shape was confirmed end-to-end against real `reg query /s` output. Release-write latency (how fast Stop flips 0→timestamp when a capture ends) is unmeasured — a Task 16 checklist item; it must be ≲ the end-grace default.

## Decisions resolving spec/design ambiguities (reviewers: these are deliberate)

1. **Dwell = 12 s** — an engineering default chosen within the research doc's 10–15 s range (`docs/research/meeting-detection.md:218`; anarlog, the only shipped precedent, uses 15 s — `:190`). NO spec document states 12 s: the design doc explicitly disclaims detection-timing ownership, deferring to a `MeetingDetector` spec that does not exist (`docs/designs/meeting-detection-ui.md:15-16`, `:38-39`). User-tunable 3–60 s.
2. **Discord second signal = webcam ConsentStore in use by Discord** (same registry mechanism, `ConsentStore\webcam` subkey), pulled into Phase 1 per research digest §1.4 — otherwise Discord could never fire. The webcam ConsentStore schema was verified live (2026-08-10: identical shape to microphone, 12 entries parsed by a port of the Task 3 parser); Discord itself is NOT installed on the dev box, so its actual write behavior is verified only via the Task 16 checklist.
3. **Unknown mic-holders never prompt** — this plan's Task 2 catalog (seeded from the design doc's app examples and `docs/research/meeting-detection.md`) is the authoritative definition of prompt eligibility; unknown exes are `console.log`-debug-logged only (diverges from research Q12 "prompt on unknowns"). The design doc places app classification lists in a `MeetingDetector` spec that does not exist (`meeting-detection-ui.md:38-39`), so the catalog is plan-owned, not spec-owned.
4. **Default prompt surface = `'window'`; toasts are best-effort.** Toasts are built exactly per the CalendarManager pattern (`actions: [{type:'button',...}]`, `sound: true`). Electron renders `actions` on macOS only; on Windows the toast shows title/body and click-opens the launcher, where the banner (the design's "guaranteed-visible fallback" and "only keyboard-operable prompt surface", §3.4/§7) plus the tray item carry the buttons for the full prompt lifetime. The v2 floating window surface has full buttons. Evidence (validator V5, 2026-08-10): the runtime AUMID `com.iago.assistant.${mode}` (`main.ts:7620`, set on every boot) never matches the installer appId `com.iago.assistant` (`package.json:86`); Electron's notification tutorial and electron-builder's NSIS docs both require that match for Windows toasts; no `ToastActivatorCLSID` is registered; the `portable` target installs no Start-Menu shortcut at all. Windows toast display is therefore UNPROVEN-to-likely-broken, so the design's §7 pre-ship gate is flipped preemptively on evidence: `meetingDetectionPromptSurface` ships defaulting to `'window'`. Toast stays selectable in Settings, and toasts remain best-effort for informational moments (T6–T9). Task 16 verifies whether toasts display at all under the dynamic AUMID.
5. **Ledger and cooldowns are in-memory** (reset on app restart). The design doc explicitly leaves both storage mechanisms unspecified (its §9-noted gaps); "Recent detections" keeps the last 50 rows, returns 20.
6. **Cooldowns attach to user-independent expiry (`expired` via 30 s timeout), `declined`, and `cancel-auto` only.** Retraction (mic released mid-prompt), replace-live-prompt expiry, system-sleep cancellation, and manual-CTA countdown cancellation do NOT start cooldowns — none of those are user dismissals of a live meeting.
7. **Type extensions over the design doc's §6.2** (documented in the doc by Task 7): `MeetingPromptPayload.coldStart?: boolean` (T4 copy), `MeetingDetectionSnapshot.session?` (overlay badge needs the app name + kept flag), `RecentDetection.appId` (design gap #6), respond payload gains optional `appId` (cooldown-scoped actions `undo-cooldown`/`ignore-always` target an app, not a detection), plus 2 settings channels and 1 settings broadcast.
8. **`detectedApp` is session-scoped, not persisted to SQLite** — it flows into `SessionTracker.currentMeetingMetadata` and drives the live overlay badge + toasts via snapshots; nothing in the design reads it back after finalize, so no DB column/migration (YAGNI). `Meeting.source` gains `'auto-detected'` (TEXT column, no migration).
9. **Cold-start/resume baseline scans may prompt (banner divergence D2), applying the same dwell** as live detection (avoids prompting on an about-to-release mic); the cold-start flag changes copy only (T4 "already") — retraction (mic released mid-prompt) tears down ANY live prompt, cold-start or not. Zombie protection (addenda 3.1b/3.1d): baseline scans — boot, and the first poll after system resume — drop in-use entries whose `LastUsedTimeStart` is older than 8 h (`MAX_BASELINE_START_AGE_MS`, Task 2); a genuinely fresh acquisition observed by transition has `Start ≈ now`, so steady-state detection is never age-filtered.
10. **Master toggle off / mode 'off' mid-session:** live prompt retracts (`expired`, no cooldown), countdown cancels (no cooldown), an active auto recording keeps recording with auto-end disarmed (freezing detection must never kill a recording).
11. **New-Teams packaged identity CONFIRMED; usage-recording still unverified** (research risk #1, revalidated 2026-08-10). The live registry dump shows `MSTeams_8wekyb3d8bbwe` as a packaged child key under both `ConsentStore\microphone` and `ConsentStore\webcam`, and zero `msedgewebview2.exe` entries — the catalog's PFN substrings `msteams`/`microsoftteams` match it. BUT Teams consent on the box is `Value=Prompt` with no `LastUsedTimeStart`/`LastUsedTimeStop` values (never used), so whether a real Teams meeting writes Start/Stop remains unverified; the Windows manual checklist spike now targets usage-recording.
12. **Escalation offer rendering:** the launcher does not currently use Radix `ui/toast.tsx` anywhere; the §2d.3 escalation offer reuses the launcher's own established toast treatment (the fixed bottom-right `AnimatePresence` pill, `Launcher.tsx:1053-1080`) with the design's exact copy and action.
13. **T8/T9 "Open summary"** focuses the launcher (`centerAndShowWindow()`), where the finished meeting is the most recent entry — no per-meeting deep-link navigation exists in the launcher today.
14. **No log-only calibration week (research P1.18) — deliberate.** Phase 1 ships without the research doc's recommended week of log-only calibration: prompt-by-default's blast radius is a dismissible prompt, auto-start is opt-in, and the detection ledger ("Recent detections") plus the Advanced sliders serve as the calibration mechanism in production.

## File Structure

New files:

| File | Responsibility |
|---|---|
| `electron/services/meeting-detection/types.ts` | All shared meeting-detection types (payloads, snapshot, outcomes, config, adapter seam). Type-only module. |
| `electron/services/meeting-detection/appCatalog.ts` | Pure: catalog data + exe/PFN classification + NonPackaged key decoding + candidate eligibility (Discord second signal). |
| `electron/services/meeting-detection/consentStoreParser.ts` | Pure: parse `reg query /s` output → `ConsentStoreEntry[]`; FILETIME BigInt conversion; hardened `Start != 0 && Stop == 0` in-use rule (REG_QWORD + REG_DWORD). |
| `electron/services/meeting-detection/meetingDetectorCore.ts` | Pure reducer: `reduceDetector(state, event) → { state, actions }`. The whole state machine. No I/O, no clock, no Electron. |
| `electron/services/meeting-detection/toastCopy.ts` | Pure: exact T1–T9 copy builders + duration formatting. |
| `electron/services/meeting-detection/consentStorePoller.ts` | `MicUsageProvider` impl: spawn `reg query` (injectable exec fn), assemble `UsageSnapshot`; macOS stub provider; native-watcher seam docs. |
| `electron/services/MeetingDetector.ts` | EventEmitter singleton service: hosts core state, 3 s poll loop, timer host, ledger, toast display, snapshot broadcast, settings integration, tray items. |
| `electron/MeetingPromptWindowHelper.ts` | v2 floating prompt window (348×192, frameless, always-on-top, `focusable:false`, `skipTaskbar`, content-protected, `?window=meeting-prompt`). |
| `src/windows/MeetingPromptWindow.tsx` | Renderer root for `?window=meeting-prompt`; IPC-driven. |
| `src/components/meeting/MeetingPromptCard.tsx` | Ask + countdown variants (SVG ring), ARIA per §7. |
| `src/components/meeting/LauncherDetectBanner.tsx` | 4 launcher banner variants + cooldown escalation Radix toast. |
| `src/components/meeting/OverlayProvenanceBadge.tsx` | `auto-detected · {App}` pill. |
| `src/components/meeting/EndingGraceStrip.tsx` | Grace countdown strip with inline Keep recording. |
| `src/components/meeting/MeetingDetectionSettings.tsx` | Settings section (§3.7 rows 1–6 + Advanced group). |
| `electron/services/__tests__/MeetingDetectionCatalog.test.mjs` | Catalog + parser tests. |
| `electron/services/__tests__/MeetingDetectorCore.test.mjs` | State-machine tests (flows §2a–f + flap + cooldown ladder + replace + cold-start retraction + suspend + freeze). |
| `electron/services/__tests__/MeetingDetectionSupport.test.mjs` | Toast copy, settings resolver, poller snapshot-assembly tests. |
| `docs/plans/verification/2026-08-10-meeting-detection.md` | Windows manual-verification checklist (Task 16). |

Modified files:

| File | Change |
|---|---|
| `electron/db/DatabaseManager.ts:63` | Widen `source` union with `'auto-detected'`. |
| `electron/SessionTracker.ts:61-65` | Widen `source` union; add `detectedApp?: string` to `currentMeetingMetadata`. |
| `electron/MeetingPersistence.ts:149, 180` | Widen `processAndSaveMeeting` metadata param + local `source` unions. |
| `electron/services/SettingsManager.ts` | 9 `AppSettings` fields + exported pure `resolveMeetingDetectionSettings()` + `getMeetingDetectionSettings()`. |
| `electron/main.ts` | AppState field + constructor wiring for `MeetingPromptWindowHelper`; init-block detector wiring (~`:8274`); powerMonitor suspend hook; tray items in `updateTrayMenu()`. |
| `electron/ipcHandlers.ts` | New "Meeting Detection Handlers" banner block (7 invoke channels). |
| `electron/preload.ts` | Interface + object-literal wrappers (13). |
| `src/types/electron.d.ts` | Mirror wrappers + payload types. |
| `src/App.tsx` | `?window=meeting-prompt` route. |
| `src/components/Launcher.tsx` | Mount `LauncherDetectBanner` above the START MEETING CTA. |
| `src/components/IagoInterface.tsx` | Provenance badge + grace strip. |
| `src/components/SettingsOverlay.tsx` | Mount `MeetingDetectionSettings`. |
| `docs/designs/meeting-detection-ui.md` | §3.7 Advanced group + §6.2/§6.3 additions (Task 7; `git add -f`). |

---

### Task 1: Shared types + `Meeting.source` widening

**Files:**
- Create: `electron/services/meeting-detection/types.ts`
- Modify: `electron/db/DatabaseManager.ts:63`
- Modify: `electron/SessionTracker.ts:61-65`
- Modify: `electron/MeetingPersistence.ts:149, 179-186`

**Interfaces:**
- Consumes: nothing (first task).
- Produces: every exported type in `types.ts` below — later tasks import them verbatim. `Meeting.source` / `SessionTracker.currentMeetingMetadata.source` accept `'auto-detected'`; metadata carries `detectedApp?: string`.

- [ ] **Step 1: Establish the green baseline**

Run: `npx tsc -p electron/tsconfig.json --noEmit`
Expected: exit 0, no output. (If it fails, STOP — the worktree is broken before you started; report it.)

- [ ] **Step 2: Create the types module**

Create `electron/services/meeting-detection/types.ts` with exactly:

```ts
// Shared types for the meeting-detection feature (docs/designs/meeting-detection-ui.md §6.2,
// docs/research/meeting-detection.md §9 Phase 1). Type-only module: no runtime imports, so the
// pure core/catalog/parser modules stay dependency-free and node --test-able without Electron.

export type MeetingAppCategory = 'meeting' | 'call' | 'huddle';

export type DetectionOutcome =
    | 'recorded' | 'declined' | 'expired' | 'cancelled'
    | 'suppressed-cooldown' | 'suppressed-ignored' | 'suppressed-recording'
    | 'kept-recording' | 'ended'
    // Extension over design §6.2: the optimistic auto-start was rolled back because
    // AppState.startMeeting failed/never confirmed (A10 host↔core contract, Task 4).
    | 'start-failed';

export type PromptAction =
    | 'start'           // Start meeting / Start recording (PROMPTING confirm)
    | 'not-a-meeting'   // tier-1 dismiss
    | 'ignore-always'   // tier-3, from the escalation toast or settings
    | 'cancel-auto'     // cancel a running countdown
    | 'start-now'       // skip the remainder of a countdown
    | 'keep-recording'  // ENDING_GRACE undo
    | 'end-now'         // ENDING_GRACE confirm
    | 'undo-cooldown';  // launcher quiet-line undo (appId-scoped)

export interface MeetingPromptPayload {
    detectionId: string;
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    mode: 'ask' | 'auto';
    countdownSeconds?: number; // present only in auto mode
    // Extension over design §6.2: true when the app was already holding the mic when Iago
    // launched (cold start, §2e) — switches body copy to T4 "already using".
    coldStart?: boolean;
}

export interface MeetingDetectionSnapshot {
    detectorState: 'idle' | 'evaluating' | 'prompting'
        | 'countdown' | 'recording-auto' | 'ending-grace';
    activePrompt?: MeetingPromptPayload;
    cooldowns: Array<{ appId: string; appName: string; until: number }>;
    // Extension over design §6.2: the overlay provenance badge (§3.5) needs the live
    // session's app name and kept flag.
    session?: { detectionId: string; appId: string; appName: string; kept: boolean };
}

export interface RecentDetection {
    at: number;
    // Extension over design §6.2 (its noted gap #6): appId enables per-app actions later.
    appId: string;
    appName: string;
    outcome: DetectionOutcome;
}

// Resolved (defaulted + clamped) settings, produced by
// SettingsManager.getMeetingDetectionSettings() and injected into the detector core as config.
export interface MeetingDetectionResolvedSettings {
    enabled: boolean;                 // default true
    mode: 'off' | 'ask' | 'auto';     // default 'ask'
    countdownSec: 5 | 10 | 15 | 30;   // default 10
    promptSurface: 'toast' | 'window'; // default 'window' (toast display unproven under the dynamic AUMID — decision #4)
    ignoredApps: string[];            // appIds, default [], cap 50
    endGraceSec: number;              // default 25, clamp 5..120
    minSessionSec: number;            // default 120, clamp 0..600
    cooldownMin: number;              // default 10, clamp 1..120
    dwellSec: number;                 // default 12, clamp 3..60
}

// ── ConsentStore adapter seam ────────────────────────────────────────────────

export interface ConsentStoreEntry {
    key: string;          // raw registry child key: PackageFamilyName or '#'-encoded exe path
    exePath?: string;     // decoded absolute path (NonPackaged only)
    packaged: boolean;    // true = PFN child key (MSIX), false = NonPackaged
    inUse: boolean;       // LastUsedTimeStop === 0  ⟺  currently holds the capability
    lastStartMs?: number; // FILETIME → epoch ms
    lastStopMs?: number;  // FILETIME → epoch ms (undefined while in use)
}

export interface UsageSnapshot {
    mic: ConsentStoreEntry[];
    webcam: ConsentStoreEntry[];
}

// Phase 1: 3 s polling via `reg query` (consentStorePoller.ts). A future native
// RegNotifyChangeKeyValue watcher (research doc §3.1: one-shot registration, watchSubtree=TRUE,
// REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_THREAD_AGNOSTIC, hybrid with
// a safety poll) replaces the implementation behind this same interface without touching the
// detector core or service.
export interface MicUsageProvider {
    scanOnce(): Promise<UsageSnapshot>;
}
```

- [ ] **Step 3: Widen the source unions and metadata**

In `electron/db/DatabaseManager.ts` line 63, change:

```ts
    source?: 'manual' | 'calendar';
```
to:
```ts
    source?: 'manual' | 'calendar' | 'auto-detected';
```

In `electron/SessionTracker.ts` lines 61–65, the `currentMeetingMetadata` field currently types `source?: 'manual' | 'calendar'`. Widen the union the same way AND add a `detectedApp` field so the metadata shape becomes (keep existing fields/comments intact, only widen/add):

```ts
    private currentMeetingMetadata: {
        title?: string;
        calendarEventId?: string;
        source?: 'manual' | 'calendar' | 'auto-detected';
        // Display name of the app that triggered an auto-detected meeting (e.g. 'Zoom').
        // Session-scoped provenance only — deliberately not persisted to SQLite.
        detectedApp?: string;
    } | null = null;
```

`electron/MeetingPersistence.ts` has TWO narrow-union sites; widen BOTH (miss either and Step 4 fails):

At line 149, the `processAndSaveMeeting` `metadata` parameter receives `this.session.getMeetingMetadata()`'s snapshot (passed at `:135`), so once `SessionTracker`'s field is widened above, leaving this parameter narrow fails the Step 4 gate with TS2345 at `:135`. Change:

```ts
        metadata?: { title?: string; calendarEventId?: string; source?: 'manual' | 'calendar' } | null,
```
to:
```ts
        metadata?: { title?: string; calendarEventId?: string; source?: 'manual' | 'calendar' | 'auto-detected' } | null,
```

At line 180, change:

```ts
        let source: 'manual' | 'calendar' = 'manual';
```
to:
```ts
        let source: 'manual' | 'calendar' | 'auto-detected' = 'manual';
```

- [ ] **Step 4: Verify typecheck stays green**

Run: `npx tsc -p electron/tsconfig.json --noEmit`
Expected: exit 0. (No DB migration needed: `meetings.source` is plain `TEXT`, no CHECK constraint — `DatabaseManager.ts:215-226`.)

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/types.ts electron/db/DatabaseManager.ts electron/SessionTracker.ts electron/MeetingPersistence.ts
git commit -m "feat(meeting-detection): shared types; widen Meeting.source with 'auto-detected'"
```

---

### Task 2: App catalog + classification (pure)

**Files:**
- Create: `electron/services/meeting-detection/appCatalog.ts`
- Test: `electron/services/__tests__/MeetingDetectionCatalog.test.mjs`

**Interfaces:**
- Consumes: `MeetingAppCategory`, `ConsentStoreEntry`, `UsageSnapshot` from `./types` (Task 1).
- Produces:
  - `decodeNonPackagedKey(key: string): string` — `'C:#Users#dan#Zoom.exe'` → `'C:\Users\dan\Zoom.exe'`.
  - `classifyEntry(entry: ConsentStoreEntry): Classification` where `type Classification = { kind: 'known'; appId: string; appName: string; category: MeetingAppCategory; requiresSecondSignal: boolean } | { kind: 'denied' } | { kind: 'unknown'; exeName?: string }`.
  - `eligibleCandidates(snapshot: UsageSnapshot, baseline?: { nowMs: number }): Array<{ appId: string; appName: string; category: MeetingAppCategory }>` — known apps with mic in use, second-signal rule applied, deduped by appId. When `baseline` is given (boot/post-resume scans only — Task 9), in-use entries with a stale `LastUsedTimeStart` are dropped (zombie guard, banner divergence D2).
  - `MAX_BASELINE_START_AGE_MS` — the baseline-scan stale-`Start` threshold constant (8 h).

- [ ] **Step 1: Write the failing tests**

Create `electron/services/__tests__/MeetingDetectionCatalog.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { decodeNonPackagedKey, classifyEntry, eligibleCandidates, MAX_BASELINE_START_AGE_MS } = await load('appCatalog.js');

function entry(over = {}) {
    return { key: '', packaged: false, inUse: true, ...over };
}
function nonPackaged(exePath, over = {}) {
    return entry({ key: exePath.replace(/\\/g, '#'), exePath, ...over });
}

// ── decoding ────────────────────────────────────────────────────────────────

test('decodeNonPackagedKey turns # back into backslashes', () => {
    assert.equal(
        decodeNonPackagedKey('C:#Users#dan#AppData#Zoom#bin#Zoom.exe'),
        'C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe'
    );
});

// ── classification ──────────────────────────────────────────────────────────

test('zoom.exe classifies as meeting category', () => {
    const c = classifyEntry(nonPackaged('C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe'));
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'zoom');
    assert.equal(c.appName, 'Zoom');
    assert.equal(c.category, 'meeting');
    assert.equal(c.requiresSecondSignal, false);
});

test('classic and new Teams exe names classify as Teams', () => {
    for (const exe of ['ms-teams.exe', 'Teams.exe']) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known');
        assert.equal(c.appId, 'teams');
        assert.equal(c.category, 'meeting');
    }
});

test('packaged new Teams PFN classifies as Teams', () => {
    const c = classifyEntry(entry({ key: 'MSTeams_8wekyb3d8bbwe', packaged: true }));
    assert.equal(c.kind, 'known');
    assert.equal(c.appId, 'teams');
});

test('slack.exe is huddle category', () => {
    const c = classifyEntry(nonPackaged('C:\\apps\\slack.exe'));
    assert.equal(c.kind, 'known');
    assert.equal(c.category, 'huddle');
    assert.equal(c.appId, 'slack');
});

test('discord variants are call category and require a second signal', () => {
    for (const exe of ['Discord.exe', 'DiscordPTB.exe', 'DiscordCanary.exe']) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known');
        assert.equal(c.category, 'call');
        assert.equal(c.appId, 'discord');
        assert.equal(c.requiresSecondSignal, true);
    }
});

test('browsers classify as meeting category', () => {
    for (const [exe, id] of [['chrome.exe', 'chrome'], ['msedge.exe', 'msedge'], ['brave.exe', 'brave'], ['Arc.exe', 'arc'], ['firefox.exe', 'firefox']]) {
        const c = classifyEntry(nonPackaged(`C:\\apps\\${exe}`));
        assert.equal(c.kind, 'known', exe);
        assert.equal(c.appId, id);
        assert.equal(c.category, 'meeting');
    }
});

test('deny-listed apps classify as denied', () => {
    for (const exe of ['obs64.exe', 'Code.exe', 'cursor.exe', 'Iago.exe', 'wisprflow.exe', 'loom.exe', 'loom-recorder-production.exe', 'devenv.exe']) {
        assert.equal(classifyEntry(nonPackaged(`C:\\apps\\${exe}`)).kind, 'denied', exe);
    }
});

test('live-observed deny basenames classify as denied (incl. a basename with a space)', () => {
    // Real paths observed 2026-08-10 (reports/regdump-microphone.txt).
    for (const p of [
        'C:\\Users\\dan\\AppData\\Local\\aqua-voice\\app-0.18.2\\Aqua Voice.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\Winpepper\\Winpepper.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\granola\\Granola.exe',
        'C:\\Users\\dan\\AppData\\Local\\meetily-frontend\\meetily-frontend-app.exe',
        'C:\\Users\\dan\\AppData\\Local\\Programs\\Loom\\resources\\binaries\\loom-recorder-production.exe',
    ]) {
        assert.equal(classifyEntry(nonPackaged(p)).kind, 'denied', p);
    }
});

test('packaged ChatGPT/Claude PFNs classify as denied (deny-by-exe cannot express MSIX apps)', () => {
    // Exact PFN child keys observed live 2026-08-10 (reports/regdump-microphone.txt).
    for (const key of ['OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0', 'Claude_pzs8sxrjxfjjc']) {
        assert.equal(classifyEntry(entry({ key, packaged: true })).kind, 'denied', key);
    }
});

test('unrecognized exe classifies as unknown with exeName', () => {
    const c = classifyEntry(nonPackaged('C:\\games\\SomeGame.exe'));
    assert.equal(c.kind, 'unknown');
    assert.equal(c.exeName, 'somegame.exe');
});

test('unrecognized PFN classifies as unknown', () => {
    assert.equal(classifyEntry(entry({ key: 'RandomVendor.App_abc123', packaged: true })).kind, 'unknown');
});

// ── eligibility (second signal) ─────────────────────────────────────────────

test('idle Discord (mic only) is NOT an eligible candidate', () => {
    const snap = { mic: [nonPackaged('C:\\apps\\Discord.exe')], webcam: [] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('Discord with webcam in use IS eligible (second signal)', () => {
    const snap = {
        mic: [nonPackaged('C:\\apps\\Discord.exe')],
        webcam: [nonPackaged('C:\\apps\\Discord.exe')],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], { appId: 'discord', appName: 'Discord', category: 'call' });
});

test('Discord webcam without mic is not eligible', () => {
    const snap = { mic: [], webcam: [nonPackaged('C:\\apps\\Discord.exe')] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('mic entries not in use are ignored', () => {
    const snap = { mic: [nonPackaged('C:\\apps\\Zoom.exe', { inUse: false, lastStopMs: 1000 })], webcam: [] };
    assert.deepEqual(eligibleCandidates(snap), []);
});

test('eligibleCandidates dedupes by appId and skips denied/unknown', () => {
    const snap = {
        mic: [
            nonPackaged('C:\\a\\Zoom.exe'),
            nonPackaged('C:\\b\\Zoom.exe'),
            nonPackaged('C:\\apps\\obs64.exe'),
            nonPackaged('C:\\games\\SomeGame.exe'),
        ],
        webcam: [],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.equal(out[0].appId, 'zoom');
});

test('versioned install paths (app-x.y.z) dedupe to one candidate by decoded basename', () => {
    // NonPackaged keys accumulate one entry PER INSTALLED VERSION and stale versions are never
    // cleaned (observed live 2026-08-10: 36 versioned keys for one product). Classification
    // keys on the decoded exe basename, and dedupe keys on appId.
    const snap = {
        mic: [
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.1\\Zoom.exe'),
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.2\\Zoom.exe'),
            nonPackaged('C:\\Users\\dan\\AppData\\Local\\zoom\\app-1.0.3\\Zoom.exe'),
        ],
        webcam: [],
    };
    const out = eligibleCandidates(snap);
    assert.equal(out.length, 1);
    assert.equal(out[0].appId, 'zoom');
});

// ── baseline-scan zombie guard (addenda 3.1b/3.1d; banner divergence D2) ────────────

test('baseline scans drop in-use entries whose Start is stale (zombie Stop==0 leaves)', () => {
    const nowMs = 1_000_000_000_000;
    const stale = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 });
    assert.deepEqual(eligibleCandidates({ mic: [stale], webcam: [] }, { nowMs }), []);
});

test('baseline scans keep recent-Start entries; steady-state polls never filter by age', () => {
    const nowMs = 1_000_000_000_000;
    const recent = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - 60_000 });
    assert.equal(eligibleCandidates({ mic: [recent], webcam: [] }, { nowMs }).length, 1);
    const stale = nonPackaged('C:\\apps\\Zoom.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 });
    assert.equal(eligibleCandidates({ mic: [stale], webcam: [] }).length, 1,
        'no baseline arg = transition-observed acquisition: age never filters');
});

test('the baseline guard also applies to the webcam second signal', () => {
    const nowMs = 1_000_000_000_000;
    const snap = {
        mic: [nonPackaged('C:\\apps\\Discord.exe', { lastStartMs: nowMs - 1000 })],
        webcam: [nonPackaged('C:\\apps\\Discord.exe', { lastStartMs: nowMs - MAX_BASELINE_START_AGE_MS - 1 })],
    };
    assert.deepEqual(eligibleCandidates(snap, { nowMs }), [], 'a zombie webcam leaf must not satisfy the second signal');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionCatalog.test.mjs`
Expected: FAIL — `Cannot find module .../dist-electron/electron/services/meeting-detection/appCatalog.js` (the module does not exist yet; that is the red state — these tests import compiled output).

- [ ] **Step 3: Implement the catalog**

Create `electron/services/meeting-detection/appCatalog.ts`:

```ts
// Pure app catalog + classification for meeting detection (research doc §9 Phase 1).
// No I/O, no Electron, no clock — unit-tested directly via node --test.
//
// Catalog notes:
// - exeNames are matched on the lowercased basename of the DECODED NonPackaged path — never
//   the raw registry key. Classification and dedupe key on that decoded exe basename:
//   versioned install paths accumulate forever under NonPackaged (live validation 2026-08-10
//   observed 36 `aqua-voice\app-x.y.z\Aqua Voice.exe` keys for ONE product —
//   reports/regdump-microphone.txt), and eligibleCandidates dedupes by appId so multiple
//   versioned paths of one app yield exactly one candidate.
// - pfnSubstrings match lowercased PackageFamilyName child keys (MSIX apps). The new-Teams
//   ConsentStore identity was CONFIRMED live 2026-08-10 (`MSTeams_8wekyb3d8bbwe` present under
//   mic + webcam; zero msedgewebview2.exe entries); whether Teams WRITES usage values is still
//   unverified (consent was `Prompt`, no LastUsedTime*) — see the Windows manual-verification
//   checklist. Adding/adjusting entries is a data-only edit.
// - Deny support exists in TWO shapes: exe basenames (NonPackaged) AND PFN substrings
//   (packaged/MSIX) — ChatGPT and Claude are PACKAGED on the target box, so deny-by-exe alone
//   cannot express them (validator V1, 2026-08-10).
// - Discord requires a second signal (webcam in use by Discord) so an idle voice channel
//   never prompts — research doc Q7; webcam ConsentStore read pulled into Phase 1.

import type { ConsentStoreEntry, MeetingAppCategory, UsageSnapshot } from './types';

export interface CatalogApp {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
    exeNames: string[];        // lowercase basenames
    pfnSubstrings?: string[];  // lowercase PFN substrings
    requiresSecondSignal?: boolean;
}

export const MEETING_APPS: CatalogApp[] = [
    { appId: 'zoom', appName: 'Zoom', category: 'meeting', exeNames: ['zoom.exe'] },
    {
        appId: 'teams', appName: 'Microsoft Teams', category: 'meeting',
        exeNames: ['ms-teams.exe', 'teams.exe'],
        pfnSubstrings: ['msteams', 'microsoftteams'],
    },
    {
        appId: 'webex', appName: 'Webex', category: 'meeting',
        exeNames: ['webex.exe', 'webexmta.exe', 'ciscocollabhost.exe', 'atmgr.exe'],
    },
    { appId: 'slack', appName: 'Slack', category: 'huddle', exeNames: ['slack.exe'] },
    {
        appId: 'discord', appName: 'Discord', category: 'call',
        exeNames: ['discord.exe', 'discordptb.exe', 'discordcanary.exe'],
        requiresSecondSignal: true,
    },
    { appId: 'chrome', appName: 'Chrome', category: 'meeting', exeNames: ['chrome.exe'] },
    { appId: 'msedge', appName: 'Edge', category: 'meeting', exeNames: ['msedge.exe'] },
    { appId: 'brave', appName: 'Brave', category: 'meeting', exeNames: ['brave.exe'] },
    { appId: 'arc', appName: 'Arc', category: 'meeting', exeNames: ['arc.exe'] },
    { appId: 'firefox', appName: 'Firefox', category: 'meeting', exeNames: ['firefox.exe'] },
];

// Known non-meeting mic holders: never prompt, never debug-log (they are expected).
// Dictation, screen recorders, notetakers, IDEs, AI assistants, and Iago itself (incl.
// dev-mode electron). Matched on the DECODED lowercase exe basename (note 'aqua voice.exe'
// contains a space — real basenames do).
export const DENY_LIST_EXES: string[] = [
    // dictation / voice input (last two observed live 2026-08-10, reports/regdump-microphone.txt)
    'wisprflow.exe', 'wispr-flow.exe', 'superwhisper.exe', 'voiceink.exe', 'voiceaccess.exe',
    'aqua voice.exe', 'winpepper.exe',
    // screen recording ('loom-recorder-production.exe' is Loom's ACTUAL recorder child binary,
    // observed live — 'loom.exe' alone never covers the entry that holds the mic)
    'obs64.exe', 'obs32.exe', 'obs.exe', 'loom.exe', 'loom-recorder-production.exe', 'cap.exe', 'sharex.exe',
    // competing meeting notetakers (observed live; their mic use correlates with meetings but
    // must never trigger Iago prompts)
    'granola.exe', 'meetily-frontend-app.exe',
    // IDEs / terminals
    'code.exe', 'code-insiders.exe', 'cursor.exe', 'warp.exe', 'devenv.exe', 'idea64.exe', 'rider64.exe',
    // AI assistants (ALSO deny-listed by PFN below — both are packaged on the target box)
    'chatgpt.exe', 'claude.exe',
    // Iago itself (packaged + dev)
    'iago.exe', 'electron.exe',
];

// Packaged (MSIX) apps that must be denied: deny-by-exe cannot express them. Matched as
// lowercase substrings of the PackageFamilyName child key. Exact keys observed live on the
// target box, 2026-08-10 (reports/regdump-microphone.txt):
//   'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0'  (Value=Prompt)
//   'Claude_pzs8sxrjxfjjc'                  (Value=Deny)
export const DENY_LIST_PFN_SUBSTRINGS: string[] = [
    'openai.chatgpt', 'claude_',
];

export type Classification =
    | { kind: 'known'; appId: string; appName: string; category: MeetingAppCategory; requiresSecondSignal: boolean }
    | { kind: 'denied' }
    | { kind: 'unknown'; exeName?: string };

export function decodeNonPackagedKey(key: string): string {
    // NonPackaged child keys are the absolute exe path with every '\' replaced by '#'
    // (research doc §3.1). Practical paths do not contain literal '#'.
    return key.replace(/#/g, '\\');
}

function basenameLower(p: string): string {
    const parts = p.split(/[\\/]/);
    return (parts[parts.length - 1] || '').toLowerCase();
}

export function classifyEntry(entry: ConsentStoreEntry): Classification {
    if (entry.packaged) {
        const pfn = entry.key.toLowerCase();
        if (DENY_LIST_PFN_SUBSTRINGS.some((s) => pfn.includes(s))) return { kind: 'denied' };
        for (const app of MEETING_APPS) {
            if ((app.pfnSubstrings || []).some((s) => pfn.includes(s))) {
                return {
                    kind: 'known', appId: app.appId, appName: app.appName,
                    category: app.category, requiresSecondSignal: app.requiresSecondSignal === true,
                };
            }
        }
        return { kind: 'unknown' };
    }
    const exe = basenameLower(entry.exePath ?? decodeNonPackagedKey(entry.key));
    if (!exe) return { kind: 'unknown' };
    if (DENY_LIST_EXES.includes(exe)) return { kind: 'denied' };
    for (const app of MEETING_APPS) {
        if (app.exeNames.includes(exe)) {
            return {
                kind: 'known', appId: app.appId, appName: app.appName,
                category: app.category, requiresSecondSignal: app.requiresSecondSignal === true,
            };
        }
    }
    return { kind: 'unknown', exeName: exe };
}

export interface EligibleCandidate {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
}

// Baseline-scan zombie guard threshold (addenda 3.1b/3.1d; banner divergence D2): crashed
// apps can leave LastUsedTimeStop == 0 forever, and orphaned `<app>_old` leaves survive
// reboots and reinstalls. Real meetings worth prompting for are far shorter than 8 h;
// zombie leaves observed in the wild are days-to-months old.
export const MAX_BASELINE_START_AGE_MS = 8 * 60 * 60 * 1000;

// Known apps currently holding the mic, with the second-signal rule applied:
// an app with requiresSecondSignal is eligible only if the SAME app also has the
// webcam in use. Deduped by appId (multiple install paths of the same app).
//
// `baseline` is passed ONLY for baseline scans (boot cold start, first poll after system
// resume — Task 9): an in-use entry is then trusted only if its Start is recent. A genuinely
// fresh acquisition observed by transition has Start ≈ now, so steady-state polling (no
// `baseline` argument) is never age-filtered — filtering there would fake a mic release for
// legitimately long meetings.
export function eligibleCandidates(snapshot: UsageSnapshot, baseline?: { nowMs: number }): EligibleCandidate[] {
    const trusted = (e: ConsentStoreEntry): boolean =>
        !baseline || (e.lastStartMs !== undefined && baseline.nowMs - e.lastStartMs <= MAX_BASELINE_START_AGE_MS);
    const webcamApps = new Set<string>();
    for (const e of snapshot.webcam) {
        if (!e.inUse || !trusted(e)) continue;
        const c = classifyEntry(e);
        if (c.kind === 'known') webcamApps.add(c.appId);
    }
    const out: EligibleCandidate[] = [];
    const seen = new Set<string>();
    for (const e of snapshot.mic) {
        if (!e.inUse || !trusted(e)) continue;
        const c = classifyEntry(e);
        if (c.kind !== 'known' || seen.has(c.appId)) continue;
        if (c.requiresSecondSignal && !webcamApps.has(c.appId)) continue;
        seen.add(c.appId);
        out.push({ appId: c.appId, appName: c.appName, category: c.category });
    }
    return out;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionCatalog.test.mjs`
Expected: PASS — all tests pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/appCatalog.ts electron/services/__tests__/MeetingDetectionCatalog.test.mjs
git commit -m "feat(meeting-detection): pure app catalog with deny-list and Discord second-signal eligibility"
```

---

### Task 3: ConsentStore `reg query` parser (pure)

**Files:**
- Create: `electron/services/meeting-detection/consentStoreParser.ts`
- Test: append to `electron/services/__tests__/MeetingDetectionCatalog.test.mjs`

**Interfaces:**
- Consumes: `ConsentStoreEntry` from `./types`; `decodeNonPackagedKey` from `./appCatalog`.
- Produces:
  - `filetimeToEpochMs(ft: bigint): number`
  - `parseRegQueryOutput(stdout: string, rootKeyPath: string): ConsentStoreEntry[]` — parses `reg query <root> /s` output for one ConsentStore root (microphone or webcam).

- [ ] **Step 1: Write the failing tests**

Append to `electron/services/__tests__/MeetingDetectionCatalog.test.mjs`:

```js
const { parseRegQueryOutput, filetimeToEpochMs } = await load('consentStoreParser.js');

const MIC_ROOT = 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';

// Real `reg query <root> /s` shape, VERIFIED against a live capture on the target box on
// 2026-08-10 (reports/regdump-microphone.txt): key-path lines unindented, value rows
// 4-space-indented `Name    REG_TYPE    data` (real spaces, not tabs), REG_QWORD data as
// 0x-hex (BigInt-parseable; zero renders exactly as `0x0`).
const SAMPLE = [
    MIC_ROOT,
    '    Value    REG_SZ    Allow',
    '',
    `${MIC_ROOT}\\Microsoft.WindowsCamera_8wekyb3d8bbwe`,
    '    Value    REG_SZ    Allow',
    '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
    '    LastUsedTimeStop    REG_QWORD    0x1dbf1b2b0000000',
    '',
    `${MIC_ROOT}\\NonPackaged`,
    '',
    `${MIC_ROOT}\\NonPackaged\\C:#Users#dan#AppData#Zoom#bin#Zoom.exe`,
    '    Value    REG_SZ    Allow',
    '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
    '    LastUsedTimeStop    REG_QWORD    0x0',
    '',
].join('\r\n');

test('parseRegQueryOutput extracts packaged and NonPackaged entries with in-use flags', () => {
    const entries = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    assert.equal(entries.length, 2);

    const packaged = entries.find((e) => e.packaged);
    assert.equal(packaged.key, 'Microsoft.WindowsCamera_8wekyb3d8bbwe');
    assert.equal(packaged.inUse, false);
    assert.ok(packaged.lastStopMs > 0);

    const zoom = entries.find((e) => !e.packaged);
    assert.equal(zoom.key, 'C:#Users#dan#AppData#Zoom#bin#Zoom.exe');
    assert.equal(zoom.exePath, 'C:\\Users\\dan\\AppData\\Zoom\\bin\\Zoom.exe');
    assert.equal(zoom.inUse, true, 'Start != 0 && Stop == 0 means the mic is held');
    assert.equal(zoom.lastStopMs, undefined);
});

test('parseRegQueryOutput skips the root and the bare NonPackaged container keys', () => {
    const entries = parseRegQueryOutput(SAMPLE, MIC_ROOT);
    assert.ok(entries.every((e) => e.key !== '' && e.key.toLowerCase() !== 'nonpackaged'));
});

test('parseRegQueryOutput returns [] for missing-key error output', () => {
    assert.deepEqual(parseRegQueryOutput('ERROR: The system was unable to find the specified registry key or value.', MIC_ROOT), []);
});

test('consent-only subkey (Value/LastSetTime but NO LastUsedTime*) is skipped — never in-use, never a crash', () => {
    // Observed live 2026-08-10 for pre-consent new Teams: `MSTeams_8wekyb3d8bbwe` holds only
    // `Value REG_SZ Prompt` + `LastSetTime` and ZERO LastUsedTimeStart/Stop values
    // (reports/regdump-microphone.txt).
    const consentOnly = [
        `${MIC_ROOT}\\MSTeams_8wekyb3d8bbwe`,
        '    Value    REG_SZ    Prompt',
        '    LastSetTime    REG_QWORD    0x1dd28917ac4b67c',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(consentOnly, MIC_ROOT);
    assert.equal(entries.length, 0, 'no usage values means never used: skip, do not report in-use');
});

test('Stop==0 without a nonzero Start is NOT in use (hardened rule, addenda 3.1b)', () => {
    // Degenerate/zombie shapes: Start present-but-zero, and Stop-only with no Start.
    const degenerate = [
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Weird.exe`,
        '    LastUsedTimeStart    REG_QWORD    0x0',
        '    LastUsedTimeStop    REG_QWORD    0x0',
        '',
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Odd.exe`,
        '    LastUsedTimeStop    REG_QWORD    0x0',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(degenerate, MIC_ROOT);
    assert.equal(entries.length, 2);
    assert.ok(entries.every((e) => e.inUse === false), 'Stop == 0 alone must never read as in use');
});

test('REG_DWORD timestamps coerce like REG_QWORD (addenda 3.1d: some systems write DWORD)', () => {
    const dword = [
        `${MIC_ROOT}\\NonPackaged\\C:#apps#Zoom.exe`,
        '    LastUsedTimeStart    REG_DWORD    0x1dbf1b2',
        '    LastUsedTimeStop    REG_DWORD    0x0',
        '',
    ].join('\r\n');
    const entries = parseRegQueryOutput(dword, MIC_ROOT);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].inUse, true);
});

test('root-prefix matching requires the EXPANDED HKEY_CURRENT_USER form reg.exe echoes', () => {
    // reg.exe expands `HKCU` to `HKEY_CURRENT_USER` in its output. Matching the abbreviated
    // query string against real output silently yields 0 entries (verified live 2026-08-10) —
    // this pins the invariant that callers pass the expanded root (Task 8 does).
    const abbreviated = MIC_ROOT.replace('HKEY_CURRENT_USER', 'HKCU');
    assert.equal(parseRegQueryOutput(SAMPLE, abbreviated).length, 0);
});

test('filetimeToEpochMs converts via BigInt without precision loss', () => {
    // 2020-01-01T00:00:00Z == FILETIME 132223104000000000 (100 ns ticks since 1601)
    assert.equal(filetimeToEpochMs(132223104000000000n), Date.UTC(2020, 0, 1));
    assert.equal(filetimeToEpochMs(0n), -11644473600000);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionCatalog.test.mjs`
Expected: FAIL — `Cannot find module .../consentStoreParser.js` (Task 2's tests still pass).

- [ ] **Step 3: Implement the parser**

Create `electron/services/meeting-detection/consentStoreParser.ts`:

```ts
// Pure parser for `reg query <ConsentStore root> /s` output (research doc §3.1; output shape
// verified against a live capture 2026-08-10 — reports/regdump-microphone.txt).
// Detection rule (hardened, addenda 3.1b): LastUsedTimeStart != 0 && LastUsedTimeStop == 0
// ⟺ that executable currently holds the capability — never `Stop == 0` alone, because
// never-used/degenerate keys can otherwise read as active.
// FILETIME values are REG_QWORD hex strings on the target box, but some systems write
// REG_DWORD (addenda 3.1d — a strict 64-bit type check silently reads "never in use"):
// accept both. Convert with BigInt arithmetic BEFORE narrowing to Number — reading a QWORD
// as a JS number first would lose precision.
//
// ⚠ Root-prefix caution (verified live): reg.exe echoes the EXPANDED `HKEY_CURRENT_USER\...`
// root in its output even when the query used the `HKCU\...` abbreviation. rootKeyPath MUST
// be the expanded form — matching an abbreviated `HKCU\...` query string against real output
// silently yields 0 entries. The poller (Task 8) defines its roots in expanded form and
// passes the same string to both the query and this parser.

import type { ConsentStoreEntry } from './types';
import { decodeNonPackagedKey } from './appCatalog';

const EPOCH_OFFSET_MS = 11644473600000n; // 1601 → 1970 in ms

export function filetimeToEpochMs(ft: bigint): number {
    return Number(ft / 10000n - EPOCH_OFFSET_MS);
}

interface RawKey {
    childKey: string;   // path relative to root, e.g. 'NonPackaged\\C:#...#Zoom.exe'
    values: Record<string, bigint>;
}

export function parseRegQueryOutput(stdout: string, rootKeyPath: string): ConsentStoreEntry[] {
    const rootLower = rootKeyPath.toLowerCase();
    const keys: RawKey[] = [];
    let current: RawKey | null = null;

    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        if (!line.startsWith(' ')) {
            // Key-path line. Only keep children of the requested root.
            const lower = line.toLowerCase();
            if (!lower.startsWith(rootLower)) { current = null; continue; }
            const rel = line.slice(rootKeyPath.length).replace(/^\\/, '');
            if (!rel) { current = null; continue; } // the root itself
            current = { childKey: rel, values: {} };
            keys.push(current);
            continue;
        }
        if (!current) continue;
        // Value line: `    Name    REG_TYPE    data`
        const m = line.trim().match(/^(\S+)\s+(REG_\w+)\s+(.*)$/);
        if (!m) continue;
        const [, name, type, data] = m;
        if (type === 'REG_QWORD' || type === 'REG_DWORD') {
            try { current.values[name] = BigInt(data.trim()); } catch { /* ignore malformed */ }
        }
    }

    const entries: ConsentStoreEntry[] = [];
    for (const k of keys) {
        const isNonPackagedChild = /^nonpackaged\\/i.test(k.childKey);
        if (/^nonpackaged$/i.test(k.childKey)) continue; // bare container
        const key = isNonPackagedChild ? k.childKey.replace(/^nonpackaged\\/i, '') : k.childKey;
        if (!key) continue;
        const start = k.values['LastUsedTimeStart'];
        const stop = k.values['LastUsedTimeStop'];
        // Consent-only key: values like `Value=Prompt`/`LastSetTime` but NO LastUsedTime*
        // (observed live for pre-consent MSTeams_8wekyb3d8bbwe, 2026-08-10). Never used →
        // skip — such keys must never parse as in-use and must never crash the parser.
        if (start === undefined && stop === undefined) continue;
        // Hardened in-use rule (addenda 3.1b): Start != 0 AND Stop == 0 — never Stop==0 alone.
        const inUse = start !== undefined && start !== 0n && stop !== undefined && stop === 0n;
        entries.push({
            key,
            packaged: !isNonPackagedChild,
            exePath: isNonPackagedChild ? decodeNonPackagedKey(key) : undefined,
            inUse,
            lastStartMs: start !== undefined ? filetimeToEpochMs(start) : undefined,
            lastStopMs: stop !== undefined && stop !== 0n ? filetimeToEpochMs(stop) : undefined,
        });
    }
    return entries;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionCatalog.test.mjs`
Expected: PASS — all catalog + parser tests pass.

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/consentStoreParser.ts electron/services/__tests__/MeetingDetectionCatalog.test.mjs
git commit -m "feat(meeting-detection): pure ConsentStore reg-query parser with BigInt FILETIME conversion"
```

---
### Task 4: Detector core, part A — detect → dwell → prompt/countdown → resolution (pure reducer)

Covers design flows §2a (ask), §2b (auto countdown), §2d (dismissal ladder), §2e (cold start + retraction), §2f (suppression priority), the §5 replace-live-prompt rule, and countdown races with a manual recording.

**Files:**
- Create: `electron/services/meeting-detection/meetingDetectorCore.ts`
- Test: `electron/services/__tests__/MeetingDetectorCore.test.mjs`

**Interfaces:**
- Consumes: types from `./types` (Task 1).
- Produces (used by Tasks 5–10; exact signatures):
  - `type DetectorConfig = MeetingDetectionResolvedSettings`
  - `interface Candidate { appId: string; appName: string; category: MeetingAppCategory }`
  - `type TimerId = 'dwell' | 'prompt-timeout' | 'countdown-tick' | 'grace-tick'` (grace-tick armed only from Task 5 on)
  - `type DetectorEvent` / `type DetectorAction` / `interface DetectorState` — as written below (Tasks 5–6 add event/action union members)
  - `createInitialState(config: DetectorConfig): DetectorState`
  - `reduceDetector(state: DetectorState, event: DetectorEvent): { state: DetectorState; actions: DetectorAction[] }` — every event MUST carry a finite `nowMs`; the reducer throws otherwise (audioDiscoveryCore precedent: a missing clock is a bug, never defaulted).

- [ ] **Step 1: Write the failing tests**

Create `electron/services/__tests__/MeetingDetectorCore.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { createInitialState, reduceDetector } = await load('meetingDetectorCore.js');

const CFG = {
    enabled: true, mode: 'ask', countdownSec: 10, promptSurface: 'window', ignoredApps: [],
    endGraceSec: 25, minSessionSec: 120, cooldownMin: 10, dwellSec: 12,
};
const ZOOM = { appId: 'zoom', appName: 'Zoom', category: 'meeting' };
const SLACK = { appId: 'slack', appName: 'Slack', category: 'huddle' };

const boot = (over = {}) => createInitialState({ ...CFG, ...over });
const poll = (nowMs, candidates = [], coldStart = false) => ({ type: 'poll', nowMs, candidates, coldStart });
const timer = (nowMs, timerId) => ({ type: 'timer-fired', nowMs, timerId });
const respond = (nowMs, action, extra = {}) => ({ type: 'user-response', nowMs, action, ...extra });
const recording = (nowMs, active) => ({ type: 'recording-changed', nowMs, active });

function run(state, ...events) {
    const actions = [];
    for (const ev of events) {
        const r = reduceDetector(state, ev);
        state = r.state;
        actions.push(...r.actions);
    }
    return { state, actions };
}
const find = (actions, type) => actions.filter((a) => a.type === type);

// Canonical path: Zoom appears at t=0, dwell (12 s) fires at t=12000.
const toPrompting = (over = {}) => run(boot(over), poll(0, [ZOOM]), timer(12000, 'dwell'));

// ── clock discipline ────────────────────────────────────────────────────────

test('reducer throws on a missing nowMs', () => {
    assert.throws(() => reduceDetector(boot(), { type: 'poll', candidates: [] }), /nowMs/);
});

// ── §2a ask flow ────────────────────────────────────────────────────────────

test('known app acquiring the mic arms the dwell timer and enters evaluating', () => {
    const { state, actions } = run(boot(), poll(0, [ZOOM]));
    assert.equal(state.phase, 'evaluating');
    const arm = find(actions, 'arm-timer');
    assert.deepEqual(arm, [{ type: 'arm-timer', id: 'dwell', delayMs: 12000 }]);
});

test('dwell uses the configured dwellSec', () => {
    const { actions } = run(boot({ dwellSec: 30 }), poll(0, [ZOOM]));
    assert.equal(find(actions, 'arm-timer')[0].delayMs, 30000);
});

test('dwell elapsing in ask mode shows the prompt with a 30 s lifetime', () => {
    const { state, actions } = toPrompting();
    assert.equal(state.phase, 'prompting');
    const shows = find(actions, 'show-prompt');
    assert.equal(shows.length, 1);
    assert.equal(shows[0].payload.appName, 'Zoom');
    assert.equal(shows[0].payload.category, 'meeting');
    assert.equal(shows[0].payload.mode, 'ask');
    assert.equal(shows[0].payload.coldStart, false);
    assert.ok(find(actions, 'arm-timer').some((a) => a.id === 'prompt-timeout' && a.delayMs === 30000));
});

test('mic released during dwell returns to idle without a prompt or ledger row', () => {
    const { state, actions } = run(boot(), poll(0, [ZOOM]), poll(3000, []), timer(12000, 'dwell'));
    assert.equal(state.phase, 'idle');
    assert.equal(find(actions, 'show-prompt').length, 0);
    assert.equal(find(actions, 'record-outcome').length, 0);
});

test('Start on the prompt records: outcome recorded, start-recording action, recording-auto', () => {
    let r = toPrompting();
    const detectionId = r.state.prompt.detectionId;
    r = run(r.state, respond(15000, 'start', { detectionId }));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.appName, 'Zoom');
    assert.equal(r.state.session.kept, false);
    const starts = find(r.actions, 'start-recording');
    assert.deepEqual(starts, [{ type: 'start-recording', detectionId, appId: 'zoom', appName: 'Zoom' }]);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
    assert.ok(find(r.actions, 'close-prompt').length === 1);
});

test('prompt timeout resolves expired and starts the per-app cooldown', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'].untilMs, 42000 + 10 * 60 * 1000);
});

test('Not a meeting resolves declined and starts the cooldown', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['declined']);
    assert.ok(r.state.cooldowns['zoom']);
    assert.equal(r.state.phase, 'idle');
});

test('stale responses (wrong detectionId, or no live prompt) are no-ops', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'start', { detectionId: 'zoom-999999' }));
    assert.equal(r.state.phase, 'prompting');
    assert.equal(find(r.actions, 'start-recording').length, 0);
    r = run(boot(), respond(100, 'not-a-meeting', {}));
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

// ── optimistic start: confirmation + start-failed (A10 race, validator V6) ──────────

test('own session starts UNCONFIRMED; recordingActive:false during the startMeeting drain does not clear it', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.session.confirmed, false);
    // Host pull-sync observes isRecordingActive() === false while startMeeting drains a
    // previous teardown for up to ~30 s (main.ts:5810-5817) — NOT an external stop.
    r = run(r.state, recording(18000, false));
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session, 'the optimistic session must survive the drain window');
    assert.equal(r.state.recordingActive, true, 'optimistic recordingActive stands until confirm/start-failed');
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

test('recordingActive:true confirms the own session', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, recording(21000, true));
    assert.equal(r.state.session.confirmed, true);
});

test('start-failed rolls the optimistic session back: ledger start-failed, NO cooldown, idle', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, { type: 'start-failed', nowMs: 16000, reason: 'mic-permission-denied' });
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.equal(r.state.ownRecording, false);
    assert.equal(r.state.recordingActive, false);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['start-failed']);
    assert.equal(r.state.cooldowns['zoom'], undefined, 'start failure is not a user dismissal');
});

test('start-failed after confirmation is a no-op', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, recording(21000, true));
    r = run(r.state, { type: 'start-failed', nowMs: 22000 });
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

// ── §2d dismissal ladder + §2f suppression priority ─────────────────────────

test('detection during cooldown is silent with a suppressed-cooldown ledger row', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    // Zoom re-acquires the mic during the cooldown (release, then re-acquire).
    r = run(r.state, poll(30000, []), poll(33000, [ZOOM]));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-cooldown']);
    assert.equal(find(r.actions, 'show-prompt').length, 0);
});

test('cooldown expires by absolute timestamp: detection after untilMs prompts again', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'not-a-meeting', { detectionId: r.state.prompt.detectionId }));
    const after = 20000 + 10 * 60 * 1000 + 1;
    r = run(r.state, poll(30000, []), poll(after, [ZOOM]));
    assert.equal(r.state.phase, 'evaluating');
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('ignored app never prompts: suppressed-ignored ledger row', () => {
    const { state, actions } = run(boot({ ignoredApps: ['zoom'] }), poll(0, [ZOOM]));
    assert.equal(state.phase, 'idle');
    assert.deepEqual(find(actions, 'record-outcome').map((a) => a.outcome), ['suppressed-ignored']);
});

test('detection during an active manual recording is a strict no-op with suppressed-recording row', () => {
    let r = run(boot(), recording(0, true), poll(3000, [ZOOM]));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-recording']);
    assert.equal(find(r.actions, 'arm-timer').length, 0);
});

test('suppression priority: recording beats ignore beats cooldown', () => {
    let s = boot({ ignoredApps: ['zoom'] });
    s.cooldowns['zoom'] = { appName: 'Zoom', untilMs: 999999999 };
    let r = run(s, recording(0, true), poll(3000, [ZOOM]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-recording']);
    // without recording: ignore wins over cooldown
    let s2 = boot({ ignoredApps: ['zoom'] });
    s2.cooldowns['zoom'] = { appName: 'Zoom', untilMs: 999999999 };
    r = run(s2, poll(0, [ZOOM]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['suppressed-ignored']);
});

test('mode off: no prompt and no ledger row', () => {
    const { state, actions } = run(boot({ mode: 'off' }), poll(0, [ZOOM]));
    assert.equal(state.phase, 'idle');
    assert.equal(actions.length, 0);
});

test('ignore-always emits ignore-app, clears the app cooldown, and closes its live prompt', () => {
    let r = toPrompting();
    r = run(r.state, respond(20000, 'ignore-always', { appId: 'zoom' }));
    assert.deepEqual(find(r.actions, 'ignore-app'), [{ type: 'ignore-app', appId: 'zoom' }]);
    assert.equal(r.state.prompt, null);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('undo-cooldown clears the cooldown without ignoring', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    assert.ok(r.state.cooldowns['zoom']);
    r = run(r.state, respond(50000, 'undo-cooldown', { appId: 'zoom' }));
    assert.equal(r.state.cooldowns['zoom'], undefined);
    assert.deepEqual(find(r.actions, 'ignore-app'), []);
});

// ── §5 replace-live-prompt ──────────────────────────────────────────────────

test('a second detection replaces the live prompt; the older resolves expired without a cooldown', () => {
    let r = toPrompting();
    const oldId = r.state.prompt.detectionId;
    r = run(r.state, poll(20000, [ZOOM, SLACK]), timer(32000, 'dwell'));
    assert.equal(r.state.phase, 'prompting');
    assert.equal(r.state.prompt.appId, 'slack');
    const outcomes = find(r.actions, 'record-outcome');
    assert.deepEqual(outcomes.map((a) => [a.appId, a.outcome]), [['zoom', 'expired']]);
    assert.equal(r.state.cooldowns['zoom'], undefined, 'replace-expiry is not a dismissal');
    assert.ok(find(r.actions, 'close-prompt').some((a) => a.detectionId === oldId));
});

// ── §2e cold start ──────────────────────────────────────────────────────────

test('cold-start scan flags the prompt payload coldStart for T4 copy', () => {
    const r = run(boot(), poll(0, [ZOOM], true), timer(12000, 'dwell'));
    assert.equal(find(r.actions, 'show-prompt')[0].payload.coldStart, true);
});

test('cold-start retraction: mic released while the prompt is pending retracts it as expired, no cooldown', () => {
    let r = run(boot(), poll(0, [ZOOM], true), timer(12000, 'dwell'));
    r = run(r.state, poll(15000, []));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
    assert.equal(find(r.actions, 'close-prompt').length, 1);
});

test('if the user already clicked Start, a later mic release does not retract the recording (min-session covers blips)', () => {
    let r = toPrompting();
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, poll(18000, []));
    assert.equal(r.state.phase, 'recording-auto', 'recording stands; §2c auto-end rules own this from here');
});

// ── §2b auto countdown ──────────────────────────────────────────────────────

const toCountdown = () => run(boot({ mode: 'auto' }), poll(0, [ZOOM]), timer(12000, 'dwell'));

test('auto mode enters countdown with ticking and the configured duration', () => {
    const { state, actions } = toCountdown();
    assert.equal(state.phase, 'countdown');
    const show = find(actions, 'show-prompt')[0];
    assert.equal(show.payload.mode, 'auto');
    assert.equal(show.payload.countdownSeconds, 10);
    assert.deepEqual(find(actions, 'countdown-tick').map((a) => a.secondsLeft), [10]);
    assert.ok(find(actions, 'arm-timer').some((a) => a.id === 'countdown-tick' && a.delayMs === 1000));
});

test('countdown ticks decrement and reaching zero starts the recording', () => {
    let r = toCountdown();
    r = run(r.state, timer(13000, 'countdown-tick'));
    assert.deepEqual(find(r.actions, 'countdown-tick').map((a) => a.secondsLeft), [9]);
    r = run(r.state, timer(22000, 'countdown-tick'));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'start-recording').length, 1);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
});

test('Cancel during countdown is a dismissal: outcome cancelled plus cooldown', () => {
    let r = toCountdown();
    r = run(r.state, respond(15000, 'cancel-auto', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.ok(r.state.cooldowns['zoom']);
});

test('Start now skips the remainder and records', () => {
    let r = toCountdown();
    r = run(r.state, respond(15000, 'start-now', { detectionId: r.state.prompt.detectionId }));
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['recorded']);
});

test('manual recording starting mid-countdown cancels it without a cooldown (§7 countdown races)', () => {
    let r = toCountdown();
    r = run(r.state, recording(15000, true));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('auto-start never fires while any recording is active (checked again at tick zero)', () => {
    let r = toCountdown();
    // recording flag flips between the last tick and zero without a tick in between
    r.state.recordingActive = true;
    r = run(r.state, timer(22000, 'countdown-tick'));
    assert.equal(find(r.actions, 'start-recording').length, 0);
    assert.equal(r.state.phase, 'idle');
});

// ── config changes mid-flight ───────────────────────────────────────────────

test('disabling detection retracts a live prompt without a cooldown', () => {
    let r = toPrompting();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.prompt, null);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('ignoring an app from settings retracts its live prompt', () => {
    let r = toPrompting();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, ignoredApps: ['zoom'] } });
    assert.equal(r.state.prompt, null);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs`
Expected: FAIL — `Cannot find module .../meetingDetectorCore.js`.

- [ ] **Step 3: Implement the core (part A)**

Create `electron/services/meeting-detection/meetingDetectorCore.ts`:

```ts
// Pure meeting-detection state machine (docs/designs/meeting-detection-ui.md §2/§5/§7,
// docs/research/meeting-detection.md §9 Phase 1).
//
// PURITY CONTRACT (docs/designs/audio-device-auto-selection.md §6 testing philosophy,
// electron/audio/audioDiscoveryCore.mjs precedent):
// - No I/O, no Electron, no Date.now(): every event carries nowMs; a missing nowMs THROWS.
// - Timers are effect intents: the reducer emits arm-timer/cancel-timer actions and receives
//   timer-fired events. The host (MeetingDetector.ts) owns real setTimeout handles.
// - reduceDetector never mutates its input state; it returns a new state + ordered actions.
//
// Suppression priority (§2f): active recording > ignore list > cooldown > mode (off/ask/auto).
// Cooldowns attach ONLY to user-independent expiry ('expired' via 30 s timeout), 'declined',
// and 'cancel-auto'. Retraction, replace-expiry, sleep-cancel, and manual-CTA races are not
// dismissals and start no cooldown (plan decision #6).
//
// OPTIMISTIC START (A10, validator V6 — deterministic race): emitting 'start-recording' marks
// the own session UNCONFIRMED. The host's AppState.startMeeting can await a previous
// teardown's drain for up to ~30 s before isMeetingActive flips true (main.ts:5810-5817), or
// throw before the flag flips (mic-permission-denied, main.ts:5835-5848). Therefore:
// - recording-changed{active:true} CONFIRMS the session;
// - a 'start-failed' event rolls the optimistic session back to idle (ledger outcome
//   'start-failed', NO cooldown — a start failure is not a user dismissal);
// - while unconfirmed, recording-changed{active:false} is IGNORED — it must never be read as
//   an external stop (realistic trigger: auto-end → same-app re-acquire → auto-start while
//   the previous teardown drains).

import type {
    DetectionOutcome, MeetingAppCategory, MeetingDetectionResolvedSettings,
    MeetingDetectionSnapshot, MeetingPromptPayload, PromptAction,
} from './types';

export type DetectorConfig = MeetingDetectionResolvedSettings;

export interface Candidate {
    appId: string;
    appName: string;
    category: MeetingAppCategory;
}

export type TimerId = 'dwell' | 'prompt-timeout' | 'countdown-tick' | 'grace-tick';

export type DetectorEvent =
    | { type: 'poll'; nowMs: number; candidates: Candidate[]; coldStart?: boolean }
    | { type: 'timer-fired'; nowMs: number; timerId: TimerId }
    | { type: 'user-response'; nowMs: number; action: PromptAction; detectionId?: string; appId?: string }
    | { type: 'recording-changed'; nowMs: number; active: boolean }
    // startMeeting rejected in the host (e.g. code 'mic-permission-denied') — rolls the
    // optimistic own session back (see OPTIMISTIC START above).
    | { type: 'start-failed'; nowMs: number; reason?: string }
    | { type: 'config-changed'; nowMs: number; config: DetectorConfig };

export type DetectorAction =
    | { type: 'arm-timer'; id: TimerId; delayMs: number }
    | { type: 'cancel-timer'; id: TimerId }
    | { type: 'show-prompt'; payload: MeetingPromptPayload }
    | { type: 'close-prompt'; detectionId: string }
    | { type: 'countdown-tick'; detectionId: string; secondsLeft: number }
    | { type: 'start-recording'; detectionId: string; appId: string; appName: string }
    | { type: 'record-outcome'; at: number; appId: string; appName: string; outcome: DetectionOutcome }
    | { type: 'ignore-app'; appId: string };

interface HoldingApp {
    appName: string;
    category: MeetingAppCategory;
    firstSeenMs: number;
    coldStart: boolean;
}

export interface DetectorState {
    config: DetectorConfig;
    phase: MeetingDetectionSnapshot['detectorState'];
    /** Known+eligible apps currently holding the mic, keyed by appId. */
    holding: Record<string, HoldingApp>;
    candidate: { detectionId: string; appId: string; appName: string; category: MeetingAppCategory; coldStart: boolean } | null;
    prompt: (MeetingPromptPayload & { deadlineMs: number }) | null;
    session: {
        detectionId: string; appId: string; appName: string; category: MeetingAppCategory;
        startedAtMs: number; kept: boolean; disarmed: boolean;
        /** OPTIMISTIC START: false until a recording-changed{active:true} is observed after
         * our start-recording action. Unconfirmed sessions are never externally stopped and
         * are rolled back by 'start-failed'. */
        confirmed: boolean;
    } | null;
    graceDeadlineMs: number | null;
    graceKind: 'mic-released' | 'silence' | null;
    cooldowns: Record<string, { appName: string; untilMs: number }>;
    pendingWakeToast: { appName: string } | null;
    /** ANY recording active (manual, calendar, or this detector's own). */
    recordingActive: boolean;
    /** The active recording was started by this detector. */
    ownRecording: boolean;
}

export function createInitialState(config: DetectorConfig): DetectorState {
    return {
        config,
        phase: 'idle',
        holding: {},
        candidate: null,
        prompt: null,
        session: null,
        graceDeadlineMs: null,
        graceKind: null,
        cooldowns: {},
        pendingWakeToast: null,
        recordingActive: false,
        ownRecording: false,
    };
}

interface Ctx { s: DetectorState; actions: DetectorAction[]; nowMs: number; }

function clone(state: DetectorState): DetectorState {
    return {
        ...state,
        holding: { ...state.holding },
        cooldowns: { ...state.cooldowns },
        candidate: state.candidate ? { ...state.candidate } : null,
        prompt: state.prompt ? { ...state.prompt } : null,
        session: state.session ? { ...state.session } : null,
        pendingWakeToast: state.pendingWakeToast ? { ...state.pendingWakeToast } : null,
    };
}

function outcome(ctx: Ctx, appId: string, appName: string, o: DetectionOutcome): void {
    ctx.actions.push({ type: 'record-outcome', at: ctx.nowMs, appId, appName, outcome: o });
}

function startCooldown(ctx: Ctx, appId: string, appName: string): void {
    ctx.s.cooldowns[appId] = { appName, untilMs: ctx.nowMs + ctx.s.config.cooldownMin * 60 * 1000 };
}

function dropCandidate(ctx: Ctx): void {
    if (!ctx.s.candidate) return;
    ctx.s.candidate = null;
    ctx.actions.push({ type: 'cancel-timer', id: 'dwell' });
    if (ctx.s.phase === 'evaluating') ctx.s.phase = 'idle';
}

/** Close + resolve the live prompt/countdown. Cooldown only when the outcome is a dismissal. */
function resolvePrompt(ctx: Ctx, o: DetectionOutcome, withCooldown: boolean): void {
    const p = ctx.s.prompt;
    if (!p) return;
    ctx.actions.push({ type: 'close-prompt', detectionId: p.detectionId });
    ctx.actions.push({ type: 'cancel-timer', id: 'prompt-timeout' });
    ctx.actions.push({ type: 'cancel-timer', id: 'countdown-tick' });
    outcome(ctx, p.appId, p.appName, o);
    if (withCooldown) startCooldown(ctx, p.appId, p.appName);
    ctx.s.prompt = null;
    if (ctx.s.phase === 'prompting' || ctx.s.phase === 'countdown') {
        ctx.s.phase = ctx.s.candidate ? 'evaluating' : 'idle';
    }
}

function startRecordingFromPrompt(ctx: Ctx): void {
    const p = ctx.s.prompt;
    if (!p) return;
    ctx.actions.push({ type: 'close-prompt', detectionId: p.detectionId });
    ctx.actions.push({ type: 'cancel-timer', id: 'prompt-timeout' });
    ctx.actions.push({ type: 'cancel-timer', id: 'countdown-tick' });
    outcome(ctx, p.appId, p.appName, 'recorded');
    ctx.actions.push({ type: 'start-recording', detectionId: p.detectionId, appId: p.appId, appName: p.appName });
    ctx.s.session = {
        detectionId: p.detectionId, appId: p.appId, appName: p.appName, category: p.category,
        // UNCONFIRMED until the host observes recordingActive===true; 'start-failed' rolls back.
        startedAtMs: ctx.nowMs, kept: false, disarmed: false, confirmed: false,
    };
    ctx.s.prompt = null;
    ctx.s.candidate = null;
    ctx.s.phase = 'recording-auto';
    ctx.s.recordingActive = true;
    ctx.s.ownRecording = true;
}

function detectionSuppressed(ctx: Ctx, appId: string, appName: string): boolean {
    const { s } = ctx;
    if (s.recordingActive) { outcome(ctx, appId, appName, 'suppressed-recording'); return true; }
    if (s.config.ignoredApps.includes(appId)) { outcome(ctx, appId, appName, 'suppressed-ignored'); return true; }
    if (s.cooldowns[appId] && s.cooldowns[appId].untilMs > ctx.nowMs) {
        outcome(ctx, appId, appName, 'suppressed-cooldown'); return true;
    }
    if (!s.config.enabled || s.config.mode === 'off') return true; // silent, no ledger row
    return false;
}

function onPoll(ctx: Ctx, candidates: Candidate[], coldStart: boolean): void {
    const { s } = ctx;
    // Cooldowns store absolute end timestamps (§7): prune lazily against nowMs.
    for (const id of Object.keys(s.cooldowns)) {
        if (s.cooldowns[id].untilMs <= ctx.nowMs) delete s.cooldowns[id];
    }
    const present = new Set(candidates.map((c) => c.appId));

    // Releases.
    for (const id of Object.keys(s.holding)) {
        if (present.has(id)) continue;
        delete s.holding[id];
        if (s.candidate && s.candidate.appId === id) dropCandidate(ctx);
        if (s.prompt && s.prompt.appId === id) {
            // Retraction (§2e.4 / §7 flapping): mic released mid-prompt tears the prompt down.
            // Not a dismissal — no cooldown.
            resolvePrompt(ctx, 'expired', false);
        }
        // Session-app release (ENDING_GRACE entry) is added in Task 5.
    }

    // Acquisitions.
    for (const c of candidates) {
        if (s.holding[c.appId]) continue;
        s.holding[c.appId] = { appName: c.appName, category: c.category, firstSeenMs: ctx.nowMs, coldStart };
        if (s.session && s.session.appId === c.appId) continue; // own session app (flap handling: Task 5)
        if (detectionSuppressed(ctx, c.appId, c.appName)) continue;
        // One candidate at a time. A new acquisition may become candidate while another app's
        // prompt is live (§5 replace rule fires when its dwell elapses).
        if (!s.candidate && (s.phase === 'idle' || s.phase === 'prompting')) {
            s.candidate = { detectionId: `${c.appId}-${ctx.nowMs}`, ...c, coldStart };
            if (s.phase === 'idle') s.phase = 'evaluating';
            ctx.actions.push({ type: 'arm-timer', id: 'dwell', delayMs: s.config.dwellSec * 1000 });
        }
    }
}

function onDwellFired(ctx: Ctx): void {
    const { s } = ctx;
    const cand = s.candidate;
    if (!cand) return;
    s.candidate = null;
    if (!s.holding[cand.appId]) { // released between polls
        if (s.phase === 'evaluating') s.phase = 'idle';
        return;
    }
    if (detectionSuppressed(ctx, cand.appId, cand.appName)) {
        if (s.phase === 'evaluating') s.phase = 'idle';
        return;
    }
    if (s.prompt) {
        // §5 replace-live-prompt: older prompt resolves expired (no cooldown); both ledger rows kept.
        resolvePrompt(ctx, 'expired', false);
    }
    const base = {
        detectionId: cand.detectionId, appId: cand.appId, appName: cand.appName,
        category: cand.category, coldStart: cand.coldStart,
    };
    if (s.config.mode === 'auto') {
        const payload: MeetingPromptPayload = { ...base, mode: 'auto', countdownSeconds: s.config.countdownSec };
        s.prompt = { ...payload, deadlineMs: ctx.nowMs + s.config.countdownSec * 1000 };
        s.phase = 'countdown';
        ctx.actions.push({ type: 'show-prompt', payload });
        ctx.actions.push({ type: 'countdown-tick', detectionId: payload.detectionId, secondsLeft: s.config.countdownSec });
        ctx.actions.push({ type: 'arm-timer', id: 'countdown-tick', delayMs: 1000 });
    } else {
        const payload: MeetingPromptPayload = { ...base, mode: 'ask' };
        s.prompt = { ...payload, deadlineMs: ctx.nowMs + 30_000 };
        s.phase = 'prompting';
        ctx.actions.push({ type: 'show-prompt', payload });
        ctx.actions.push({ type: 'arm-timer', id: 'prompt-timeout', delayMs: 30_000 });
    }
}

function onCountdownTick(ctx: Ctx): void {
    const { s } = ctx;
    if (s.phase !== 'countdown' || !s.prompt) return;
    if (s.recordingActive) {
        // §7 countdown races / §2b.2: auto-start never fires while any recording is active.
        resolvePrompt(ctx, 'cancelled', false);
        return;
    }
    const secondsLeft = Math.max(0, Math.ceil((s.prompt.deadlineMs - ctx.nowMs) / 1000));
    if (secondsLeft <= 0) {
        startRecordingFromPrompt(ctx);
        return;
    }
    ctx.actions.push({ type: 'countdown-tick', detectionId: s.prompt.detectionId, secondsLeft });
    ctx.actions.push({ type: 'arm-timer', id: 'countdown-tick', delayMs: 1000 });
}

function onUserResponse(ctx: Ctx, action: PromptAction, detectionId?: string, appId?: string): void {
    const { s } = ctx;
    const promptMatches = !!s.prompt && (detectionId === undefined || detectionId === s.prompt.detectionId);
    switch (action) {
        case 'start':
        case 'start-now':
            if (!promptMatches) return;
            if (s.recordingActive) return; // manual recording won the race: strict no-op
            startRecordingFromPrompt(ctx);
            return;
        case 'not-a-meeting':
            if (!promptMatches || s.phase !== 'prompting') return;
            resolvePrompt(ctx, 'declined', true);
            return;
        case 'cancel-auto':
            if (!promptMatches || s.phase !== 'countdown') return;
            resolvePrompt(ctx, 'cancelled', true);
            return;
        case 'ignore-always': {
            const target = appId ?? s.prompt?.appId;
            if (!target) return;
            ctx.actions.push({ type: 'ignore-app', appId: target });
            delete s.cooldowns[target];
            if (s.prompt && s.prompt.appId === target) resolvePrompt(ctx, 'expired', false);
            if (s.candidate && s.candidate.appId === target) dropCandidate(ctx);
            return;
        }
        case 'undo-cooldown':
            if (appId) delete s.cooldowns[appId];
            return;
        default:
            // 'keep-recording' / 'end-now' are ENDING_GRACE actions — branches added in Task 5.
            return;
    }
}

function onRecordingChanged(ctx: Ctx, active: boolean): void {
    const { s } = ctx;
    if (!active && s.ownRecording && s.session && !s.session.confirmed) {
        // OPTIMISTIC START window (A10/V6): startMeeting may drain a previous teardown for up
        // to ~30 s before isMeetingActive flips true (main.ts:5810-5817), or throw before the
        // flag (mic-permission-denied, main.ts:5835-5848 — surfaced as 'start-failed', never
        // as a recording-changed). active:false here is NOT an external stop; the optimistic
        // state stands. Realistic trigger: auto-end → same-app re-acquire → auto-start during
        // the drain.
        return;
    }
    s.recordingActive = active;
    if (active && s.ownRecording && s.session && !s.session.confirmed) {
        s.session.confirmed = true; // startMeeting completed — the own session is now real
    }
    if (active && !s.ownRecording) {
        // External (manual/calendar) recording started: §2f strict no-op posture.
        if (s.phase === 'countdown' && s.prompt) resolvePrompt(ctx, 'cancelled', false);
        else if (s.phase === 'prompting' && s.prompt) resolvePrompt(ctx, 'expired', false);
        dropCandidate(ctx);
    }
    if (!active && s.ownRecording && !s.session) {
        s.ownRecording = false; // our own finalize completed
    }
    // External stop of an in-flight (confirmed) own session is handled in Task 5.
}

function onStartFailed(ctx: Ctx): void {
    const { s } = ctx;
    if (!s.session || !s.ownRecording || s.session.confirmed) return; // stale/no-op
    // Roll the optimistic start back: no recording ever existed. NOT a user dismissal —
    // no cooldown (decision #6 posture); the app may re-prompt on the next detection.
    outcome(ctx, s.session.appId, s.session.appName, 'start-failed');
    s.session = null;
    s.ownRecording = false;
    s.recordingActive = false;
    s.phase = 'idle';
}

function onConfigChanged(ctx: Ctx, config: DetectorConfig): void {
    const { s } = ctx;
    s.config = config;
    if (!config.enabled || config.mode === 'off') {
        if (s.prompt) resolvePrompt(ctx, s.phase === 'countdown' ? 'cancelled' : 'expired', false);
        dropCandidate(ctx);
        // Freezing must never kill a recording: session freeze semantics land in Task 6.
        return;
    }
    if (s.prompt && config.ignoredApps.includes(s.prompt.appId)) resolvePrompt(ctx, 'expired', false);
    if (s.candidate && config.ignoredApps.includes(s.candidate.appId)) dropCandidate(ctx);
}

export function reduceDetector(
    state: DetectorState,
    event: DetectorEvent,
): { state: DetectorState; actions: DetectorAction[] } {
    if (typeof (event as { nowMs?: unknown }).nowMs !== 'number' || !Number.isFinite(event.nowMs)) {
        throw new Error(`[meetingDetectorCore] event '${event.type}' is missing nowMs — the clock is injected, never defaulted`);
    }
    const ctx: Ctx = { s: clone(state), actions: [], nowMs: event.nowMs };
    switch (event.type) {
        case 'poll': onPoll(ctx, event.candidates, event.coldStart === true); break;
        case 'timer-fired':
            if (event.timerId === 'dwell') onDwellFired(ctx);
            else if (event.timerId === 'prompt-timeout') { if (ctx.s.phase === 'prompting') resolvePrompt(ctx, 'expired', true); }
            else if (event.timerId === 'countdown-tick') onCountdownTick(ctx);
            // 'grace-tick' handled from Task 5.
            break;
        case 'user-response': onUserResponse(ctx, event.action, event.detectionId, event.appId); break;
        case 'recording-changed': onRecordingChanged(ctx, event.active); break;
        case 'start-failed': onStartFailed(ctx); break;
        case 'config-changed': onConfigChanged(ctx, event.config); break;
    }
    return { state: ctx.s, actions: ctx.actions };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs`
Expected: PASS — all part-A tests pass.

- [ ] **Step 5: Verify typecheck and commit**

Run: `npx tsc -p electron/tsconfig.json --noEmit` → exit 0.

```bash
git add electron/services/meeting-detection/meetingDetectorCore.ts electron/services/__tests__/MeetingDetectorCore.test.mjs
git commit -m "feat(meeting-detection): pure detector core — detect/dwell/prompt/countdown/dismissal ladder"
```

---

### Task 5: Detector core, part B — auto session lifecycle (§2c): grace, keep, flap, min-session

**Files:**
- Modify: `electron/services/meeting-detection/meetingDetectorCore.ts`
- Test: append to `electron/services/__tests__/MeetingDetectorCore.test.mjs`

**Interfaces:**
- Consumes: Task 4's core.
- Produces: new `DetectorEvent` member `{ type: 'silence-timeout'; nowMs: number }` (documented seam — no Phase 1 producer); new `DetectorAction` members:
  - `{ type: 'end-recording'; detectionId: string; reason: 'grace-timeout' | 'end-now' | 'sleep' | 'silence' }`
  - `{ type: 'grace-started'; detectionId: string; appName: string; secondsLeft: number; kind: 'mic-released' | 'silence' }`
  - `{ type: 'grace-tick'; detectionId: string; secondsLeft: number }`
  - `{ type: 'grace-cancelled'; detectionId: string; silent: boolean }`
  - `{ type: 'show-toast'; toast: 'T8' | 'T9'; appName: string; durationMs?: number }`

- [ ] **Step 1: Write the failing tests**

Append to `electron/services/__tests__/MeetingDetectorCore.test.mjs`:

```js
// ── §2c auto session lifecycle ──────────────────────────────────────────────

// Recording started via prompt at t=15000 (session.startedAtMs === 15000).
const toRecording = () => {
    let r = toPrompting();
    return run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
};

test('mic release before the minimum session age is ignored (§2c.6 blips)', () => {
    let r = toRecording();
    r = run(r.state, poll(15000 + 60_000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('permanent release during the blip window still auto-ends at the minimum age (§2c.6)', () => {
    // Fresheyes r2 regression: the app releases at 60 s and NEVER re-acquires. The blip rule
    // may only DELAY auto-end — a transition-only release check fires exactly once (age < min
    // → suppressed) and never again, leaving the recording running unattended forever.
    let r = toRecording();
    r = run(r.state, poll(15000 + 60_000, []), poll(15000 + 90_000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
    r = run(r.state, poll(15000 + 120_000, []));
    assert.equal(r.state.phase, 'ending-grace');
    assert.deepEqual(find(r.actions, 'grace-started').map((a) => a.kind), ['mic-released']);
    // Idempotent while grace is live: later polls add no duplicate grace-started and never
    // reset the deadline.
    const deadline = r.state.graceDeadlineMs;
    r = run(r.state, poll(15000 + 123_000, []));
    assert.equal(find(r.actions, 'grace-started').length, 0);
    assert.equal(r.state.graceDeadlineMs, deadline);
});

test('mic release after the minimum session age enters ENDING_GRACE with ticking', () => {
    let r = toRecording();
    const t = 15000 + 130_000;
    r = run(r.state, poll(t, []));
    assert.equal(r.state.phase, 'ending-grace');
    const started = find(r.actions, 'grace-started');
    assert.deepEqual(started, [{
        type: 'grace-started', detectionId: r.state.session.detectionId,
        appName: 'Zoom', secondsLeft: 25, kind: 'mic-released',
    }]);
    assert.ok(find(r.actions, 'arm-timer').some((a) => a.id === 'grace-tick' && a.delayMs === 1000));
});

test('grace respects the configured endGraceSec and minSessionSec', () => {
    let r = run(boot({ endGraceSec: 60, minSessionSec: 30, mode: 'ask' }), poll(0, [ZOOM]), timer(12000, 'dwell'));
    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    r = run(r.state, poll(15000 + 31_000, []));
    assert.equal(find(r.actions, 'grace-started')[0].secondsLeft, 60);
});

test('grace timeout finalizes: end-recording, outcome ended, T8 toast with duration', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []), timer(145000 + 25_000, 'grace-tick'));
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['grace-timeout']);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    const toast = find(r.actions, 'show-toast');
    assert.equal(toast.length, 1);
    assert.equal(toast[0].toast, 'T8');
    assert.equal(toast[0].durationMs, 145000 + 25_000 - 15000);
});

test('End now finalizes immediately', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'end-now'));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['end-now']);
});

test('Keep recording disarms auto-end for the session (§2c.2)', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'keep-recording'));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.kept, true);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['kept-recording']);
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [false]);
    // later mic releases are ignored
    r = run(r.state, poll(300000, []), poll(400000, [ZOOM]), poll(500000, []));
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('flap protection: same app re-acquiring the mic cancels grace silently (§2c.7)', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    assert.equal(r.state.phase, 'ending-grace');
    r = run(r.state, poll(148000, [ZOOM]));
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
});

test('grace ticks report seconds left', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, timer(145000 + 10_000, 'grace-tick'));
    assert.deepEqual(find(r.actions, 'grace-tick').map((a) => a.secondsLeft), [15]);
});

test('silence-timeout seam enters grace with kind silence, even for kept sessions', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, respond(150000, 'keep-recording'));
    r = run(r.state, { type: 'silence-timeout', nowMs: 200000 });
    assert.equal(r.state.phase, 'ending-grace');
    assert.deepEqual(find(r.actions, 'grace-started').map((a) => a.kind), ['silence']);
});

test('external stop of the CONFIRMED auto session (overlay Stop) finalizes without an end-recording action', () => {
    let r = toRecording();
    r = run(r.state, recording(20000, true)); // startMeeting completed → session confirmed
    r = run(r.state, recording(200000, false));
    assert.equal(r.state.phase, 'idle');
    assert.equal(r.state.session, null);
    assert.equal(find(r.actions, 'end-recording').length, 0, 'endMeeting already ran; do not call it again');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T8']);
});

test('no external-stop finalize while the own session is UNCONFIRMED (startMeeting drain window)', () => {
    // A10/V6: realistic trigger — auto-end → same app re-acquires → auto-start dispatched
    // while the previous teardown drains (up to ~30 s); polls read isMeetingActive() === false.
    let r = toRecording();
    r = run(r.state, recording(18000, false), recording(21000, false));
    assert.equal(r.state.phase, 'recording-auto');
    assert.ok(r.state.session, 'no spurious external-stop during the drain');
    assert.equal(find(r.actions, 'end-recording').length, 0);
    assert.equal(find(r.actions, 'record-outcome').length, 0);
    assert.equal(find(r.actions, 'show-toast').length, 0, 'no spurious T8');
    // Teardown resolves → recording actually starts → confirmation…
    r = run(r.state, recording(30000, true));
    assert.equal(r.state.session.confirmed, true);
    // …after which a REAL external stop follows the normal path.
    r = run(r.state, recording(200000, false));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T8']);
});

test('detections of OTHER apps during an auto session are suppressed-recording', () => {
    let r = toRecording();
    r = run(r.state, poll(20000, [ZOOM, SLACK]));
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => [a.appId, a.outcome]), [['slack', 'suppressed-recording']]);
});
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs`
Expected: FAIL — the new §2c tests fail (e.g. phase stays `recording-auto`, `grace-started` never emitted); all Task 4 tests still pass.

- [ ] **Step 3: Implement part B**

In `electron/services/meeting-detection/meetingDetectorCore.ts`, make these exact changes:

3a. Extend the unions:

```ts
export type DetectorEvent =
    | { type: 'poll'; nowMs: number; candidates: Candidate[]; coldStart?: boolean }
    | { type: 'timer-fired'; nowMs: number; timerId: TimerId }
    | { type: 'user-response'; nowMs: number; action: PromptAction; detectionId?: string; appId?: string }
    | { type: 'recording-changed'; nowMs: number; active: boolean }
    | { type: 'start-failed'; nowMs: number; reason?: string }
    | { type: 'config-changed'; nowMs: number; config: DetectorConfig }
    // Seam (plan decision + spec): 15-min silence timeout is OMITTED from Phase 1 — the audio
    // pipeline will emit this event in a later phase. Fully handled + tested here.
    | { type: 'silence-timeout'; nowMs: number };
```

and append to `DetectorAction`:

```ts
    | { type: 'end-recording'; detectionId: string; reason: 'grace-timeout' | 'end-now' | 'sleep' | 'silence' }
    | { type: 'grace-started'; detectionId: string; appName: string; secondsLeft: number; kind: 'mic-released' | 'silence' }
    | { type: 'grace-tick'; detectionId: string; secondsLeft: number }
    | { type: 'grace-cancelled'; detectionId: string; silent: boolean }
    | { type: 'show-toast'; toast: 'T8' | 'T9'; appName: string; durationMs?: number };
```

3b. Add the session helpers (below `startRecordingFromPrompt`):

```ts
function enterGrace(ctx: Ctx, kind: 'mic-released' | 'silence'): void {
    const { s } = ctx;
    if (!s.session || s.phase !== 'recording-auto') return;
    s.phase = 'ending-grace';
    s.graceKind = kind;
    s.graceDeadlineMs = ctx.nowMs + s.config.endGraceSec * 1000;
    ctx.actions.push({
        type: 'grace-started', detectionId: s.session.detectionId,
        appName: s.session.appName, secondsLeft: s.config.endGraceSec, kind,
    });
    ctx.actions.push({ type: 'arm-timer', id: 'grace-tick', delayMs: 1000 });
}

function cancelGrace(ctx: Ctx, silent: boolean): void {
    const { s } = ctx;
    if (s.phase !== 'ending-grace' || !s.session) return;
    s.phase = 'recording-auto';
    s.graceDeadlineMs = null;
    s.graceKind = null;
    ctx.actions.push({ type: 'cancel-timer', id: 'grace-tick' });
    ctx.actions.push({ type: 'grace-cancelled', detectionId: s.session.detectionId, silent });
}

/** Finalize the auto session. reason 'external-stop' means endMeeting already ran (overlay Stop). */
function finalizeSession(ctx: Ctx, reason: 'grace-timeout' | 'end-now' | 'sleep' | 'silence' | 'external-stop'): void {
    const { s } = ctx;
    const sess = s.session;
    if (!sess) return;
    ctx.actions.push({ type: 'cancel-timer', id: 'grace-tick' });
    if (reason !== 'external-stop') {
        ctx.actions.push({ type: 'end-recording', detectionId: sess.detectionId, reason });
    }
    outcome(ctx, sess.appId, sess.appName, 'ended');
    if (reason === 'sleep') {
        // No UI possible during suspend; T9 is queued for wake (§2c.5) — emitted in Task 6.
        s.pendingWakeToast = { appName: sess.appName };
    } else {
        ctx.actions.push({ type: 'show-toast', toast: 'T8', appName: sess.appName, durationMs: ctx.nowMs - sess.startedAtMs });
    }
    s.session = null;
    s.phase = 'idle';
    s.graceDeadlineMs = null;
    s.graceKind = null;
    s.ownRecording = false;
    s.recordingActive = false;
}

function onGraceTick(ctx: Ctx): void {
    const { s } = ctx;
    if (s.phase !== 'ending-grace' || !s.session || s.graceDeadlineMs === null) return;
    const secondsLeft = Math.max(0, Math.ceil((s.graceDeadlineMs - ctx.nowMs) / 1000));
    if (secondsLeft <= 0) {
        finalizeSession(ctx, 'grace-timeout');
        return;
    }
    ctx.actions.push({ type: 'grace-tick', detectionId: s.session.detectionId, secondsLeft });
    ctx.actions.push({ type: 'arm-timer', id: 'grace-tick', delayMs: 1000 });
}
```

3c. In `onPoll`, replace the release-loop comment `// Session-app release (ENDING_GRACE entry) is added in Task 5.` with:

```ts
        // Session-app release: ENDING_GRACE entry is deliberately NOT handled here on the
        // release transition — see the state-based check after the acquisition loop. A
        // transition-only check would fire exactly once; released at age < minSessionSec it
        // would be suppressed and never re-evaluated (the app is gone from `holding`),
        // leaving the recording running unattended forever. §2c.6's blip rule must DELAY
        // auto-end, never disable it.
```

and append at the END of `onPoll`, after the acquisitions loop:

```ts
    // §2c mic-released auto-end — STATE-based, re-evaluated every poll: the session app is
    // not currently holding the mic AND the session has reached the minimum age. Covers both
    // the release-transition poll (age >= min) and a permanent release during the §2c.6 blip
    // window (grace then enters on the first poll at/after minSessionSec). Kept/disarmed
    // sessions (§2c.2) are exempt; the `recording-auto` phase guard makes this a no-op while
    // ENDING_GRACE is live (no duplicate grace-started, deadline never reset) — same-app
    // re-acquire is handled above in the acquisition loop (§2c.7 flap cancel) and puts the
    // app back in `present`, so it never re-enters grace on the same poll.
    if (s.session && s.phase === 'recording-auto' && !s.session.disarmed
        && !present.has(s.session.appId)
        && ctx.nowMs - s.session.startedAtMs >= s.config.minSessionSec * 1000) {
        enterGrace(ctx, 'mic-released');
    }
```

and replace the acquisition-loop line `if (s.session && s.session.appId === c.appId) continue; // own session app (flap handling: Task 5)` with:

```ts
        if (s.session && s.session.appId === c.appId) {
            // §2c.7 flap protection: same app re-acquiring during grace cancels it silently.
            if (s.phase === 'ending-grace' && s.graceKind === 'mic-released') cancelGrace(ctx, true);
            continue;
        }
```

3d. In `onUserResponse`, replace the `default:` branch with:

```ts
        case 'keep-recording':
            if (s.phase !== 'ending-grace' || !s.session) return;
            outcome(ctx, s.session.appId, s.session.appName, 'kept-recording');
            s.session.kept = true;
            s.session.disarmed = true;
            cancelGrace(ctx, false);
            return;
        case 'end-now':
            if (s.phase !== 'ending-grace' || !s.session) return;
            finalizeSession(ctx, 'end-now');
            return;
        default:
            return;
```

3e. In `onRecordingChanged`, replace the trailing comment `// External stop of an in-flight (confirmed) own session is handled in Task 5.` with:

```ts
    if (!active && s.ownRecording && s.session) {
        // The user stopped OUR auto session from the overlay/IPC: endMeeting already ran.
        // Only reachable for a CONFIRMED session: while the optimistic start is unconfirmed
        // (startMeeting still draining a previous teardown, main.ts:5810-5817, or about to
        // throw mic-permission-denied, main.ts:5835-5848 — validator V6), active:false is
        // swallowed by the guard at the top of onRecordingChanged and MUST NOT finalize.
        finalizeSession(ctx, 'external-stop');
    }
```

3f. In `reduceDetector`'s `timer-fired` branch, replace `// 'grace-tick' handled from Task 5.` with `else if (event.timerId === 'grace-tick') onGraceTick(ctx);` and add the event case:

```ts
        case 'silence-timeout':
            // Applies even to kept/disarmed sessions (§2c.2: only silence timeout or explicit
            // stop ends a kept session).
            if (ctx.s.phase === 'recording-auto' && ctx.s.session) enterGrace(ctx, 'silence');
            break;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs`
Expected: PASS — all part-A and part-B tests pass.

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/meetingDetectorCore.ts electron/services/__tests__/MeetingDetectorCore.test.mjs
git commit -m "feat(meeting-detection): core session lifecycle — grace, keep-recording, flap protection, min-session"
```

---

### Task 6: Detector core, part C — sleep/wake, freeze semantics, snapshot builder

**Files:**
- Modify: `electron/services/meeting-detection/meetingDetectorCore.ts`
- Test: append to `electron/services/__tests__/MeetingDetectorCore.test.mjs`

**Interfaces:**
- Consumes: Tasks 4–5 core.
- Produces: `DetectorEvent` members `{ type: 'system-suspend'; nowMs: number }` and `{ type: 'system-resume'; nowMs: number }`; exported `buildSnapshot(state: DetectorState): MeetingDetectionSnapshot`.

- [ ] **Step 1: Write the failing tests**

Append to `electron/services/__tests__/MeetingDetectorCore.test.mjs`:

```js
const { buildSnapshot } = await load('meetingDetectorCore.js');
const suspend = (nowMs) => ({ type: 'system-suspend', nowMs });
const resume = (nowMs) => ({ type: 'system-resume', nowMs });

// ── system sleep (§2c.5, §7) ────────────────────────────────────────────────

test('suspend during an auto session ends it immediately and queues T9 for wake', () => {
    let r = toRecording();
    r = run(r.state, suspend(200000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['sleep']);
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['ended']);
    assert.equal(find(r.actions, 'show-toast').length, 0, 'no UI during suspend');
    r = run(r.state, resume(260000));
    assert.deepEqual(find(r.actions, 'show-toast').map((a) => a.toast), ['T9']);
    // T9 fires once
    r = run(r.state, resume(270000));
    assert.equal(find(r.actions, 'show-toast').length, 0);
});

test('suspend during a countdown cancels it without a cooldown (§7)', () => {
    let r = toCountdown();
    r = run(r.state, suspend(15000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['cancelled']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('suspend during a prompt retracts it without a cooldown', () => {
    let r = toPrompting();
    r = run(r.state, suspend(20000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'record-outcome').map((a) => a.outcome), ['expired']);
    assert.equal(r.state.cooldowns['zoom'], undefined);
});

test('suspend during ENDING_GRACE finalizes immediately', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, suspend(150000));
    assert.equal(r.state.phase, 'idle');
    assert.deepEqual(find(r.actions, 'end-recording').map((a) => a.reason), ['sleep']);
});

test('cooldowns survive sleep by absolute timestamp — wake after expiry allows prompting', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    // resume re-baselines `holding` (addenda 3.1b), so the still-present app is re-observed
    // as a fresh acquisition; the cooldown expired by absolute time, so it prompts again.
    r = run(r.state, suspend(50000), resume(42000 + 10 * 60 * 1000 + 1));
    r = run(r.state, poll(42000 + 10 * 60 * 1000 + 2, [ZOOM]));
    assert.equal(r.state.phase, 'evaluating');
});

// ── freeze semantics (master toggle / mode off mid-session) ────────────────

test('disabling detection mid-session keeps recording but disarms auto-end', () => {
    let r = toRecording();
    r = run(r.state, { type: 'config-changed', nowMs: 20000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.phase, 'recording-auto');
    assert.equal(r.state.session.disarmed, true);
    r = run(r.state, poll(15000 + 130_000, []));
    assert.equal(find(r.actions, 'grace-started').length, 0);
});

test('disabling detection during ENDING_GRACE cancels grace silently and keeps recording', () => {
    let r = toRecording();
    r = run(r.state, poll(145000, []));
    r = run(r.state, { type: 'config-changed', nowMs: 150000, config: { ...CFG, enabled: false } });
    assert.equal(r.state.phase, 'recording-auto');
    assert.deepEqual(find(r.actions, 'grace-cancelled').map((a) => a.silent), [true]);
});

// ── snapshot builder ────────────────────────────────────────────────────────

test('buildSnapshot exposes state, prompt, cooldowns, and session', () => {
    let r = toPrompting();
    let snap = buildSnapshot(r.state);
    assert.equal(snap.detectorState, 'prompting');
    assert.equal(snap.activePrompt.appName, 'Zoom');
    assert.deepEqual(snap.cooldowns, []);
    assert.equal(snap.session, undefined);

    r = run(r.state, respond(15000, 'start', { detectionId: r.state.prompt.detectionId }));
    snap = buildSnapshot(r.state);
    assert.equal(snap.detectorState, 'recording-auto');
    assert.equal(snap.activePrompt, undefined);
    assert.deepEqual(snap.session, {
        detectionId: r.state.session.detectionId, appId: 'zoom', appName: 'Zoom', kept: false,
    });
});

test('buildSnapshot lists cooldowns with absolute until timestamps', () => {
    let r = toPrompting();
    r = run(r.state, timer(42000, 'prompt-timeout'));
    const snap = buildSnapshot(r.state);
    assert.deepEqual(snap.cooldowns, [{ appId: 'zoom', appName: 'Zoom', until: 42000 + 600000 }]);
});
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs`
Expected: FAIL — new tests fail (unknown event types are currently unhandled and `buildSnapshot` is not exported); earlier tests still pass. (If the TS build fails on the unknown event type first, that is the equivalent red state.)

- [ ] **Step 3: Implement part C**

3a. Extend `DetectorEvent` with:

```ts
    | { type: 'system-suspend'; nowMs: number }
    | { type: 'system-resume'; nowMs: number }
```

3b. Add handlers (below `onConfigChanged`):

```ts
function onSuspend(ctx: Ctx): void {
    const { s } = ctx;
    dropCandidate(ctx);
    if (s.phase === 'prompting' && s.prompt) resolvePrompt(ctx, 'expired', false);
    if (s.phase === 'countdown' && s.prompt) resolvePrompt(ctx, 'cancelled', false);
    if (s.session && (s.phase === 'recording-auto' || s.phase === 'ending-grace')) {
        finalizeSession(ctx, 'sleep');
    }
}

function onResume(ctx: Ctx): void {
    const { s } = ctx;
    // Re-baseline held apps (addenda 3.1b: transition trust re-arms at system resume). Apps
    // still holding the mic after wake are re-observed as fresh acquisitions on the next poll
    // — eligible to prompt again (banner divergence D2). The host (Task 9) marks that next
    // poll as a baseline scan, so the stale-Start zombie guard and cold-start copy apply.
    s.holding = {};
    if (s.pendingWakeToast) {
        ctx.actions.push({ type: 'show-toast', toast: 'T9', appName: s.pendingWakeToast.appName });
        s.pendingWakeToast = null;
    }
}
```

> **T9 / suspend-finalize semantics (validator V6, A9):** on resume, T9 is shown when (and only
> when) the detector dispatched a suspend-finalize (`finalizeSession(ctx, 'sleep')` queued
> `pendingWakeToast`). The durable save — the placeholder row written at
> `MeetingPersistence.ts:113-133` — completes via the interrupted teardown drain shortly AFTER
> resume: sleep freezes the process, it does not kill it, so the pending `_pendingTeardown`
> drain resumes on wake and writes the row (verified nominal path). Known pre-existing loss
> windows — process death before the placeholder write, and a swallowed post-resume STT error
> before `stopMeeting()` (the catch at `main.ts:6426`) — are accepted residual risk:
> pre-existing app behavior shared with manual recordings, NOT new risk added by the detector.

3c. In `onConfigChanged`, replace the comment `// Freezing must never kill a recording: session freeze semantics land in Task 6.` with:

```ts
        if (s.session) {
            s.session.disarmed = true; // freeze: keep recording, stop auto-end
            if (s.phase === 'ending-grace') cancelGrace(ctx, true);
        }
```

3d. Add the two cases to `reduceDetector`'s switch:

```ts
        case 'system-suspend': onSuspend(ctx); break;
        case 'system-resume': onResume(ctx); break;
```

3e. Add the exported snapshot builder at the end of the file:

```ts
export function buildSnapshot(s: DetectorState): MeetingDetectionSnapshot {
    const snap: MeetingDetectionSnapshot = {
        detectorState: s.phase,
        cooldowns: Object.entries(s.cooldowns).map(([appId, c]) => ({
            appId, appName: c.appName, until: c.untilMs,
        })),
    };
    if (s.prompt) {
        const { deadlineMs: _deadline, ...payload } = s.prompt;
        snap.activePrompt = payload;
    }
    if (s.session) {
        snap.session = {
            detectionId: s.session.detectionId, appId: s.session.appId,
            appName: s.session.appName, kept: s.session.kept,
        };
    }
    return snap;
}
```

- [ ] **Step 4: Run the full unit suite and typecheck**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs && npx tsc -p electron/tsconfig.json --noEmit`
Expected: PASS / exit 0. (Do not run bare full-suite `npm test` as a gate — this machine's baseline is red and the full sweep hangs; see Global Constraints. If the task touched a pre-existing suite, re-run that suite's file standalone instead.)

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/meetingDetectorCore.ts electron/services/__tests__/MeetingDetectorCore.test.mjs
git commit -m "feat(meeting-detection): core sleep/wake handling, freeze semantics, snapshot builder"
```

---
### Task 7: AppSettings schema (9 fields), pure settings resolver, design-doc update

**Files:**
- Create: `electron/services/meeting-detection/settingsResolver.ts`
- Modify: `electron/services/SettingsManager.ts` (interface fields + one resolver method)
- Modify: `docs/designs/meeting-detection-ui.md` (§3.7 + §6.2 + §6.3 — keep the doc authoritative)
- Test: `electron/services/__tests__/MeetingDetectionSupport.test.mjs` (new file)

**Interfaces:**
- Consumes: `MeetingDetectionResolvedSettings` from `./types`.
- Produces:
  - `resolveMeetingDetectionSettings(s: MeetingDetectionSettingsInput): MeetingDetectionResolvedSettings` (pure, in `settingsResolver.ts`; `MeetingDetectionSettingsInput` = the 9 optional fields)
  - `SettingsManager.getMeetingDetectionSettings(): MeetingDetectionResolvedSettings`
  - The 9 `AppSettings` fields listed below (exact names — Tasks 9/10/15 read/write them).

- [ ] **Step 1: Write the failing tests**

Create `electron/services/__tests__/MeetingDetectionSupport.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../dist-electron/electron/services/meeting-detection');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);

const { resolveMeetingDetectionSettings } = await load('settingsResolver.js');

test('resolver applies every default on an empty settings object', () => {
    assert.deepEqual(resolveMeetingDetectionSettings({}), {
        enabled: true, mode: 'ask', countdownSec: 10, promptSurface: 'window', ignoredApps: [],
        endGraceSec: 25, minSessionSec: 120, cooldownMin: 10, dwellSec: 12,
    });
});

test('resolver default idioms: enabled !== false; explicit values pass through', () => {
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionEnabled: false }).enabled, false);
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionMode: 'auto' }).mode, 'auto');
    assert.equal(resolveMeetingDetectionSettings({ meetingDetectionPromptSurface: 'toast' }).promptSurface, 'toast');
});

test('resolver clamps the advanced numeric ranges', () => {
    const r = resolveMeetingDetectionSettings({
        meetingDetectionEndGraceSec: 1000, meetingDetectionMinSessionSec: -5,
        meetingDetectionCooldownMin: 0, meetingDetectionDwellSec: 1,
    });
    assert.equal(r.endGraceSec, 120);
    assert.equal(r.minSessionSec, 0);
    assert.equal(r.cooldownMin, 1);
    assert.equal(r.dwellSec, 3);
});

test('resolver rejects invalid enums and countdown values back to defaults', () => {
    const r = resolveMeetingDetectionSettings({
        meetingDetectionMode: 'sometimes', meetingDetectionCountdownSec: 7,
        meetingDetectionPromptSurface: 'hologram', meetingDetectionIgnoredApps: 'zoom',
    });
    assert.equal(r.mode, 'ask');
    assert.equal(r.countdownSec, 10);
    assert.equal(r.promptSurface, 'window');
    assert.deepEqual(r.ignoredApps, []);
});

test('resolver caps ignoredApps at 50, dropping the oldest', () => {
    const ids = Array.from({ length: 60 }, (_, i) => `app${i}`);
    const r = resolveMeetingDetectionSettings({ meetingDetectionIgnoredApps: ids });
    assert.equal(r.ignoredApps.length, 50);
    assert.equal(r.ignoredApps[0], 'app10');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs`
Expected: FAIL — `Cannot find module .../settingsResolver.js`.

- [ ] **Step 3: Implement the resolver**

Create `electron/services/meeting-detection/settingsResolver.ts`:

```ts
// Pure resolver: raw optional AppSettings fields → defaulted + clamped config.
// Lives here (not in SettingsManager.ts) so node --test can import it without Electron.
// Defaults follow the repo idiom: `x !== false` = default-true; invalid values fall back.

import type { MeetingDetectionResolvedSettings } from './types';

export interface MeetingDetectionSettingsInput {
    meetingDetectionEnabled?: boolean;
    meetingDetectionMode?: 'off' | 'ask' | 'auto';
    meetingDetectionCountdownSec?: 5 | 10 | 15 | 30;
    meetingDetectionPromptSurface?: 'toast' | 'window';
    meetingDetectionIgnoredApps?: string[];
    meetingDetectionEndGraceSec?: number;
    meetingDetectionMinSessionSec?: number;
    meetingDetectionCooldownMin?: number;
    meetingDetectionDwellSec?: number;
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : dflt;
    return Math.min(hi, Math.max(lo, n));
}

const COUNTDOWN_VALUES: ReadonlyArray<5 | 10 | 15 | 30> = [5, 10, 15, 30];

export function resolveMeetingDetectionSettings(
    s: MeetingDetectionSettingsInput,
): MeetingDetectionResolvedSettings {
    const mode = s.meetingDetectionMode === 'off' || s.meetingDetectionMode === 'auto' ? s.meetingDetectionMode : 'ask';
    const countdownSec = COUNTDOWN_VALUES.includes(s.meetingDetectionCountdownSec as 5 | 10 | 15 | 30)
        ? (s.meetingDetectionCountdownSec as 5 | 10 | 15 | 30) : 10;
    // Default 'window' (decision #4): Windows toast display is unproven under the dynamic
    // AUMID; 'toast' is honored only when explicitly selected.
    const promptSurface = s.meetingDetectionPromptSurface === 'toast' ? 'toast' : 'window';
    const rawIgnored = Array.isArray(s.meetingDetectionIgnoredApps)
        ? s.meetingDetectionIgnoredApps.filter((x): x is string => typeof x === 'string') : [];
    return {
        enabled: s.meetingDetectionEnabled !== false, // default true
        mode,
        countdownSec,
        promptSurface,
        ignoredApps: rawIgnored.slice(-50), // cap 50, remove oldest on overflow (§6.3)
        endGraceSec: clampInt(s.meetingDetectionEndGraceSec, 5, 120, 25),
        minSessionSec: clampInt(s.meetingDetectionMinSessionSec, 0, 600, 120),
        cooldownMin: clampInt(s.meetingDetectionCooldownMin, 1, 120, 10),
        dwellSec: clampInt(s.meetingDetectionDwellSec, 3, 60, 12),
    };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs`
Expected: PASS.

- [ ] **Step 5: Add the AppSettings fields and manager method**

In `electron/services/SettingsManager.ts`, append inside `export interface AppSettings { ... }` (after the last existing field, before the closing brace):

```ts
    // ── Meeting detection (docs/designs/meeting-detection-ui.md §6.3 + §3.7 Advanced) ──
    // Master switch for microphone-based meeting detection. Default: true.
    // Tray "Pause detection" flips this without touching mode or durations.
    meetingDetectionEnabled?: boolean;
    // Behaviour on detection: 'off' | 'ask' (prompt) | 'auto' (countdown then record). Default: 'ask'.
    meetingDetectionMode?: 'off' | 'ask' | 'auto';
    // Countdown length in seconds for auto mode. Default: 10.
    meetingDetectionCountdownSec?: 5 | 10 | 15 | 30;
    // Prompt surface: native toast (v1) or frameless floating window (v2). Default: 'window'
    // (toast display unproven under the dynamic AUMID — plan decision #4).
    meetingDetectionPromptSurface?: 'toast' | 'window';
    // App ids permanently suppressed via "Ignore this app always". Default: [].
    // Capped at 50; remove oldest on overflow.
    meetingDetectionIgnoredApps?: string[];
    // Advanced — ENDING_GRACE length in seconds after the app releases the mic. Default: 25. Clamp 5–120.
    meetingDetectionEndGraceSec?: number;
    // Advanced — minimum session age in seconds before auto-end may engage (mic blips must not
    // end a young meeting). Default: 120. Clamp 0–600.
    meetingDetectionMinSessionSec?: number;
    // Advanced — per-app cooldown after any dismissal, in minutes. Default: 10. Clamp 1–120.
    meetingDetectionCooldownMin?: number;
    // Advanced — detection dwell (debounce) in seconds before a prompt fires. Default: 12. Clamp 3–60.
    meetingDetectionDwellSec?: number;
```

Then add imports at the top of `SettingsManager.ts`:

```ts
import { resolveMeetingDetectionSettings } from './meeting-detection/settingsResolver';
import type { MeetingDetectionResolvedSettings } from './meeting-detection/types';
```

and a resolver method on the class, next to `getBrowserContextSettings()` (~line 261):

```ts
    // ── Meeting detection — resolved settings (single default source) ──
    public getMeetingDetectionSettings(): MeetingDetectionResolvedSettings {
        return resolveMeetingDetectionSettings(this.settings);
    }
```

Run: `npx tsc -p electron/tsconfig.json --noEmit` → exit 0.

- [ ] **Step 6: Update the design doc (keep it authoritative)**

Edit `docs/designs/meeting-detection-ui.md`:

6a. In §6.3, inside the `AppSettings` code block, append after the `meetingDetectionIgnoredApps` field:

```ts
/** Advanced — ENDING_GRACE length in seconds after the app releases the mic. Default: 25. Clamp 5–120. */
meetingDetectionEndGraceSec?: number;
/** Advanced — minimum session age in seconds before auto-end may engage. Default: 120. Clamp 0–600. */
meetingDetectionMinSessionSec?: number;
/** Advanced — per-app cooldown after any dismissal, in minutes. Default: 10. Clamp 1–120. */
meetingDetectionCooldownMin?: number;
/** Advanced — detection dwell (debounce) in seconds before a prompt fires. Default: 12. Clamp 3–60. */
meetingDetectionDwellSec?: number;
```

6b. In §3.7, after row 6 (`Recent detections`), append a new row:

```markdown
7. **Advanced** (collapsed group beneath the rows above; every detector tunable is exposed):
   - Slider `End grace` — seconds before an auto-detected recording stops after the app releases
     the mic. 5–120, default 25.
   - Slider `Minimum session` — seconds a recording must be old before auto-end may engage.
     0–600, default 120.
   - Slider `Dismissal cooldown` — minutes an app's prompts stay muted after a dismissal.
     1–120, default 10.
   - Slider `Detection dwell` — seconds an app must hold the microphone before a prompt fires.
     3–60, default 12.
```

6c. In §6.2, append after the `electronAPI` wrappers list:

```markdown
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
```

6d. In §6.3, replace the `meetingDetectionPromptSurface` doc-comment line (currently `/** Prompt surface: native toast (v1) or frameless floating window (v2). Default: 'toast'. */`) with:

```ts
/** Prompt surface: native toast (v1) or frameless floating window (v2). Default: 'window' —
 *  the §7 pre-ship gate was exercised pre-ship: the runtime AUMID (`com.iago.assistant.${mode}`)
 *  never matches the installer appId, so Windows toast display is unproven (plan decision #4). */
```

(keep the `meetingDetectionPromptSurface?: 'toast' | 'window';` line beneath it unchanged).

6e. In §3.7 row 4 and the §4.6 settings wireframe, change the select option label `"Notification (recommended)"` to `"Notification"` (both occurrences). Rationale: with the default flipped to `'window'` on the toast-AUMID evidence, "recommended" would mislabel the non-default, unproven surface; no other copy changes.

6f. In §3.2, replace the fragment `category title, close "x" at right, title row doubles as drag strip.` with:

```markdown
category title, close "x" at right. Phase 1 limitation: the window is
fixed top-center and NOT draggable — `-webkit-app-region: drag` does not
work under `focusable: false` on Windows 11
(https://github.com/electron/electron/issues/42282).
```

- [ ] **Step 7: Verify and commit**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs && npx tsc -p electron/tsconfig.json --noEmit`
Expected: PASS / exit 0.

```bash
git add electron/services/meeting-detection/settingsResolver.ts electron/services/SettingsManager.ts electron/services/__tests__/MeetingDetectionSupport.test.mjs
git add -f docs/designs/meeting-detection-ui.md
git commit -m "feat(meeting-detection): AppSettings fields + pure settings resolver; document Advanced group in design doc"
```

---

### Task 8: ConsentStore poller adapter + macOS stub

**Files:**
- Create: `electron/services/meeting-detection/consentStorePoller.ts`
- Test: append to `electron/services/__tests__/MeetingDetectionSupport.test.mjs`

**Interfaces:**
- Consumes: `MicUsageProvider`, `UsageSnapshot` from `./types`; `parseRegQueryOutput` from `./consentStoreParser`.
- Produces:
  - `MIC_ROOT` / `WEBCAM_ROOT` string constants
  - `type RegQueryFn = (rootKeyPath: string) => Promise<string>`
  - `class WindowsConsentStorePoller implements MicUsageProvider { constructor(regQuery?: RegQueryFn); scanOnce(): Promise<UsageSnapshot> }`
  - `class StubMicUsageProvider implements MicUsageProvider` (always empty — macOS/linux)
  - `createMicUsageProvider(platform?: NodeJS.Platform): MicUsageProvider`

- [ ] **Step 1: Write the failing tests**

Append to `electron/services/__tests__/MeetingDetectionSupport.test.mjs`:

```js
const { WindowsConsentStorePoller, StubMicUsageProvider, createMicUsageProvider, MIC_ROOT, WEBCAM_ROOT } = await load('consentStorePoller.js');

test('poller queries both mic and webcam roots and assembles a UsageSnapshot', async () => {
    // Pins the 2-root HKCU-only contract — deliberate divergence D1 (see the plan banner).
    const calls = [];
    const fakeRegQuery = async (root) => {
        calls.push(root);
        if (root === MIC_ROOT) {
            return [
                `${MIC_ROOT}\\NonPackaged\\C:#apps#Zoom.exe`,
                '    LastUsedTimeStart    REG_QWORD    0x1dbf1b2a3c4d5e0',
                '    LastUsedTimeStop    REG_QWORD    0x0',
            ].join('\r\n');
        }
        return ''; // webcam: empty / missing key
    };
    const poller = new WindowsConsentStorePoller(fakeRegQuery);
    const snap = await poller.scanOnce();
    assert.deepEqual(calls.sort(), [MIC_ROOT, WEBCAM_ROOT].sort());
    assert.equal(snap.mic.length, 1);
    assert.equal(snap.mic[0].exePath, 'C:\\apps\\Zoom.exe');
    assert.equal(snap.mic[0].inUse, true);
    assert.deepEqual(snap.webcam, []);
});

test('poller survives reg query failures with an empty snapshot', async () => {
    const poller = new WindowsConsentStorePoller(async () => { throw new Error('boom'); });
    assert.deepEqual(await poller.scanOnce(), { mic: [], webcam: [] });
});

test('stub provider returns no detections; factory selects it off-Windows', async () => {
    assert.deepEqual(await new StubMicUsageProvider().scanOnce(), { mic: [], webcam: [] });
    assert.ok(createMicUsageProvider('darwin') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('linux') instanceof StubMicUsageProvider);
    assert.ok(createMicUsageProvider('win32') instanceof WindowsConsentStorePoller);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs`
Expected: FAIL — `Cannot find module .../consentStorePoller.js`.

- [ ] **Step 3: Implement the poller**

Create `electron/services/meeting-detection/consentStorePoller.ts`:

```ts
// MicUsageProvider implementations (research doc §3.1).
//
// Phase 1: 3 s polling by shelling out to `reg.exe query <root> /s` — zero native code, zero
// new dependencies. The exec function is injected for unit tests.
//
// NATIVE WATCHER SEAM: a later phase replaces WindowsConsentStorePoller with a native
// RegNotifyChangeKeyValue watcher (one-shot registration re-armed after every hit;
// watchSubtree=TRUE; REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_CHANGE_NAME |
// REG_NOTIFY_THREAD_AGNOSTIC — mandatory from libuv threadpools; coarse notification, so
// re-enumerate subkeys on wake; keep a 2–5 s safety poll). It implements the same
// MicUsageProvider interface, so neither MeetingDetector.ts nor the core changes.

import { execFile } from 'child_process';
import type { MicUsageProvider, UsageSnapshot } from './types';
import { parseRegQueryOutput } from './consentStoreParser';

// TWO HKCU roots by design — banner divergence D1 (the addenda's 3.1d four-key
// {HKCU,HKLM}x{mic,webcam} read is deliberately not adopted: Phase 1 catalog apps are
// user-session apps recording under HKCU, verified live in reports/validator-V1.md; adding
// the HKLM roots later is a constants-level change behind RegQueryFn).
const CONSENT_STORE = 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore';
export const MIC_ROOT = `${CONSENT_STORE}\\microphone`;
export const WEBCAM_ROOT = `${CONSENT_STORE}\\webcam`;

export type RegQueryFn = (rootKeyPath: string) => Promise<string>;

const defaultRegQuery: RegQueryFn = (rootKeyPath) =>
    new Promise((resolve) => {
        execFile(
            'reg.exe',
            ['query', rootKeyPath, '/s'],
            { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => resolve(err ? '' : String(stdout)),
            // Missing key / access error → '' → no entries. Detection degrades to silence,
            // never to a crash.
        );
    });

export class WindowsConsentStorePoller implements MicUsageProvider {
    constructor(private readonly regQuery: RegQueryFn = defaultRegQuery) {}

    public async scanOnce(): Promise<UsageSnapshot> {
        try {
            const [micOut, camOut] = await Promise.all([
                this.regQuery(MIC_ROOT),
                this.regQuery(WEBCAM_ROOT),
            ]);
            return {
                mic: parseRegQueryOutput(micOut, MIC_ROOT),
                webcam: parseRegQueryOutput(camOut, WEBCAM_ROOT),
            };
        } catch (err) {
            console.warn('[MeetingDetection] ConsentStore scan failed:', err);
            return { mic: [], webcam: [] };
        }
    }
}

// macOS/Linux Phase 1 stub: no detections (design doc §1 — Windows only for now).
export class StubMicUsageProvider implements MicUsageProvider {
    public async scanOnce(): Promise<UsageSnapshot> {
        return { mic: [], webcam: [] };
    }
}

export function createMicUsageProvider(platform: NodeJS.Platform = process.platform): MicUsageProvider {
    return platform === 'win32' ? new WindowsConsentStorePoller() : new StubMicUsageProvider();
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting-detection/consentStorePoller.ts electron/services/__tests__/MeetingDetectionSupport.test.mjs
git commit -m "feat(meeting-detection): reg-query MicUsageProvider with injectable exec and macOS stub"
```

---

### Task 9: Toast copy module + MeetingDetector service + main.ts wiring

**Files:**
- Create: `electron/services/meeting-detection/toastCopy.ts`
- Create: `electron/services/MeetingDetector.ts`
- Modify: `electron/main.ts` (init block after the CalendarManager block at `:8274`; powerMonitor handlers at `:8068-8081`)
- Test: append to `electron/services/__tests__/MeetingDetectionSupport.test.mjs`

**Interfaces:**
- Consumes: everything from Tasks 1–8.
- Produces (used by Tasks 10–15; exact signatures):
  - `toastCopy.ts`: `categoryTitle(category)`, `primaryStartLabel(category)`, `detectionToastSpec(category, appName, coldStart): ToastSpec`, `countdownToastSpec(appName, secondsLeft)`, `graceToastSpec(kind, appName, graceSec)`, `endedToastSpec(appName, durationMs)`, `sleepToastSpec()`, `formatDuration(ms)` where `interface ToastSpec { title: string; body: string; buttons: string[] }`
  - `MeetingDetector` (EventEmitter singleton): `static getInstance(): MeetingDetector`, `static maybeGetInstance(): MeetingDetector | null`, `init(host: MeetingDetectorHost): void`, `respond(payload: { detectionId?: string; appId?: string; action: string }): void`, `getSnapshot(): MeetingDetectionSnapshot`, `getRecentDetections(): RecentDetection[]`, `clearRecentDetections(): void`, `removeIgnoredApp(appId: string): void`, `getSettingsForRenderer(): { settings: MeetingDetectionResolvedSettings; ignoredApps: Array<{ appId: string; appName: string; ignoredAt?: number }> }`, `setSetting(key: string, value: unknown): void`, `handleSuspend(): void`, `handleResume(): void`, `handleStartFailed(reason?: string): void` (a further method, `getTrayMenuItems()`, is added by Task 14 — it does not exist in this task)
  - `interface MeetingDetectorHost { isRecordingActive(): boolean; broadcast(channel: string, ...args: unknown[]): void; updateTrayMenu(): void; getSettings(): MeetingDetectionResolvedSettings; persistSetting(key: string, value: unknown): void }`
  - Service events consumed by `main.ts`: `'start-meeting-requested'` (`{ detectedApp: string }`), `'end-meeting-requested'`, `'open-requested'`, `'show-prompt-window'` (`MeetingPromptPayload`), `'close-prompt-window'`.
  - Broadcast channels emitted: `'meeting-detection:prompt'` (`MeetingPromptPayload`), `'meeting-detection:tick'` (`{ detectionId, secondsLeft }`), `'meeting-detection:grace'` (`{ detectionId, secondsLeft }`), `'meeting-detection:resolved'` (`{ detectionId, outcome }`), `'meeting-detection:changed'` (`MeetingDetectionSnapshot`), `'meeting-detection:settings-changed'` (`getSettingsForRenderer()` shape).

- [ ] **Step 1: Write the failing toast-copy tests (exact design-doc strings)**

Append to `electron/services/__tests__/MeetingDetectionSupport.test.mjs`:

```js
const {
    detectionToastSpec, countdownToastSpec, graceToastSpec, endedToastSpec, sleepToastSpec, formatDuration,
} = await load('toastCopy.js');

test('T1–T3 detection toasts: category titles, body, exact buttons', () => {
    assert.deepEqual(detectionToastSpec('meeting', 'Zoom', false), {
        title: 'Meeting detected', body: 'Zoom is using your microphone.',
        buttons: ['Start meeting', 'Not a meeting'],
    });
    assert.deepEqual(detectionToastSpec('call', 'Discord', false), {
        title: 'Call detected', body: 'Discord is using your microphone.',
        buttons: ['Start recording', 'Not a meeting'],
    });
    assert.deepEqual(detectionToastSpec('huddle', 'Slack', false), {
        title: 'Huddle detected', body: 'Slack is using your microphone.',
        buttons: ['Start recording', 'Not a meeting'],
    });
});

test('T4 cold start switches to the "already" body', () => {
    assert.equal(detectionToastSpec('meeting', 'Zoom', true).body, 'Zoom is already using your microphone.');
});

test('T5 countdown toast', () => {
    assert.deepEqual(countdownToastSpec('Zoom', 10), {
        title: 'Meeting starting',
        body: 'Zoom is using your microphone. Recording starts in 10 s.',
        buttons: ['Start now', 'Cancel'],
    });
});

test('T6/T7 grace toasts', () => {
    assert.deepEqual(graceToastSpec('mic-released', 'Zoom', 25), {
        title: 'Meeting ended',
        body: 'Zoom released the microphone. Recording stops in 25 s.',
        buttons: ['Keep recording', 'End now'],
    });
    assert.deepEqual(graceToastSpec('silence', 'Zoom', 25), {
        title: 'Meeting quiet',
        body: 'No speech for 15 minutes. Recording stops in 25 s.',
        buttons: ['Keep recording', 'End now'],
    });
});

test('T8/T9 finalize toasts', () => {
    assert.deepEqual(endedToastSpec('Zoom', 47 * 60 * 1000), {
        title: 'Meeting ended', body: '47 min · Zoom · auto-detected.', buttons: ['Open summary'],
    });
    assert.deepEqual(sleepToastSpec(), {
        title: 'Meeting ended', body: 'Iago suspended with your system. Recording saved.', buttons: ['Open summary'],
    });
});

test('formatDuration rounds to whole minutes with a 1 min floor', () => {
    assert.equal(formatDuration(30_000), '1 min');
    assert.equal(formatDuration(125 * 60 * 1000), '125 min');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs`
Expected: FAIL — `Cannot find module .../toastCopy.js`.

- [ ] **Step 3: Implement the toast copy module**

Create `electron/services/meeting-detection/toastCopy.ts`:

```ts
// Exact toast copy T1–T9 (design doc §3.1 — verbatim; copy rules: sentence case, periods in
// bodies, no exclamation marks, no emoji). Pure module so the strings are unit-verifiable.

import type { MeetingAppCategory } from './types';

export interface ToastSpec {
    title: string;
    body: string;
    buttons: string[];
}

export function categoryTitle(category: MeetingAppCategory): string {
    if (category === 'call') return 'Call detected';
    if (category === 'huddle') return 'Huddle detected';
    return 'Meeting detected';
}

export function primaryStartLabel(category: MeetingAppCategory): string {
    return category === 'meeting' ? 'Start meeting' : 'Start recording';
}

// T1–T4
export function detectionToastSpec(category: MeetingAppCategory, appName: string, coldStart: boolean): ToastSpec {
    return {
        title: categoryTitle(category),
        body: coldStart
            ? `${appName} is already using your microphone.`
            : `${appName} is using your microphone.`,
        buttons: [primaryStartLabel(category), 'Not a meeting'],
    };
}

// T5 — static text; native toasts cannot live-update (§2b.1).
export function countdownToastSpec(appName: string, secondsLeft: number): ToastSpec {
    return {
        title: 'Meeting starting',
        body: `${appName} is using your microphone. Recording starts in ${secondsLeft} s.`,
        buttons: ['Start now', 'Cancel'],
    };
}

// T6/T7
export function graceToastSpec(kind: 'mic-released' | 'silence', appName: string, graceSec: number): ToastSpec {
    if (kind === 'silence') {
        return {
            title: 'Meeting quiet',
            body: `No speech for 15 minutes. Recording stops in ${graceSec} s.`,
            buttons: ['Keep recording', 'End now'],
        };
    }
    return {
        title: 'Meeting ended',
        body: `${appName} released the microphone. Recording stops in ${graceSec} s.`,
        buttons: ['Keep recording', 'End now'],
    };
}

export function formatDuration(ms: number): string {
    return `${Math.max(1, Math.round(ms / 60000))} min`;
}

// T8
export function endedToastSpec(appName: string, durationMs: number): ToastSpec {
    return {
        title: 'Meeting ended',
        body: `${formatDuration(durationMs)} · ${appName} · auto-detected.`,
        buttons: ['Open summary'],
    };
}

// T9
export function sleepToastSpec(): ToastSpec {
    return {
        title: 'Meeting ended',
        body: 'Iago suspended with your system. Recording saved.',
        buttons: ['Open summary'],
    };
}
```

Run: `npm run build:electron && node --test electron/services/__tests__/MeetingDetectionSupport.test.mjs` → PASS.

- [ ] **Step 4: Implement the MeetingDetector service**

Create `electron/services/MeetingDetector.ts`:

```ts
// MeetingDetector — EventEmitter singleton hosting the pure detector core.
// (docs/research/meeting-detection.md §8: "Do not add logic to main.ts beyond wiring";
// detection logic lives in meeting-detection/meetingDetectorCore.ts and is unit-tested there.)
//
// Responsibilities (thin adapter only):
// - 3 s ConsentStore poll loop + cold-start scan → 'poll' events into the core
// - real setTimeout handles for the core's arm-timer/cancel-timer intents
// - prompt surface selection: the resolved config's promptSurface defaults to 'window'
//   (decision #4 — Windows toast display is unproven under the dynamic AUMID); 'toast' fires
//   native toasts only when the user explicitly selects it. T6–T9 informational toasts stay
//   best-effort native toasts regardless of the prompt surface.
// - native toasts (CalendarManager showNotification pattern: lazy require, sound: true,
//   actions render on macOS only — the launcher banner/tray/v2 window carry Windows buttons)
// - in-memory detections ledger (last 50 kept, 20 served) and ignored-at timestamps
// - meeting-detection:* broadcasts + tray refresh after every dispatch
// - settings integration through the injected host (no SettingsManager import here, so the
//   module stays loadable outside Electron)

import { EventEmitter } from 'events';
import type {
    MeetingDetectionResolvedSettings, MeetingDetectionSnapshot, MeetingPromptPayload,
    MicUsageProvider, PromptAction, RecentDetection,
} from './meeting-detection/types';
import {
    buildSnapshot, createInitialState, reduceDetector,
    type DetectorAction, type DetectorEvent, type DetectorState, type TimerId,
} from './meeting-detection/meetingDetectorCore';
import { classifyEntry, eligibleCandidates } from './meeting-detection/appCatalog';
import { createMicUsageProvider } from './meeting-detection/consentStorePoller';
import {
    countdownToastSpec, detectionToastSpec, endedToastSpec, graceToastSpec, sleepToastSpec,
    type ToastSpec,
} from './meeting-detection/toastCopy';

const POLL_INTERVAL_MS = 3000;
const LEDGER_MAX = 50;
const LEDGER_SERVED = 20;

const PROMPT_ACTIONS: PromptAction[] = [
    'start', 'not-a-meeting', 'ignore-always', 'cancel-auto', 'start-now',
    'keep-recording', 'end-now', 'undo-cooldown',
];

// Renderer-facing settings key → AppSettings key (setSetting whitelist).
const SETTING_KEYS: Record<string, string> = {
    enabled: 'meetingDetectionEnabled',
    mode: 'meetingDetectionMode',
    countdownSec: 'meetingDetectionCountdownSec',
    promptSurface: 'meetingDetectionPromptSurface',
    endGraceSec: 'meetingDetectionEndGraceSec',
    minSessionSec: 'meetingDetectionMinSessionSec',
    cooldownMin: 'meetingDetectionCooldownMin',
    dwellSec: 'meetingDetectionDwellSec',
};

export interface MeetingDetectorHost {
    isRecordingActive(): boolean;
    broadcast(channel: string, ...args: unknown[]): void;
    updateTrayMenu(): void;
    getSettings(): MeetingDetectionResolvedSettings;
    persistSetting(key: string, value: unknown): void;
}

export class MeetingDetector extends EventEmitter {
    private static instance: MeetingDetector | null = null;

    private host: MeetingDetectorHost | null = null;
    private provider: MicUsageProvider;
    private state: DetectorState | null = null;
    private timers = new Map<TimerId, NodeJS.Timeout>();
    private pollTimer: NodeJS.Timeout | null = null;
    private ledger: RecentDetection[] = [];
    private ignoredAt = new Map<string, number>();
    private loggedUnknownExes = new Set<string>();
    private activeToast: { detectionId: string | null; close: () => void } | null = null;
    private lastCountdownSecondsLeft: number | null = null;
    private suspended = false;
    // Set on system resume: the next poll is a baseline scan (stale-Start zombie guard +
    // cold-start copy) because onResume re-baselined `holding` (banner divergence D2).
    private resumeRebaselinePending = false;

    private constructor() {
        super();
        this.provider = createMicUsageProvider();
    }

    public static getInstance(): MeetingDetector {
        if (!MeetingDetector.instance) MeetingDetector.instance = new MeetingDetector();
        return MeetingDetector.instance;
    }

    public static maybeGetInstance(): MeetingDetector | null {
        return MeetingDetector.instance;
    }

    public init(host: MeetingDetectorHost): void {
        this.host = host;
        this.state = createInitialState(host.getSettings());
        // Cold-start scan (§2e) before normal polling begins.
        void this.scanAndDispatch(true).finally(() => this.startPolling());
    }

    // ── polling ─────────────────────────────────────────────────────────────

    private startPolling(): void {
        if (this.pollTimer || !this.state) return;
        if (!this.state.config.enabled) return;
        this.pollTimer = setInterval(() => { void this.scanAndDispatch(false); }, POLL_INTERVAL_MS);
    }

    private stopPolling(): void {
        if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    }

    private async scanAndDispatch(coldStart: boolean): Promise<void> {
        if (!this.state || this.suspended) return;
        // Baseline scans — boot cold start and the first poll after resume — apply the
        // stale-Start zombie guard (Task 2) and flag coldStart for the T4 "already" copy.
        const baseline = coldStart || this.resumeRebaselinePending;
        this.resumeRebaselinePending = false;
        const snap = await this.provider.scanOnce();
        // Q12 divergence (plan decision #3): unknown mic holders are debug-logged, never prompted.
        for (const e of snap.mic) {
            if (!e.inUse) continue;
            const c = classifyEntry(e);
            if (c.kind === 'unknown' && c.exeName && !this.loggedUnknownExes.has(c.exeName)) {
                this.loggedUnknownExes.add(c.exeName);
                console.log('[MeetingDetector] unknown process holding the microphone:', c.exeName);
            }
        }
        const nowMs = Date.now();
        this.dispatch({
            type: 'poll', nowMs,
            candidates: eligibleCandidates(snap, baseline ? { nowMs } : undefined),
            coldStart: baseline,
        });
    }

    // ── core dispatch + effects ─────────────────────────────────────────────

    private dispatch(event: DetectorEvent): void {
        if (!this.state || !this.host) return;
        // Pull-based recording sync: startMeeting has no re-entrancy guard, so the core must
        // always know whether ANY recording is active before poll/tick decisions. While an
        // optimistic own start is UNCONFIRMED (A10/V6), an observed active===true is forwarded
        // even though state.recordingActive is already (optimistically) true — that
        // observation IS the start confirmation; an observed false during the drain window is
        // forwarded too and deliberately ignored by the core (never an external stop).
        if (event.type === 'poll' || event.type === 'timer-fired') {
            const active = this.host.isRecordingActive();
            const awaitingConfirm = active && !!this.state.session
                && this.state.ownRecording && !this.state.session.confirmed;
            if (active !== this.state.recordingActive || awaitingConfirm) {
                this.applyReduction({ type: 'recording-changed', nowMs: event.nowMs, active });
            }
        }
        this.applyReduction(event);
    }

    private applyReduction(event: DetectorEvent): void {
        if (!this.state || !this.host) return;
        const preSessionId = this.state.session?.detectionId ?? null;
        const { state, actions } = reduceDetector(this.state, event);
        this.state = state;
        let pendingResolvedId: string | null = null;
        for (const a of actions) this.applyAction(a, preSessionId, (id) => { pendingResolvedId = id; }, () => pendingResolvedId, () => { pendingResolvedId = null; });
        this.host.broadcast('meeting-detection:changed', this.getSnapshot());
        this.host.updateTrayMenu();
    }

    private applyAction(
        a: DetectorAction,
        preSessionId: string | null,
        setResolved: (id: string) => void,
        getResolved: () => string | null,
        clearResolved: () => void,
    ): void {
        const host = this.host!;
        switch (a.type) {
            case 'arm-timer': {
                const existing = this.timers.get(a.id);
                if (existing) clearTimeout(existing);
                this.timers.set(a.id, setTimeout(() => {
                    this.timers.delete(a.id);
                    this.dispatch({ type: 'timer-fired', nowMs: Date.now(), timerId: a.id });
                }, a.delayMs));
                return;
            }
            case 'cancel-timer': {
                const t = this.timers.get(a.id);
                if (t) { clearTimeout(t); this.timers.delete(a.id); }
                return;
            }
            case 'show-prompt': {
                this.lastCountdownSecondsLeft = a.payload.countdownSeconds ?? null;
                if (this.state!.config.promptSurface === 'window') {
                    this.emit('show-prompt-window', a.payload);
                } else {
                    this.showPromptToast(a.payload);
                }
                host.broadcast('meeting-detection:prompt', a.payload);
                return;
            }
            case 'close-prompt': {
                this.closeActiveToast();
                this.emit('close-prompt-window');
                this.lastCountdownSecondsLeft = null;
                setResolved(a.detectionId);
                return;
            }
            case 'countdown-tick': {
                this.lastCountdownSecondsLeft = a.secondsLeft;
                host.broadcast('meeting-detection:tick', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                host.updateTrayMenu(); // §3.3 item 3 shows the live count
                return;
            }
            case 'start-recording': {
                if (host.isRecordingActive()) {
                    // §2f strict no-op: a manual/calendar recording won the race. Reachable
                    // because dispatch() only pull-syncs on poll/timer-fired — a user-response
                    // 'start' can arrive while state.recordingActive is stale (≤3 s window).
                    // Dropping the start is NOT enough: the core just armed an optimistic
                    // (unconfirmed) session, and the next poll's awaitingConfirm sync would
                    // CONFIRM it against the user's recording — grace could then endMeeting()
                    // a recording we never started. Feed back the same rollback as a
                    // startMeeting rejection. queueMicrotask: applyAction runs inside
                    // applyReduction's action loop — never dispatch re-entrantly — and the
                    // microtask drains before any timer/poll can observe the stale session.
                    console.warn('[MeetingDetector] start suppressed — a recording is already active.');
                    queueMicrotask(() => this.handleStartFailed('recording-already-active'));
                    return;
                }
                this.emit('start-meeting-requested', { detectedApp: a.appName });
                return;
            }
            case 'end-recording': {
                this.emit('end-meeting-requested');
                return;
            }
            case 'grace-started': {
                this.closeActiveToast();
                this.showGraceToast(a.kind, a.appName, a.secondsLeft, a.detectionId);
                host.broadcast('meeting-detection:grace', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                return;
            }
            case 'grace-tick': {
                host.broadcast('meeting-detection:grace', { detectionId: a.detectionId, secondsLeft: a.secondsLeft });
                return;
            }
            case 'grace-cancelled': {
                this.closeActiveToast();
                return;
            }
            case 'show-toast': {
                const spec = a.toast === 'T9' ? sleepToastSpec() : endedToastSpec(a.appName, a.durationMs ?? 0);
                this.showNotification(spec, {
                    onAction: () => this.emit('open-requested'),
                    onClick: () => this.emit('open-requested'),
                });
                return;
            }
            case 'record-outcome': {
                this.ledger.unshift({ at: a.at, appId: a.appId, appName: a.appName, outcome: a.outcome });
                if (this.ledger.length > LEDGER_MAX) this.ledger.length = LEDGER_MAX;
                const resolvedId = getResolved();
                if (resolvedId) {
                    host.broadcast('meeting-detection:resolved', { detectionId: resolvedId, outcome: a.outcome });
                    clearResolved();
                } else if ((a.outcome === 'ended' || a.outcome === 'kept-recording') && preSessionId) {
                    host.broadcast('meeting-detection:resolved', { detectionId: preSessionId, outcome: a.outcome });
                }
                return;
            }
            case 'ignore-app': {
                const current = this.state!.config.ignoredApps.filter((id) => id !== a.appId);
                const next = [...current, a.appId].slice(-50);
                this.ignoredAt.set(a.appId, Date.now());
                host.persistSetting('meetingDetectionIgnoredApps', next);
                this.refreshConfig();
                return;
            }
        }
    }

    // ── toasts (CalendarManager.showNotification pattern) ──────────────────

    private showNotification(spec: ToastSpec, handlers: { onAction?: (index: number) => void; onClick?: () => void }): { close: () => void } {
        try {
            const { Notification } = require('electron');
            const notif = new Notification({
                title: spec.title,
                body: spec.body,
                actions: spec.buttons.map((text: string) => ({ type: 'button' as const, text })),
                sound: true,
            });
            notif.on('action', (_event: unknown, index: number) => handlers.onAction?.(index));
            notif.on('click', () => handlers.onClick?.());
            notif.show();
            return { close: () => { try { notif.close(); } catch { /* already gone */ } } };
        } catch (err) {
            console.warn('[MeetingDetector] Notification unavailable:', err);
            return { close: () => {} };
        }
    }

    private showPromptToast(payload: MeetingPromptPayload): void {
        this.closeActiveToast();
        const spec = payload.mode === 'auto'
            ? countdownToastSpec(payload.appName, payload.countdownSeconds ?? 10)
            : detectionToastSpec(payload.category, payload.appName, payload.coldStart === true);
        const primary: PromptAction = payload.mode === 'auto' ? 'start-now' : 'start';
        const secondary: PromptAction = payload.mode === 'auto' ? 'cancel-auto' : 'not-a-meeting';
        const handle = this.showNotification(spec, {
            onAction: (index) => this.respond({ detectionId: payload.detectionId, action: index === 0 ? primary : secondary }),
            // Toast body click (§2a.4): open the launcher; the decision stays pending.
            onClick: () => this.emit('open-requested'),
        });
        this.activeToast = { detectionId: payload.detectionId, close: handle.close };
    }

    private showGraceToast(kind: 'mic-released' | 'silence', appName: string, graceSec: number, detectionId: string): void {
        const spec = graceToastSpec(kind, appName, graceSec);
        const handle = this.showNotification(spec, {
            onAction: (index) => this.respond({ detectionId, action: index === 0 ? 'keep-recording' : 'end-now' }),
            onClick: () => this.emit('open-requested'),
        });
        this.activeToast = { detectionId, close: handle.close };
    }

    private closeActiveToast(): void {
        this.activeToast?.close();
        this.activeToast = null;
    }

    // ── public API (IPC + tray + power) ─────────────────────────────────────

    public respond(payload: { detectionId?: string; appId?: string; action: string }): void {
        const action = PROMPT_ACTIONS.find((a) => a === payload.action);
        if (!action) throw new Error(`[MeetingDetector] invalid action: ${payload.action}`);
        this.dispatch({
            type: 'user-response', nowMs: Date.now(), action,
            detectionId: payload.detectionId, appId: payload.appId,
        });
    }

    public getSnapshot(): MeetingDetectionSnapshot {
        return this.state ? buildSnapshot(this.state) : { detectorState: 'idle', cooldowns: [] };
    }

    public getRecentDetections(): RecentDetection[] {
        return this.ledger.slice(0, LEDGER_SERVED);
    }

    public clearRecentDetections(): void {
        this.ledger = [];
        this.host?.broadcast('meeting-detection:settings-changed', this.getSettingsForRenderer());
    }

    public removeIgnoredApp(appId: string): void {
        const next = (this.state?.config.ignoredApps ?? []).filter((id) => id !== appId);
        this.host?.persistSetting('meetingDetectionIgnoredApps', next);
        this.ignoredAt.delete(appId);
        // §2d.5: removal re-enables prompting immediately; any active cooldown is cleared.
        this.dispatch({ type: 'user-response', nowMs: Date.now(), action: 'undo-cooldown', appId });
        this.refreshConfig();
    }

    public getSettingsForRenderer(): {
        settings: MeetingDetectionResolvedSettings;
        ignoredApps: Array<{ appId: string; appName: string; ignoredAt?: number }>;
    } {
        const settings = this.host ? this.host.getSettings() : (this.state?.config as MeetingDetectionResolvedSettings);
        const nameOf = (appId: string): string => {
            const row = this.ledger.find((l) => l.appId === appId);
            if (row) return row.appName;
            return appId.charAt(0).toUpperCase() + appId.slice(1);
        };
        return {
            settings,
            ignoredApps: settings.ignoredApps.map((appId) => ({
                appId, appName: nameOf(appId), ignoredAt: this.ignoredAt.get(appId),
            })),
        };
    }

    public setSetting(key: string, value: unknown): void {
        const settingsKey = SETTING_KEYS[key];
        if (!settingsKey) throw new Error(`[MeetingDetector] unknown setting: ${key}`);
        this.host?.persistSetting(settingsKey, value);
        this.refreshConfig();
    }

    public refreshConfig(): void {
        if (!this.host || !this.state) return;
        const config = this.host.getSettings();
        this.applyReduction({ type: 'config-changed', nowMs: Date.now(), config });
        if (config.enabled && !this.suspended) this.startPolling(); else this.stopPolling();
        this.host.broadcast('meeting-detection:settings-changed', this.getSettingsForRenderer());
        this.host.updateTrayMenu();
    }

    public handleSuspend(): void {
        this.suspended = true;
        this.stopPolling();
        this.dispatch({ type: 'system-suspend', nowMs: Date.now() });
    }

    public handleResume(): void {
        this.suspended = false;
        this.dispatch({ type: 'system-resume', nowMs: Date.now() }); // onResume re-baselines `holding`
        this.resumeRebaselinePending = true; // next poll = baseline scan (zombie guard + coldStart copy)
        if (this.state?.config.enabled) this.startPolling();
    }

    // A10/V6: main wiring calls this from startMeeting's .catch — rolls the optimistic
    // session back (ledger 'start-failed', no cooldown).
    public handleStartFailed(reason?: string): void {
        this.dispatch({ type: 'start-failed', nowMs: Date.now(), reason });
    }
}
```

Run: `npx tsc -p electron/tsconfig.json --noEmit` → exit 0.

- [ ] **Step 5: Wire the service in main.ts**

5a. In `electron/main.ts`, immediately AFTER the CalendarManager init block's closing `}` (after the `catch` at ~`:8274`, before the `recoverUnprocessedMeetings()` call), insert:

```ts
  // Initialize MeetingDetector (docs/designs/meeting-detection-ui.md).
  // main.ts does wiring only — all detection logic lives in services/meeting-detection/.
  try {
    const { MeetingDetector } = require('./services/MeetingDetector');
    const { SettingsManager } = require('./services/SettingsManager');
    const detector = MeetingDetector.getInstance();

    detector.on('start-meeting-requested', (info: any) => {
      // startMeeting has NO re-entrancy guard (main.ts:5897) — the strict no-op rule for
      // detection during an active recording is enforced here AND in the detector core.
      if (appState.getIsMeetingActive()) {
        // Roll the core's optimistic session back exactly like the .catch below — otherwise
        // the next poll's awaitingConfirm sync confirms the user's manual/calendar recording
        // as detector-owned, and grace may later endMeeting() it (§2f violation).
        // queueMicrotask: this listener fires synchronously from inside the detector's own
        // action loop — never dispatch back into it re-entrantly.
        console.warn('[Main] meeting-detection start ignored — a recording is already active.');
        queueMicrotask(() => detector.handleStartFailed('recording-already-active'));
        return;
      }
      console.log('[Main] Start meeting requested by meeting detection:', info?.detectedApp);
      // NOT fire-and-forget (A10/V6): startMeeting can reject (e.g. code
      // 'mic-permission-denied', main.ts:5835-5848) — feed the failure back so the core
      // rolls its optimistic session back instead of leaving ghost state + an unhandled
      // rejection.
      appState.startMeeting({ source: 'auto-detected', detectedApp: info?.detectedApp })
        .catch((err: any) => {
          console.error('[Main] meeting-detection startMeeting failed:', err);
          detector.handleStartFailed(err?.code ?? err?.message);
        });
    });

    detector.on('end-meeting-requested', () => {
      appState.endMeeting().catch((err: any) =>
        console.error('[Main] meeting-detection endMeeting failed:', err));
    });

    detector.on('open-requested', () => {
      appState.centerAndShowWindow();
    });

    detector.init({
      isRecordingActive: () => appState.getIsMeetingActive(),
      broadcast: (channel: string, ...args: any[]) => appState.broadcast(channel, ...args),
      updateTrayMenu: () => appState.updateTrayMenu(),
      getSettings: () => SettingsManager.getInstance().getMeetingDetectionSettings(),
      persistSetting: (key: string, value: any) => SettingsManager.getInstance().set(key as any, value),
    });

    console.log('[Main] MeetingDetector initialized');
  } catch (e) {
    console.error('[Main] Failed to initialize MeetingDetector:', e);
  }
```

5b. In the powerMonitor block (`main.ts:8068-8081`), extend BOTH handlers. The `suspend` handler (currently log-only) becomes:

```ts
    powerMonitor.on('suspend', () => {
      console.log('[Main] powerMonitor: system suspending. Captures will be recreated on resume if a meeting is active.');
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        MeetingDetector.maybeGetInstance()?.handleSuspend();
      } catch (err) {
        console.warn('[Main] meeting-detection suspend hook failed:', err);
      }
    });
```

and inside the existing `resume` handler, after the `restartCapturesAfterResume()` call, add:

```ts
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        MeetingDetector.maybeGetInstance()?.handleResume();
      } catch (err) {
        console.warn('[Main] meeting-detection resume hook failed:', err);
      }
```

- [ ] **Step 6: Verify and commit**

Run: `npx tsc -p electron/tsconfig.json --noEmit && npm run build:electron && node --test electron/services/__tests__/MeetingDetectorCore.test.mjs electron/services/__tests__/MeetingDetectionSupport.test.mjs electron/services/__tests__/MeetingDetectionCatalog.test.mjs`
Expected: typecheck exit 0; the plan's suites pass (the detector is inert until a Windows machine runs it — nothing here executes in tests). Bare full-suite `npm test` is not a usable gate on this machine (Global Constraints: pre-existing baseline failures + full-suite hang).

```bash
git add electron/services/meeting-detection/toastCopy.ts electron/services/MeetingDetector.ts electron/main.ts electron/services/__tests__/MeetingDetectionSupport.test.mjs
git commit -m "feat(meeting-detection): MeetingDetector service with exact T1-T9 toast copy; wire into main init + powerMonitor"
```

---

### Task 10: IPC handlers + preload wrappers + renderer types

**Files:**
- Modify: `electron/ipcHandlers.ts` (new banner block after the `Meeting Lifecycle Handlers` group, i.e. after the `safeHandle('delete-meeting', ...)` registration)
- Modify: `electron/preload.ts` (local `ElectronAPI` interface + object literal, adjacent to the `// Meeting Lifecycle` block at `:1485`)
- Modify: `src/types/electron.d.ts`

**Interfaces:**
- Consumes: `MeetingDetector` public API (Task 9).
- Produces: the 7 invoke channels + 6 subscription wrappers used by every renderer task (11–15). Exact wrapper names: `respondToMeetingDetection`, `getMeetingDetectionState`, `getMeetingDetectionRecent`, `clearMeetingDetectionRecent`, `removeIgnoredMeetingApp`, `getMeetingDetectionSettings`, `setMeetingDetectionSetting`, `onMeetingDetectionPrompt`, `onMeetingDetectionTick`, `onMeetingDetectionGrace`, `onMeetingDetectionResolved`, `onMeetingDetectionChanged`, `onMeetingDetectionSettingsChanged`.

- [ ] **Step 1: Register the IPC handlers**

In `electron/ipcHandlers.ts`, after the Meeting Lifecycle group, add:

```ts
  // ==========================================
  // Meeting Detection Handlers
  // ==========================================
  {
    const getDetector = () => {
      const { MeetingDetector } = require('./services/MeetingDetector');
      return MeetingDetector.getInstance();
    };

    safeHandle('meeting-detection:respond', async (_event, payload: { detectionId?: string; appId?: string; action: string }) => {
      try {
        getDetector().respond(payload);
        return { success: true };
      } catch (error: any) {
        console.error('meeting-detection:respond failed:', error);
        return { success: false, error: error?.message };
      }
    });

    safeHandle('meeting-detection:get-state', async () => getDetector().getSnapshot());

    safeHandle('meeting-detection:get-recent', async () => getDetector().getRecentDetections());

    safeHandle('meeting-detection:clear-recent', async () => {
      try {
        getDetector().clearRecentDetections();
        return { success: true };
      } catch (error: any) {
        return { success: false, error: error?.message };
      }
    });

    safeHandle('meeting-detection:remove-ignored', async (_event, payload: { appId: string }) => {
      try {
        getDetector().removeIgnoredApp(payload.appId);
        return { success: true };
      } catch (error: any) {
        return { success: false, error: error?.message };
      }
    });

    safeHandle('meeting-detection:get-settings', async () => getDetector().getSettingsForRenderer());

    safeHandle('meeting-detection:set-setting', async (_event, payload: { key: string; value: unknown }) => {
      try {
        getDetector().setSetting(payload.key, payload.value);
        return { success: true };
      } catch (error: any) {
        return { success: false, error: error?.message };
      }
    });
  }
```

- [ ] **Step 2: Add the preload wrappers**

In `electron/preload.ts`, add to the object literal, directly after the `// Meeting Lifecycle` block:

```ts
  // Meeting Detection (docs/designs/meeting-detection-ui.md §6.2)
  respondToMeetingDetection: (payload: { detectionId?: string; appId?: string; action: string }) =>
    ipcRenderer.invoke('meeting-detection:respond', payload),
  getMeetingDetectionState: () => ipcRenderer.invoke('meeting-detection:get-state'),
  getMeetingDetectionRecent: () => ipcRenderer.invoke('meeting-detection:get-recent'),
  clearMeetingDetectionRecent: () => ipcRenderer.invoke('meeting-detection:clear-recent'),
  removeIgnoredMeetingApp: (appId: string) =>
    ipcRenderer.invoke('meeting-detection:remove-ignored', { appId }),
  getMeetingDetectionSettings: () => ipcRenderer.invoke('meeting-detection:get-settings'),
  setMeetingDetectionSetting: (key: string, value: unknown) =>
    ipcRenderer.invoke('meeting-detection:set-setting', { key, value }),
  onMeetingDetectionPrompt: (callback: (payload: any) => void) => {
    const subscription = (_: any, payload: any) => callback(payload);
    ipcRenderer.on('meeting-detection:prompt', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:prompt', subscription);
    };
  },
  onMeetingDetectionTick: (callback: (data: { detectionId: string; secondsLeft: number }) => void) => {
    const subscription = (_: any, data: { detectionId: string; secondsLeft: number }) => callback(data);
    ipcRenderer.on('meeting-detection:tick', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:tick', subscription);
    };
  },
  onMeetingDetectionGrace: (callback: (data: { detectionId: string; secondsLeft: number }) => void) => {
    const subscription = (_: any, data: { detectionId: string; secondsLeft: number }) => callback(data);
    ipcRenderer.on('meeting-detection:grace', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:grace', subscription);
    };
  },
  onMeetingDetectionResolved: (callback: (data: { detectionId: string; outcome: string }) => void) => {
    const subscription = (_: any, data: { detectionId: string; outcome: string }) => callback(data);
    ipcRenderer.on('meeting-detection:resolved', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:resolved', subscription);
    };
  },
  onMeetingDetectionChanged: (callback: (snapshot: any) => void) => {
    const subscription = (_: any, snapshot: any) => callback(snapshot);
    ipcRenderer.on('meeting-detection:changed', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:changed', subscription);
    };
  },
  onMeetingDetectionSettingsChanged: (callback: (data: any) => void) => {
    const subscription = (_: any, data: any) => callback(data);
    ipcRenderer.on('meeting-detection:settings-changed', subscription);
    return () => {
      ipcRenderer.removeListener('meeting-detection:settings-changed', subscription);
    };
  },
```

And mirror the same 13 names in the preload file's local `interface ElectronAPI` block (top of file), typed as in the d.ts below but with semicolons.

- [ ] **Step 3: Add the renderer-side types**

In `src/types/electron.d.ts`, add the structural payload types above `export interface ElectronAPI` (the renderer never imports from `electron/*` — deliberate duplication, see the file's header comment):

```ts
// Meeting detection — mirrors electron/services/meeting-detection/types.ts (structural copy;
// the renderer never imports from electron/*).
export type MeetingAppCategory = 'meeting' | 'call' | 'huddle'
export type MeetingDetectionOutcome =
  | 'recorded' | 'declined' | 'expired' | 'cancelled'
  | 'suppressed-cooldown' | 'suppressed-ignored' | 'suppressed-recording'
  | 'kept-recording' | 'ended' | 'start-failed'
export type MeetingPromptAction =
  | 'start' | 'not-a-meeting' | 'ignore-always' | 'cancel-auto'
  | 'start-now' | 'keep-recording' | 'end-now' | 'undo-cooldown'
export interface MeetingPromptPayload {
  detectionId: string
  appId: string
  appName: string
  category: MeetingAppCategory
  mode: 'ask' | 'auto'
  countdownSeconds?: number
  coldStart?: boolean
}
export interface MeetingDetectionSnapshot {
  detectorState: 'idle' | 'evaluating' | 'prompting' | 'countdown' | 'recording-auto' | 'ending-grace'
  activePrompt?: MeetingPromptPayload
  cooldowns: Array<{ appId: string; appName: string; until: number }>
  session?: { detectionId: string; appId: string; appName: string; kept: boolean }
}
export interface MeetingRecentDetection {
  at: number
  appId: string
  appName: string
  outcome: MeetingDetectionOutcome
}
export interface MeetingDetectionSettingsPayload {
  settings: {
    enabled: boolean
    mode: 'off' | 'ask' | 'auto'
    countdownSec: 5 | 10 | 15 | 30
    promptSurface: 'toast' | 'window'
    ignoredApps: string[]
    endGraceSec: number
    minSessionSec: number
    cooldownMin: number
    dwellSec: number
  }
  ignoredApps: Array<{ appId: string; appName: string; ignoredAt?: number }>
}
```

and inside `ElectronAPI` (grouped with a `// Meeting Detection` comment, no semicolons):

```ts
  // Meeting Detection
  respondToMeetingDetection: (payload: { detectionId?: string; appId?: string; action: MeetingPromptAction }) => Promise<{ success: boolean; error?: string }>
  getMeetingDetectionState: () => Promise<MeetingDetectionSnapshot>
  getMeetingDetectionRecent: () => Promise<MeetingRecentDetection[]>
  clearMeetingDetectionRecent: () => Promise<{ success: boolean; error?: string }>
  removeIgnoredMeetingApp: (appId: string) => Promise<{ success: boolean; error?: string }>
  getMeetingDetectionSettings: () => Promise<MeetingDetectionSettingsPayload>
  setMeetingDetectionSetting: (key: string, value: unknown) => Promise<{ success: boolean; error?: string }>
  onMeetingDetectionPrompt: (callback: (payload: MeetingPromptPayload) => void) => () => void
  onMeetingDetectionTick: (callback: (data: { detectionId: string; secondsLeft: number }) => void) => () => void
  onMeetingDetectionGrace: (callback: (data: { detectionId: string; secondsLeft: number }) => void) => () => void
  onMeetingDetectionResolved: (callback: (data: { detectionId: string; outcome: MeetingDetectionOutcome }) => void) => () => void
  onMeetingDetectionChanged: (callback: (snapshot: MeetingDetectionSnapshot) => void) => () => void
  onMeetingDetectionSettingsChanged: (callback: (data: MeetingDetectionSettingsPayload) => void) => () => void
```

- [ ] **Step 4: Verify both typechecks**

Run: `npx tsc -p electron/tsconfig.json --noEmit && npx tsc --noEmit`
Expected: both exit 0.

- [ ] **Step 5: Commit**

```bash
git add electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts
git commit -m "feat(meeting-detection): IPC channels, preload wrappers, renderer types"
```

---
### Task 11: v2 floating prompt window (`?window=meeting-prompt`)

> Renderer note (applies to Tasks 11–15): the repo has no renderer unit-test infra — its 464
> unit tests are `node --test` against main-process modules, and E2E runs Windows-only. Per the
> environment constraints, the renderer test cycle is: both typechecks green after every step,
> plus the Windows manual checklist (Task 16) for runtime verification. All decision logic these
> surfaces trigger is already unit-tested in the core (Tasks 4–6).

**Files:**
- Create: `electron/MeetingPromptWindowHelper.ts`
- Create: `src/windows/MeetingPromptWindow.tsx`
- Create: `src/components/meeting/MeetingPromptCard.tsx`
- Modify: `src/App.tsx:27-34` (route) and the dispatch chain (~`:444-514`)
- Modify: `electron/main.ts` (AppState field ~`:565`/constructor ~`:698`/boot content-protection ~`:707`/runtime content-protection propagation in `setUndetectable()` `:7242-7245`; detector wiring block from Task 9)

**Interfaces:**
- Consumes: `meeting-detection:prompt`/`tick`/`resolved` broadcasts, `getMeetingDetectionState`, `respondToMeetingDetection`, `getMeetingDetectionSettings` (Task 10); detector events `'show-prompt-window'`/`'close-prompt-window'` (Task 9).
- Produces: `class MeetingPromptWindowHelper { setContentProtection(enabled: boolean): void; showPrompt(): void; closePrompt(): void }`; `AppState.meetingPromptWindowHelper` public field; `MeetingPromptCard` props `{ variant: 'ask' | 'countdown'; appName: string; category: MeetingAppCategory; coldStart?: boolean; secondsLeft?: number; totalSeconds?: number; cooldownMin?: number; onAction(a: MeetingPromptAction): void }`.

- [ ] **Step 1: Create the window helper**

Create `electron/MeetingPromptWindowHelper.ts`:

```ts
// v2 floating prompt window (design doc §3.2, §7). ModelSelectorWindowHelper pattern, with the
// §3.2 deltas: 348×192, focusable:false, shown with showInactive() (never steals focus from the
// meeting app), content-protected like overlayWindow (G5), one instance at a time, destroyed on
// resolve. Placement: the detected app's foreground-window display is unknowable without native
// window enumeration (Phase 3), so we use the §7 fallback ladder: display under the cursor,
// then primary. Anchored top-center of the work area, 48 px below the top edge; re-clamped on
// display/DPI changes.
//
// Win32 hardening (validator V5 — every content-protected window in this repo needs both):
// - Opacity shield on show (repo precedents: ModelSelectorWindowHelper.ts:72-84,
//   WindowHelper.ts:860-876): setOpacity(0) → show → setContentProtection → restore opacity
//   after DWM applies WDA_EXCLUDEFROMCAPTURE — prevents a first-frame capture leak.
// - setAlwaysOnTop(true, 'screen-saver') re-asserted on EVERY show — DWM can silently demote
//   the HWND after hide/show (WindowHelper.ts:872-873 precedent).
// Phase 1 limitation (deliberate): the window is fixed top-center and NOT draggable —
// `-webkit-app-region: drag` does not work under `focusable: false` on Windows 11
// (https://github.com/electron/electron/issues/42282).

import { BrowserWindow, app, screen } from 'electron';
import path from 'path';

const isDev = process.env.NODE_ENV === 'development' && !app.isPackaged;
const startUrl = isDev
    ? 'http://localhost:5180'
    : `file://${path.join(app.getAppPath(), 'dist/index.html')}`;

const WIDTH = 348;
const HEIGHT = 192;

export class MeetingPromptWindowHelper {
    private window: BrowserWindow | null = null;
    private contentProtection = true;
    private opacityTimeout: NodeJS.Timeout | null = null;

    public setContentProtection(enabled: boolean): void {
        this.contentProtection = enabled;
        if (this.window && !this.window.isDestroyed()) {
            this.window.setContentProtection(enabled);
        }
    }

    // Win32 opacity shield + z-order re-assert, applied on EVERY show (repo precedents:
    // ModelSelectorWindowHelper.ts:72-84, WindowHelper.ts:860-876): show at 0 opacity until
    // Windows DWM processes WDA_EXCLUDEFROMCAPTURE (prevents a first-frame capture leak),
    // then restore opacity and re-assert the 'screen-saver' always-on-top level — DWM can
    // silently demote the HWND after hide/show (WindowHelper.ts:872-873).
    private showShielded(win: BrowserWindow): void {
        if (process.platform === 'win32' && this.contentProtection) {
            win.setOpacity(0);
            win.showInactive();
            win.setContentProtection(true);
            if (this.opacityTimeout) clearTimeout(this.opacityTimeout);
            this.opacityTimeout = setTimeout(() => {
                if (win && !win.isDestroyed()) {
                    win.setOpacity(1);
                    win.setAlwaysOnTop(true, 'screen-saver');
                }
            }, 60);
        } else {
            win.showInactive();
            win.setAlwaysOnTop(true, 'screen-saver');
        }
    }

    public showPrompt(): void {
        if (this.window && !this.window.isDestroyed()) {
            // One instance at a time (§5 global rule): a replacing prompt reuses the window;
            // the renderer re-renders from the meeting-detection:prompt broadcast.
            this.position();
            this.showShielded(this.window);
            return;
        }
        const win = new BrowserWindow({
            width: WIDTH,
            height: HEIGHT,
            frame: false,
            transparent: true,
            resizable: false,
            fullscreenable: false,
            hasShadow: false,
            alwaysOnTop: true,
            backgroundColor: '#00000000',
            show: false,
            skipTaskbar: true,
            focusable: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js'),
                backgroundThrottling: false,
            },
        });
        this.window = win;
        win.setContentProtection(this.contentProtection);
        win.loadURL(`${startUrl}?window=meeting-prompt`);
        win.once('ready-to-show', () => {
            this.position();
            this.showShielded(win);
        });
        win.on('closed', () => {
            if (this.window === win) this.window = null;
        });
        screen.on('display-metrics-changed', this.onDisplayChange);
    }

    public closePrompt(): void {
        if (this.opacityTimeout) { clearTimeout(this.opacityTimeout); this.opacityTimeout = null; }
        screen.removeListener('display-metrics-changed', this.onDisplayChange);
        if (this.window && !this.window.isDestroyed()) this.window.destroy();
        this.window = null;
    }

    private onDisplayChange = (): void => {
        if (this.window && !this.window.isDestroyed()) this.position();
    };

    private position(): void {
        if (!this.window || this.window.isDestroyed()) return;
        let display;
        try {
            display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        } catch {
            display = screen.getPrimaryDisplay();
        }
        const wa = display.workArea;
        this.window.setPosition(Math.round(wa.x + (wa.width - WIDTH) / 2), wa.y + 48);
    }
}
```

- [ ] **Step 2: Own the helper from AppState and wire the detector events**

In `electron/main.ts`:
- Next to `public modelSelectorWindowHelper: ...` (~`:565`) add: `public meetingPromptWindowHelper: MeetingPromptWindowHelper;` and add the import-style used by sibling helpers (`import { MeetingPromptWindowHelper } from './MeetingPromptWindowHelper';` with the other helper imports at the top).
- In the AppState constructor next to `new ModelSelectorWindowHelper()` (~`:698`): `this.meetingPromptWindowHelper = new MeetingPromptWindowHelper();`
- In the constructor's content-protection propagation block (~`:707`), mirror the `modelSelectorWindowHelper` call: `this.meetingPromptWindowHelper.setContentProtection(<same argument the sibling helpers receive>);`
- In `setUndetectable()`'s RUNTIME propagation block (main.ts:7241-7245 — `this.isUndetectable = state` followed by the four sibling `setContentProtection(state)` calls on `windowHelper`/`settingsWindowHelper`/`modelSelectorWindowHelper`/`cropperWindowHelper`), append: `this.meetingPromptWindowHelper.setContentProtection(state)`. BOTH sites are required for G5 stealth parity: the constructor block only covers boot — without the runtime site, a mid-session stealth toggle leaves a live prompt window capturable, and (because the helper caches the flag for windows it creates later) every FUTURE prompt window too. Do NOT add the helper to the win32 `syncActivationPolicy` block just below (`:7247-7251`) — the prompt window is `focusable: false` and never activates.
- In the Task 9 detector wiring block, after the `detector.on('open-requested', ...)` subscription, add:

```ts
    detector.on('show-prompt-window', () => {
      appState.meetingPromptWindowHelper.showPrompt();
    });
    detector.on('close-prompt-window', () => {
      appState.meetingPromptWindowHelper.closePrompt();
    });
```

- [ ] **Step 3: Add the renderer route**

In `src/App.tsx`:
- After the `isCropperWindow` const (`:27-31` region): `const isMeetingPromptWindow = new URLSearchParams(window.location.search).get('window') === 'meeting-prompt';`
- Include it in the `isDefault` negation (`:34`): `... && !isMeetingPromptWindow`.
- Add the early-return branch alongside the others (before the launcher fallback): `if (isMeetingPromptWindow) { return <MeetingPromptWindow />; }`
- Import: `import MeetingPromptWindow from './windows/MeetingPromptWindow';`

- [ ] **Step 4: Create the window root component**

Create `src/windows/MeetingPromptWindow.tsx`:

```tsx
import { useEffect, useState } from 'react';
import MeetingPromptCard from '../components/meeting/MeetingPromptCard';
import type { MeetingPromptAction, MeetingPromptPayload } from '../types/electron';

// Renderer root for ?window=meeting-prompt (design doc §3.2). Fully IPC-driven: subscribe
// FIRST, then pull the authoritative snapshot (push+pull precedent, IagoInterface.tsx).
export default function MeetingPromptWindow() {
    const [prompt, setPrompt] = useState<MeetingPromptPayload | null>(null);
    const [secondsLeft, setSecondsLeft] = useState<number | undefined>(undefined);
    const [cooldownMin, setCooldownMin] = useState(10);

    useEffect(() => {
        const unsubPrompt = window.electronAPI?.onMeetingDetectionPrompt?.((p) => {
            setPrompt(p);
            setSecondsLeft(p.countdownSeconds);
        });
        const unsubTick = window.electronAPI?.onMeetingDetectionTick?.((t) => setSecondsLeft(t.secondsLeft));
        const unsubResolved = window.electronAPI?.onMeetingDetectionResolved?.(() => setPrompt(null));
        window.electronAPI?.getMeetingDetectionState?.().then((snap) => {
            if (snap.activePrompt) {
                setPrompt(snap.activePrompt);
                setSecondsLeft(snap.activePrompt.countdownSeconds);
            }
        }).catch(() => { });
        window.electronAPI?.getMeetingDetectionSettings?.()
            .then((d) => setCooldownMin(d.settings.cooldownMin))
            .catch(() => { });
        return () => {
            unsubPrompt?.();
            unsubTick?.();
            unsubResolved?.();
        };
    }, []);

    if (!prompt) return null;
    return (
        <MeetingPromptCard
            variant={prompt.mode === 'auto' ? 'countdown' : 'ask'}
            appName={prompt.appName}
            category={prompt.category}
            coldStart={prompt.coldStart === true}
            secondsLeft={secondsLeft}
            totalSeconds={prompt.countdownSeconds}
            cooldownMin={cooldownMin}
            onAction={(action: MeetingPromptAction) => {
                void window.electronAPI?.respondToMeetingDetection?.({ detectionId: prompt.detectionId, action });
            }}
        />
    );
}
```

- [ ] **Step 5: Create the prompt card**

Create `src/components/meeting/MeetingPromptCard.tsx`:

```tsx
import type { MeetingAppCategory, MeetingPromptAction } from '../../types/electron';

// Shared shell for the ask + countdown variants (design doc §3.2, wireframes §4.1/§4.2):
// status dot (pulsing amber = ask, red = countdown), category title, close x. Never
// keyboard-operable by design (§7) — the launcher banner is the keyboard path.
// Phase 1 limitation (deliberate): NO drag strip — `-webkit-app-region: drag` is broken
// under `focusable: false` on Windows 11 (electron/electron#42282); the window is fixed
// top-center (see MeetingPromptWindowHelper placement).

interface MeetingPromptCardProps {
    variant: 'ask' | 'countdown';
    appName: string;
    category: MeetingAppCategory;
    coldStart?: boolean;
    secondsLeft?: number;
    totalSeconds?: number;
    cooldownMin?: number;
    onAction: (a: MeetingPromptAction) => void;
}

const TITLES: Record<MeetingAppCategory, string> = {
    meeting: 'Meeting detected',
    call: 'Call detected',
    huddle: 'Huddle detected',
};

export default function MeetingPromptCard({
    variant, appName, category, coldStart, secondsLeft, totalSeconds, cooldownMin = 10, onAction,
}: MeetingPromptCardProps) {
    const title = variant === 'countdown' ? 'Meeting starting' : TITLES[category];
    const primaryLabel = variant === 'countdown'
        ? 'Start now'
        : category === 'meeting' ? 'Start meeting' : 'Start recording';
    const ghostLabel = variant === 'countdown' ? 'Cancel' : 'Not a meeting';
    const primaryAction: MeetingPromptAction = variant === 'countdown' ? 'start-now' : 'start';
    const ghostAction: MeetingPromptAction = variant === 'countdown' ? 'cancel-auto' : 'not-a-meeting';
    const body = coldStart && variant === 'ask'
        ? `${appName} is already using your microphone.`
        : `${appName} is using your microphone.`;

    // §7 screen reader: announce 10, 5 and the final 3, 2, 1 — no per-second spam.
    const announced = secondsLeft !== undefined && [10, 5, 3, 2, 1].includes(secondsLeft);

    // Countdown ring geometry (r=26 → circumference ≈ 163.36).
    const total = Math.max(1, totalSeconds ?? 10);
    const circumference = 2 * Math.PI * 26;
    const ringOffset = circumference * (1 - Math.max(0, secondsLeft ?? 0) / total);

    return (
        <div
            role="alertdialog"
            aria-label={`${title}: ${appName} is using your microphone`}
            className="flex h-[192px] w-[348px] flex-col overflow-hidden rounded-xl border border-white/10 bg-[#111111]/95 text-white shadow-2xl backdrop-blur-xl"
        >
            {/* Title row (static header — deliberately no drag, electron#42282) */}
            <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
                <span className="relative flex h-2.5 w-2.5 shrink-0">
                    {variant === 'ask' && (
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-60" />
                    )}
                    <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${variant === 'ask' ? 'bg-amber-400' : 'bg-red-500'}`} />
                </span>
                <span className="text-[13px] font-semibold">{title}</span>
                <button
                    type="button"
                    aria-label="Dismiss"
                    onClick={() => onAction(ghostAction)}
                    className="ml-auto rounded px-1 text-white/50 hover:text-white"
                >
                    x
                </button>
            </div>

            <div className="flex flex-1 items-center gap-3 px-4">
                {variant === 'countdown' && (
                    <div className="relative h-16 w-16 shrink-0">
                        <svg viewBox="0 0 60 60" className="h-16 w-16 -rotate-90">
                            <circle cx="30" cy="30" r="26" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="4" />
                            <circle
                                cx="30" cy="30" r="26" fill="none" stroke="#ef4444" strokeWidth="4"
                                strokeDasharray={circumference} strokeDashoffset={ringOffset} strokeLinecap="round"
                                style={{ transition: 'stroke-dashoffset 0.9s linear' }}
                            />
                        </svg>
                        <span
                            aria-live="polite"
                            className="absolute inset-0 flex items-center justify-center text-xl font-semibold"
                        >
                            {announced ? secondsLeft : <span aria-hidden="true">{secondsLeft}</span>}
                        </span>
                    </div>
                )}
                <div className="min-w-0 text-[13px] leading-snug text-white/90">
                    <p>{body}</p>
                    {variant === 'countdown' && <p>Recording starts in {secondsLeft} s.</p>}
                </div>
            </div>

            <div className="flex items-center justify-between gap-2 px-4 pb-2">
                <button
                    type="button"
                    aria-label={variant === 'countdown' ? 'Start recording now' : `Start meeting recording for ${appName}`}
                    onClick={() => onAction(primaryAction)}
                    className="rounded-full bg-amber-400 px-4 py-1.5 text-[13px] font-semibold text-black hover:brightness-110"
                >
                    {primaryLabel}
                </button>
                <button
                    type="button"
                    aria-label={variant === 'countdown' ? 'Cancel auto-start countdown' : `Not a meeting, mute ${appName} for ${cooldownMin} minutes`}
                    onClick={() => onAction(ghostAction)}
                    className="rounded-full border border-white/20 px-4 py-1.5 text-[13px] text-white/80 hover:bg-white/10"
                >
                    {ghostLabel}
                </button>
            </div>

            {variant === 'ask' && (
                <p className="px-4 pb-2 text-[10px] text-white/50">
                    Ignored prompts mute {appName} for {cooldownMin} minutes.
                </p>
            )}
        </div>
    );
}
```

- [ ] **Step 6: Verify both typechecks and commit**

Run: `npx tsc -p electron/tsconfig.json --noEmit && npx tsc --noEmit`
Expected: both exit 0.

```bash
git add electron/MeetingPromptWindowHelper.ts src/windows/MeetingPromptWindow.tsx src/components/meeting/MeetingPromptCard.tsx src/App.tsx electron/main.ts
git commit -m "feat(meeting-detection): v2 floating prompt window (348x192, content-protected, focusless)"
```

---

### Task 12: Launcher banner (ask / countdown / grace / cooldown-quiet) + escalation offer

**Files:**
- Create: `src/components/meeting/LauncherDetectBanner.tsx`
- Modify: `src/components/Launcher.tsx` (mount directly above the START MEETING CTA block at `:834`)

**Interfaces:**
- Consumes: Task 10 wrappers (`onMeetingDetectionChanged`, `onMeetingDetectionTick`, `onMeetingDetectionGrace`, `getMeetingDetectionState`, `respondToMeetingDetection`).
- Produces: `LauncherDetectBanner` (no props; self-subscribing per design §6.1).

- [ ] **Step 1: Create the banner component**

Create `src/components/meeting/LauncherDetectBanner.tsx`:

```tsx
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { MeetingDetectionSnapshot, MeetingPromptAction } from '../../types/electron';

// Launcher banner (design doc §3.4): full-width strip above the START MEETING CTA, amber 2 px
// left border, visible whenever a prompt is live. This is the guaranteed-visible fallback when
// toasts are suppressed and the ONLY keyboard-operable prompt surface (§7): in tab order,
// "Start meeting" first, activates on Enter/Space, role="status".
// Also renders the §2d.3 escalation offer on launcher focus during a cooldown, and the §2f
// cooldown quiet line with Undo.

const fmtUntil = (untilMs: number) =>
    new Date(untilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function LauncherDetectBanner() {
    const [snapshot, setSnapshot] = useState<MeetingDetectionSnapshot | null>(null);
    const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
    const [graceSeconds, setGraceSeconds] = useState<number | null>(null);
    const [escalation, setEscalation] = useState<{ appId: string; appName: string } | null>(null);
    const escalationShown = useRef<Set<string>>(new Set());

    useEffect(() => {
        // Subscribe first, then pull (push+pull precedent).
        const unsubChanged = window.electronAPI?.onMeetingDetectionChanged?.((snap) => {
            setSnapshot(snap);
            if (snap.detectorState !== 'countdown') setSecondsLeft(null);
            if (snap.detectorState !== 'ending-grace') setGraceSeconds(null);
        });
        const unsubTick = window.electronAPI?.onMeetingDetectionTick?.((t) => setSecondsLeft(t.secondsLeft));
        const unsubGrace = window.electronAPI?.onMeetingDetectionGrace?.((g) => setGraceSeconds(g.secondsLeft));
        window.electronAPI?.getMeetingDetectionState?.().then(setSnapshot).catch(() => { });
        return () => {
            unsubChanged?.();
            unsubTick?.();
            unsubGrace?.();
        };
    }, []);

    // §2d.3 escalation offer: on the next launcher focus during a cooldown, offer
    // "Ignore {App} always" — once per cooldown entry.
    useEffect(() => {
        const maybeOffer = () => {
            const cd = snapshot?.cooldowns?.[0];
            if (!cd) return;
            const key = `${cd.appId}:${cd.until}`;
            if (escalationShown.current.has(key)) return;
            escalationShown.current.add(key);
            setEscalation({ appId: cd.appId, appName: cd.appName });
            setTimeout(() => setEscalation(null), 10_000);
        };
        window.addEventListener('focus', maybeOffer);
        if (document.hasFocus()) maybeOffer();
        return () => window.removeEventListener('focus', maybeOffer);
    }, [snapshot]);

    const respond = (action: MeetingPromptAction, detectionId?: string, appId?: string) => {
        void window.electronAPI?.respondToMeetingDetection?.({ detectionId, appId, action });
    };

    const prompt = snapshot?.activePrompt;
    const state = snapshot?.detectorState;
    const cooldown = snapshot?.cooldowns?.[0];

    let content: ReactNode = null;
    if (prompt && state === 'prompting') {
        const startLabel = prompt.category === 'meeting' ? 'Start meeting' : 'Start recording';
        content = (
            <>
                <span className="text-[13px] text-text-primary">{prompt.appName} is using your microphone.</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label={startLabel} onClick={() => respond('start', prompt.detectionId)} />
                    <BannerButton label="Not a meeting" onClick={() => respond('not-a-meeting', prompt.detectionId)} />
                </span>
            </>
        );
    } else if (prompt && state === 'countdown') {
        content = (
            <>
                <span className="text-[13px] text-text-primary">Recording starts in {secondsLeft ?? prompt.countdownSeconds} s.</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label="Start now" onClick={() => respond('start-now', prompt.detectionId)} />
                    <BannerButton label="Cancel" onClick={() => respond('cancel-auto', prompt.detectionId)} />
                </span>
            </>
        );
    } else if (state === 'ending-grace' && snapshot?.session) {
        content = (
            <>
                <span className="text-[13px] text-text-primary">{snapshot.session.appName} released the mic — keep recording?</span>
                <span className="ml-auto flex gap-2">
                    <BannerButton primary label="Keep recording" onClick={() => respond('keep-recording', snapshot.session?.detectionId)} />
                    <BannerButton label="End now" onClick={() => respond('end-now', snapshot.session?.detectionId)} />
                </span>
            </>
        );
    } else if (state === 'idle' && cooldown) {
        content = (
            <span className="text-[12px] text-text-secondary">
                {cooldown.appName} prompts muted until {fmtUntil(cooldown.until)} ·{' '}
                <button
                    type="button"
                    className="underline underline-offset-2 hover:text-text-primary"
                    onClick={() => respond('undo-cooldown', undefined, cooldown.appId)}
                >
                    Undo
                </button>
            </span>
        );
    }

    return (
        <>
            <AnimatePresence>
                {content && (
                    <motion.div
                        role="status"
                        initial={{ opacity: 0, y: -8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        transition={{ duration: 0.2, ease: 'easeOut' }}
                        className="mb-3 flex w-full items-center gap-3 rounded-lg border border-border-subtle bg-bg-elevated/80 px-3 py-2 backdrop-blur-xl"
                        style={{ borderLeft: '2px solid #f59e0b' }}
                    >
                        {content}
                    </motion.div>
                )}
            </AnimatePresence>
            {/* Escalation offer (§2d.3) — same fixed bottom-right treatment as the launcher's
                existing "Synced with calendar" toast. */}
            <AnimatePresence>
                {escalation && (
                    <motion.div
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 10 }}
                        className="fixed bottom-10 right-10 z-[2000] flex items-center gap-3 rounded-full border border-border-subtle bg-bg-elevated/90 px-4 py-2 backdrop-blur-xl"
                    >
                        <span className="text-[12px] text-text-secondary">
                            {escalation.appName} prompts are muted for 10 minutes.
                        </span>
                        <button
                            type="button"
                            className="text-[12px] font-semibold text-text-primary underline underline-offset-2"
                            onClick={() => {
                                respond('ignore-always', undefined, escalation.appId);
                                setEscalation(null);
                            }}
                        >
                            Ignore {escalation.appName} always
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>
        </>
    );
}

function BannerButton({ label, onClick, primary }: { label: string; onClick: () => void; primary?: boolean }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={primary
                ? 'rounded-full bg-amber-400 px-3 py-1 text-[12px] font-semibold text-black hover:brightness-110'
                : 'rounded-full border border-border-subtle px-3 py-1 text-[12px] text-text-secondary hover:bg-white/5'}
        >
            {label}
        </button>
    );
}
```

- [ ] **Step 2: Mount it above the CTA**

In `src/components/Launcher.tsx`, import it (`import LauncherDetectBanner from './meeting/LauncherDetectBanner';`) and render `<LauncherDetectBanner />` as the first element of the flex container that holds the unified CTA pill (directly above the `{/* Unified CTA pill ... */}` `motion.button` at `:834`), so the strip sits at the top of the CTA band per wireframe §4.4.

- [ ] **Step 3: Verify and commit**

Run: `npx tsc --noEmit`
Expected: exit 0.

```bash
git add src/components/meeting/LauncherDetectBanner.tsx src/components/Launcher.tsx
git commit -m "feat(meeting-detection): launcher banner with ask/countdown/grace/cooldown variants and escalation offer"
```

---

### Task 13: Overlay provenance badge + ENDING_GRACE strip

**Files:**
- Create: `src/components/meeting/OverlayProvenanceBadge.tsx`
- Create: `src/components/meeting/EndingGraceStrip.tsx`
- Modify: `src/components/IagoInterface.tsx` (state near `:688`; standalone effect near the `debugRecording` effect at `:2833`; render inside the overlay shell that begins at `:6063`)

**Interfaces:**
- Consumes: Task 10 wrappers.
- Produces: `OverlayProvenanceBadge` props `{ appName: string; kept: boolean }`; `EndingGraceStrip` props `{ appName: string; secondsLeft: number; onKeep(): void }`.

- [ ] **Step 1: Create the two components**

Create `src/components/meeting/OverlayProvenanceBadge.tsx`:

```tsx
// §3.5: small pill, lower-left; 12 px, 60% opacity, ghost background, pointer-events off.
// Rendered only while the live meeting is auto-detected. Inherits the overlay's content
// protection, so provenance never leaks into screen shares.
export default function OverlayProvenanceBadge({ appName, kept }: { appName: string; kept: boolean }) {
    return (
        <div className="pointer-events-none rounded-full bg-black/30 px-2.5 py-1 text-[12px] text-white/60">
            auto-detected · {appName}{kept ? ' · kept' : ''}
        </div>
    );
}
```

Create `src/components/meeting/EndingGraceStrip.tsx`:

```tsx
// §3.5 ENDING_GRACE strip: directly above the provenance badge —
// "{App} released the mic · ending in 0:{ss}" with an inline Keep recording button.
export default function EndingGraceStrip({ appName, secondsLeft, onKeep }: {
    appName: string; secondsLeft: number; onKeep: () => void;
}) {
    const ss = String(Math.max(0, secondsLeft)).padStart(2, '0');
    return (
        <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-1 text-[12px] text-amber-200 backdrop-blur-xl">
            <span>{appName} released the mic · ending in 0:{ss}</span>
            <button
                type="button"
                onClick={onKeep}
                className="rounded-full bg-amber-400 px-2 py-0.5 text-[11px] font-semibold text-black hover:brightness-110"
            >
                Keep recording
            </button>
        </div>
    );
}
```

- [ ] **Step 2: Wire state into IagoInterface**

In `src/components/IagoInterface.tsx`:

2a. Imports:

```tsx
import OverlayProvenanceBadge from './meeting/OverlayProvenanceBadge';
import EndingGraceStrip from './meeting/EndingGraceStrip';
import type { MeetingDetectionSnapshot } from '../types/electron';
```

2b. State, next to the `debugRecording` declaration (~`:688`):

```tsx
  // Meeting-detection provenance (docs/designs/meeting-detection-ui.md §3.5): driven purely by
  // the main process's meeting-detection broadcasts.
  const [detectionSnapshot, setDetectionSnapshot] = useState<MeetingDetectionSnapshot | null>(null);
  const [graceSecondsLeft, setGraceSecondsLeft] = useState<number | null>(null);
```

2c. Standalone effect, next to the `debugRecording` effect (~`:2833`) — subscribe first, then pull, same rationale as documented there:

```tsx
  useEffect(() => {
    const unsubChanged = window.electronAPI?.onMeetingDetectionChanged?.((snap) => {
      setDetectionSnapshot(snap);
      if (snap.detectorState !== 'ending-grace') setGraceSecondsLeft(null);
    });
    const unsubGrace = window.electronAPI?.onMeetingDetectionGrace?.((g) => setGraceSecondsLeft(g.secondsLeft));
    window.electronAPI?.getMeetingDetectionState?.().then(setDetectionSnapshot).catch(() => {});
    return () => {
      unsubChanged?.();
      unsubGrace?.();
    };
  }, []);
```

2d. Render, inside the overlay's root `motion.div` shell (the one beginning at `:6063`), as a late sibling so it overlays the lower-left corner:

```tsx
              {detectionSnapshot?.session && (
                <div className="absolute bottom-2 left-2 z-40 flex flex-col items-start gap-1.5">
                  {detectionSnapshot.detectorState === 'ending-grace' && graceSecondsLeft !== null && (
                    <EndingGraceStrip
                      appName={detectionSnapshot.session.appName}
                      secondsLeft={graceSecondsLeft}
                      onKeep={() => {
                        void window.electronAPI?.respondToMeetingDetection?.({
                          detectionId: detectionSnapshot.session?.detectionId,
                          action: 'keep-recording',
                        });
                      }}
                    />
                  )}
                  <OverlayProvenanceBadge
                    appName={detectionSnapshot.session.appName}
                    kept={detectionSnapshot.session.kept}
                  />
                </div>
              )}
```

(If the shell lacks `position: relative`, add `relative` to its className — the badge anchors to the overlay, not the viewport.)

- [ ] **Step 3: Verify and commit**

Run: `npx tsc --noEmit`
Expected: exit 0.

```bash
git add src/components/meeting/OverlayProvenanceBadge.tsx src/components/meeting/EndingGraceStrip.tsx src/components/IagoInterface.tsx
git commit -m "feat(meeting-detection): overlay provenance badge and ending-grace strip"
```

---

### Task 14: Tray menu additions (§3.3)

**Files:**
- Modify: `electron/services/MeetingDetector.ts` (add `getTrayMenuItems()`)
- Modify: `electron/main.ts` `updateTrayMenu()` (`:7132-7207`)

**Interfaces:**
- Consumes: Task 9 service internals; `appState.updateTrayMenu()` full-rebuild pattern.
- Produces: `MeetingDetector.getTrayMenuItems(): Array<Record<string, unknown>>` (Electron `MenuItemConstructorOptions`-shaped plain objects).

- [ ] **Step 1: Add the tray-items method to the service**

In `electron/services/MeetingDetector.ts`, add this public method (after `getSettingsForRenderer`):

```ts
    // Tray insertions (design doc §3.3) — implement §3.3's full strings, not §5's abbreviations.
    public getTrayMenuItems(): Array<Record<string, unknown>> {
        if (!this.state) return [];
        const cfg = this.state.config;
        const snap = this.getSnapshot();
        const items: Array<Record<string, unknown>> = [];

        // 1. Status item (disabled).
        const modeLabel = cfg.mode === 'auto' ? 'Start automatically' : cfg.mode === 'off' ? 'Off' : 'Ask me';
        items.push({
            label: snap.detectorState === 'recording-auto' && snap.session
                ? `Recording · ${snap.session.appName}`
                : `Meeting detection · ${modeLabel}`,
            enabled: false,
        });

        // 2–4. Pending items, one per live phase — removed silently on resolve (§7 "no zombie
        // entries": updateTrayMenu() re-runs after every dispatch).
        const p = snap.activePrompt;
        if (p && snap.detectorState === 'prompting') {
            items.push({
                label: `${p.appName} detected — Start meeting`,
                click: () => this.respond({ detectionId: p.detectionId, action: 'start' }),
            });
        }
        if (p && snap.detectorState === 'countdown') {
            const n = this.lastCountdownSecondsLeft ?? p.countdownSeconds ?? 0;
            items.push({
                label: `${p.appName} · recording in ${n} s — Cancel`,
                click: () => this.respond({ detectionId: p.detectionId, action: 'cancel-auto' }),
            });
        }
        if (snap.detectorState === 'ending-grace' && snap.session) {
            const sessionId = snap.session.detectionId;
            items.push({
                label: `${snap.session.appName} ended — Keep recording`,
                click: () => this.respond({ detectionId: sessionId, action: 'keep-recording' }),
            });
        }

        // 5. Pause/Resume — flips the master toggle only (§3.3: without touching mode/durations).
        items.push({
            label: cfg.enabled ? 'Pause detection' : 'Resume detection',
            click: () => this.setSetting('enabled', !cfg.enabled),
        });
        return items;
    }
```

- [ ] **Step 2: Insert the items into the tray template**

In `electron/main.ts` `updateTrayMenu()` (`:7132`), add a local helper right after the method's opening guard:

```ts
    const meetingDetectionTrayItems = (): any[] => {
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        return MeetingDetector.maybeGetInstance()?.getTrayMenuItems() ?? [];
      } catch {
        return [];
      }
    };
```

then change the tail of the `Menu.buildFromTemplate([...])` array from:

```ts
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Command+Q', click: () => { app.quit() } }
```

to (§3.3: inserted above Quit, after a separator):

```ts
      { type: 'separator' },
      ...meetingDetectionTrayItems(),
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Command+Q', click: () => { app.quit() } }
```

- [ ] **Step 3: Verify and commit**

Run: `npx tsc -p electron/tsconfig.json --noEmit`
Expected: exit 0.

```bash
git add electron/services/MeetingDetector.ts electron/main.ts
git commit -m "feat(meeting-detection): tray status, pending actions, and pause/resume items"
```

---

### Task 15: Settings section (§3.7 rows 1–6 + Advanced group)

**Files:**
- Create: `src/components/meeting/MeetingDetectionSettings.tsx`
- Modify: `src/components/SettingsOverlay.tsx` (mount after the "General settings" card, `:1599-1664` region)

**Interfaces:**
- Consumes: Task 10 wrappers (`getMeetingDetectionSettings`, `setMeetingDetectionSetting`, `getMeetingDetectionRecent`, `clearMeetingDetectionRecent`, `removeIgnoredMeetingApp`, `onMeetingDetectionSettingsChanged`, `onMeetingDetectionChanged`).
- Produces: `MeetingDetectionSettings` (no props).

- [ ] **Step 1: Create the settings component**

Create `src/components/meeting/MeetingDetectionSettings.tsx`:

```tsx
import { useEffect, useState } from 'react';
import type {
    MeetingDetectionOutcome, MeetingDetectionSettingsPayload, MeetingRecentDetection,
} from '../../types/electron';

// Settings → "Meeting detection" (design doc §3.7 rows 1–6, plus the Advanced group from the
// expanded-settings requirement). Follows the SettingsOverlay idioms: per-setting local state,
// optimistic set + fire-and-forget IPC, optional-chained calls. Values are clamped again in the
// main process — the renderer is not a trust boundary.

const OUTCOME_LABELS: Record<MeetingDetectionOutcome, string> = {
    recorded: 'Recorded',
    declined: 'Declined',
    expired: 'Expired',
    cancelled: 'Cancelled',
    'suppressed-cooldown': 'Muted (cooldown)',
    'suppressed-ignored': 'Ignored',
    'suppressed-recording': 'Suppressed (recording)',
    'kept-recording': 'Kept recording',
    ended: 'Ended',
    'start-failed': 'Start failed',
};

const COUNTDOWN_OPTIONS = [5, 10, 15, 30] as const;

const fmtTime = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDate = (ms: number) =>
    new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });

export default function MeetingDetectionSettings() {
    const [data, setData] = useState<MeetingDetectionSettingsPayload | null>(null);
    const [recent, setRecent] = useState<MeetingRecentDetection[]>([]);

    const refresh = () => {
        window.electronAPI?.getMeetingDetectionSettings?.().then(setData).catch(() => { });
        window.electronAPI?.getMeetingDetectionRecent?.().then(setRecent).catch(() => { });
    };

    useEffect(() => {
        const unsubSettings = window.electronAPI?.onMeetingDetectionSettingsChanged?.(setData);
        const unsubChanged = window.electronAPI?.onMeetingDetectionChanged?.(() => {
            window.electronAPI?.getMeetingDetectionRecent?.().then(setRecent).catch(() => { });
        });
        refresh();
        return () => {
            unsubSettings?.();
            unsubChanged?.();
        };
    }, []);

    if (!data) return null;
    const s = data.settings;

    const set = (key: string, value: unknown) => {
        // Optimistic local update; authoritative state arrives via settings-changed.
        setData((prev) => prev ? { ...prev, settings: { ...prev.settings, [key]: value } } : prev);
        void window.electronAPI?.setMeetingDetectionSetting?.(key, value);
    };

    const disabled = !s.enabled;
    const dim = disabled ? 'opacity-40 pointer-events-none' : '';

    return (
        <div className="mt-6">
            <h3 className="mb-1 text-lg font-bold text-text-primary">Meeting detection</h3>
            <p className="mb-2 text-xs text-text-secondary">
                Detect meeting apps using the microphone and offer to record
            </p>
            <div className="rounded-xl border border-border-subtle bg-bg-card divide-y divide-border-subtle/40">

                {/* Row 1 — master toggle */}
                <div className="flex items-center justify-between px-4 py-3">
                    <div>
                        <h4 className="text-sm font-bold text-text-primary">Detect meeting apps using the microphone</h4>
                        <p className="mt-0.5 text-xs text-text-secondary">Off freezes every detection state</p>
                    </div>
                    <div
                        role="switch"
                        aria-checked={s.enabled}
                        aria-label="Detect meeting apps using the microphone"
                        onClick={() => set('enabled', !s.enabled)}
                        className={`relative h-6 w-11 cursor-pointer rounded-full transition-colors ${s.enabled ? 'bg-accent-primary' : 'border border-border-muted bg-bg-toggle-switch'}`}
                    >
                        <div className={`absolute left-1 top-1 h-4 w-4 rounded-full bg-white transition-transform ${s.enabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </div>
                </div>

                {/* Row 2 — mode radio */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">When a meeting is detected</h4>
                    {([
                        ['off', 'Off — never prompt'],
                        ['ask', 'Ask me — show a prompt'],
                        ['auto', 'Start automatically — record after a countdown'],
                    ] as const).map(([value, label]) => (
                        <label key={value} className="mb-1 flex cursor-pointer items-center gap-2 text-[13px] text-text-primary">
                            <input
                                type="radio"
                                name="meeting-detection-mode"
                                checked={s.mode === value}
                                onChange={() => set('mode', value)}
                            />
                            {label}
                        </label>
                    ))}
                    {/* Row 3 — countdown length, enabled only in auto mode */}
                    <div className={`mt-2 flex items-center gap-2 ${s.mode !== 'auto' ? 'opacity-40 pointer-events-none' : ''}`}>
                        <span className="text-[13px] text-text-secondary">Countdown length</span>
                        {COUNTDOWN_OPTIONS.map((sec) => (
                            <button
                                key={sec}
                                type="button"
                                onClick={() => set('countdownSec', sec)}
                                className={`rounded-full px-2.5 py-0.5 text-[12px] ${s.countdownSec === sec ? 'bg-accent-primary text-white' : 'border border-border-subtle text-text-secondary'}`}
                            >
                                {sec} s
                            </button>
                        ))}
                    </div>
                </div>

                {/* Row 4 — prompt surface */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Prompt surface</h4>
                    <div className="flex gap-2">
                        {([['toast', 'Notification'], ['window', 'Floating window']] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                onClick={() => set('promptSurface', value)}
                                className={`rounded-full px-3 py-1 text-[12px] ${s.promptSurface === value ? 'bg-accent-primary text-white' : 'border border-border-subtle text-text-secondary'}`}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                    <p className="mt-1.5 text-xs text-text-secondary">
                        Use the floating window if prompts never appear during presentations.
                    </p>
                </div>

                {/* Row 5 — ignored apps */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Ignored apps</h4>
                    {data.ignoredApps.length === 0 && (
                        <p className="text-xs text-text-secondary">No ignored apps.</p>
                    )}
                    {data.ignoredApps.map((app) => (
                        <div key={app.appId} className="flex items-center justify-between py-1">
                            <span className="text-[13px] text-text-primary">
                                {app.appName}{app.ignoredAt ? ` · ignored on ${fmtDate(app.ignoredAt)}` : ''}
                            </span>
                            <button
                                type="button"
                                className="text-[12px] text-text-secondary underline underline-offset-2 hover:text-text-primary"
                                onClick={() => { void window.electronAPI?.removeIgnoredMeetingApp?.(app.appId); }}
                            >
                                Remove
                            </button>
                        </div>
                    ))}
                </div>

                {/* Row 6 — recent detections */}
                <div className={`px-4 py-3 ${dim}`}>
                    <div className="mb-2 flex items-center justify-between">
                        <h4 className="text-sm font-bold text-text-primary">Recent detections</h4>
                        <button
                            type="button"
                            className="text-[12px] text-text-secondary underline underline-offset-2 hover:text-text-primary"
                            onClick={() => {
                                setRecent([]);
                                void window.electronAPI?.clearMeetingDetectionRecent?.();
                            }}
                        >
                            Clear history
                        </button>
                    </div>
                    {recent.length === 0 && <p className="text-xs text-text-secondary">No detections yet.</p>}
                    {recent.map((row, i) => (
                        <div key={`${row.at}-${i}`} className="py-0.5 text-[12px] text-text-secondary">
                            {fmtTime(row.at)} · {row.appName} · {OUTCOME_LABELS[row.outcome]}
                        </div>
                    ))}
                </div>

                {/* Row 7 — Advanced (every detector tunable exposed) */}
                <div className={`px-4 py-3 ${dim}`}>
                    <h4 className="mb-2 text-sm font-bold text-text-primary">Advanced</h4>
                    <AdvancedSlider
                        label="End grace" unit="s" min={5} max={120} value={s.endGraceSec}
                        hint="Seconds before an auto-detected recording stops after the app releases the mic"
                        onChange={(v) => set('endGraceSec', v)}
                    />
                    <AdvancedSlider
                        label="Minimum session" unit="s" min={0} max={600} value={s.minSessionSec}
                        hint="Seconds a recording must be old before auto-end may engage"
                        onChange={(v) => set('minSessionSec', v)}
                    />
                    <AdvancedSlider
                        label="Dismissal cooldown" unit="min" min={1} max={120} value={s.cooldownMin}
                        hint="Minutes an app's prompts stay muted after a dismissal"
                        onChange={(v) => set('cooldownMin', v)}
                    />
                    <AdvancedSlider
                        label="Detection dwell" unit="s" min={3} max={60} value={s.dwellSec}
                        hint="Seconds an app must hold the microphone before a prompt fires"
                        onChange={(v) => set('dwellSec', v)}
                    />
                </div>
            </div>
        </div>
    );
}

function AdvancedSlider({ label, unit, min, max, value, hint, onChange }: {
    label: string; unit: string; min: number; max: number; value: number;
    hint: string; onChange: (v: number) => void;
}) {
    return (
        <div className="mb-3">
            <div className="flex items-center justify-between">
                <span className="text-[13px] text-text-primary">{label}</span>
                <span className="text-[12px] tabular-nums text-text-secondary">{value} {unit}</span>
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={1}
                value={value}
                aria-label={label}
                onChange={(e) => onChange(parseInt(e.target.value, 10))}
                className="w-full"
            />
            <p className="text-[11px] text-text-tertiary">{hint}</p>
        </div>
    );
}
```

- [ ] **Step 2: Mount it in SettingsOverlay**

In `src/components/SettingsOverlay.tsx`: `import MeetingDetectionSettings from './meeting/MeetingDetectionSettings';` and render `<MeetingDetectionSettings />` immediately after the closing tags of the "General settings" card (`:1599-1664` region), inside the same scrollable settings column.

- [ ] **Step 3: Verify and commit**

Run: `npx tsc --noEmit && npx tsc -p electron/tsconfig.json --noEmit`
Expected: both exit 0.

```bash
git add src/components/meeting/MeetingDetectionSettings.tsx src/components/SettingsOverlay.tsx
git commit -m "feat(meeting-detection): settings section with mode/surface/ignored/recent rows and Advanced tunables"
```

---

### Task 16: Full verification pass + Windows manual checklist

**Files:**
- Create: `docs/plans/verification/2026-08-10-meeting-detection.md`

**Interfaces:**
- Consumes: everything above.
- Produces: the committed Windows manual-verification checklist; a green WSL verification run for this plan's suites (machine-baseline failures excluded — see Global Constraints).

- [ ] **Step 1: Run the complete WSL verification gate**

Run, in order, expecting success from each:

```bash
npx tsc -p electron/tsconfig.json --noEmit          # main-process typecheck → exit 0
npx tsc --noEmit                                    # renderer typecheck → exit 0
npm run build:electron                              # suite-prerequisite build → exit 0
node --test electron/services/__tests__/MeetingDetectorCore.test.mjs electron/services/__tests__/MeetingDetectionSupport.test.mjs electron/services/__tests__/MeetingDetectionCatalog.test.mjs   # the 3 new test files → all pass
node --test electron/audio/__tests__/AudioDiscoveryCore.test.mjs   # spot-check neighboring pure suite → 25/25 pass
```

Do NOT run bare full-suite `npm test` as this gate: on this machine it is red at baseline (59 pre-existing failures, present on `main` too) and hangs in `IntelligenceEngineScreenContext.test.mjs` (Global Constraints). If anything in the commands above fails, fix it before proceeding — do not commit a red gate.

- [ ] **Step 2: Write the Windows manual-verification checklist**

Create `docs/plans/verification/2026-08-10-meeting-detection.md`:

```markdown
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
      `LastUsedTimeStop` flips `0x0` → timestamp. It must be ≲ the end-grace default (25 s)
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
```

- [ ] **Step 3: Commit**

```bash
git add -f docs/plans/verification/2026-08-10-meeting-detection.md
git commit -m "docs: Windows manual-verification checklist for meeting detection"
```

---

## Execution order and dependencies

Tasks must run in order 1 → 16. Tasks 2–3 and 7–8 are internally independent of each other but all later tasks assume every earlier task's interfaces exist. The detector is fully functional (toasts + recording lifecycle) after Task 9; Tasks 10–15 add the renderer surfaces; Task 16 gates completion.
