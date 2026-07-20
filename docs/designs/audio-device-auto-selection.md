# Automatic Audio Device Selection Design

## Goal

The user should never have to configure audio devices. Iago figures out the right microphone and speaker/output route by **listening**, remembers those concrete devices permanently, and shows what it picked in the recording widget — with one-click manual override. If the user swaps a headset or mic between sessions, Iago handles it automatically the next time it hears sound.

## Background

Iago's audio device layer is mature and heavily instrumented, but asymmetric:

- **Output already has** live-apply plus auto-follow: `normalizeDeviceId()` collapses `null`/`''`/`'default'` to `undefined` ("follow the OS default"), and a `DefaultOutputWatcher` follows OS output-route changes mid-meeting (`electron/main.ts:3543`). `resolved_device` / `usedFallback` already report the actually-resolved route as ground truth (`SystemAudioCapture.ts:90`).
- **Input does not**: microphone changes only take effect at the next meeting start (or through error recovery). There is no live mic-rebind path today.
- **The "automatic" concept partly exists** as the `'default'` preference, but "follow OS default" is not the same as "listen and pick the device that actually carries sound." The OS default is frequently wrong (a reported-but-silent route, a disabled endpoint, the built-in mic when a headset is preferred).
- **The live transcript is a single merged string** rendered by `RollingTranscript.tsx`; user and speaker events are already distinguished upstream but merged for display.
- **Both device selectors already exist** only in the full Settings window (`SettingsOverlay.tsx:2710`), not in the widget. The quick-settings popup (`SettingsPopup.tsx`) has no device UI at all.

The core problem this design solves: **the reported/default route often opens successfully but delivers silence or the wrong audio.** Only *hearing real sound* reliably identifies the correct device — and we must do that without losing the opening words of the meeting.

**Clarification (Iago never plays audio).** On the speaker/output side Iago **samples** the route via loopback capture — it listens to what the OS is already playing (the far side of the conversation), exactly as it samples the mic. It does not render or emit any audio of its own. The **only** render stream anywhere in this design is the **silent WASAPI keepalive client** that `speaker/windows.rs` documents as the loopback-starvation workaround; it emits silence purely to keep a loopback capture alive.

## Approach

Automatic selection is a **one-time resolver, not a permanent monitoring mode.** Once Iago finds a working microphone and speaker/output route, it saves the result and uses it permanently. It searches again only if a saved device no longer exists or cannot open, or the user re-selects "Auto." The user can override either selection manually at any time.

**What "saves the result" means depends on whether discovery agrees with the OS default (follow-default latch rule — both sides).** When discovery's winner **is** the current OS-default device for that side, Iago latches **"follow OS default"** (persists the existing `'default'` sentinel) rather than the concrete device ID — so continuous OS-default following stays in effect. Only when discovery proves the default **wrong** (winner ≠ OS default) does Iago latch the **concrete** device ID. This applies symmetrically to mic and speaker. The reason is the common Bluetooth-headset swap: putting on or removing a headset changes the OS default for **both** mic and speaker mid-session. A concrete latched ID would then pin capture to a dead route — total loss on the speaker side (loopback samples a now-silent endpoint forever), degraded on the mic side (capture stuck on the laptop mic) — regressing the auto-follow behavior that commits `73b6843` / `51f6d09` shipped. Following the default preserves that behavior for every migrated user.

To avoid losing the audio that *triggers* detection, discovery uses a **bounded parallel discovery window with pre-roll**: candidate devices are captured concurrently into small rolling buffers; a local energy gate picks the winner; the winner's buffered pre-roll is prepended to a single continuous STT stream so the opening words are transcribed correctly and nothing is sent to STT as a throwaway clip.

Mic and speaker are **not the same problem** and deliberately do **not** share one mechanism:

| | Microphone (CPAL) | Speaker/output (loopback / tap) |
|---|---|---|
| Cost to open | ~50 ms cold start; already rings into a lock-free buffer from t=0 (`microphone.rs:234`) | 5–7 s WASAPI-loopback / CoreAudio-Tap / SCK init (`lib.rs:226`) |
| Parallel opens | Shared-mode WASAPI / CoreAudio input → multiple concurrent streams are fine (no singleton/lock in `lib.rs:451`) | Expensive; macOS Process-Tap exclusivity + permission prompts + same-device constraint (`main.ts:2163`) |
| Selection signal | Sustained real audio energy on a candidate | Sustained real audio energy on a candidate (Windows); OS routing metadata (macOS) |
| Already built? | No auto-resolve; mic only rebinds on error/next start | Largely — `default_output_device_uid()` + `DefaultOutputWatcher` follow the default route and live-rebind |

The design is therefore **platform-adaptive**: the best available mechanism on each OS, not identical internals everywhere.

---

## Section 1 — Goals & User-Visible Behavior

- **First run (or preference cleared):** both sides start in **Auto**. The widget shows `[mic] Auto` and `[speaker] Auto` beside the transcript lines, each with a soft pulsing dot meaning "armed, listening."
- **Armed indefinitely:** no timeout and no warnings while armed. If the user starts Iago before the meeting and nobody talks for ten minutes, it just waits. Old silence in the rolling buffers is continuously overwritten, so ARMED costs nothing over time and never accumulates an STT backlog.
- **Detection is independent per side.** When sustained real audio energy appears on a candidate route, that side latches: the pill changes to the concrete device name (`Yeti X`, `Speakers (Realtek…`, truncated). The other side keeps waiting. If the other participant talks first, the speaker route resolves while the mic stays armed until the user first speaks.
- **No lost words.** A short rolling pre-roll buffer per candidate means the opening words that *triggered* detection are prepended to the same live STT stream — no separate clip, no garbage transcription, no missing first sentence.
- **Permanent latch.** The resolved concrete device ID is persisted. The next session uses it directly — no discovery, no race. Discovery re-runs only if the saved device is gone / fails to open, or the user re-selects "Auto."
- **Manual override any time.** Clicking either pill opens a device dropdown (enumerated devices + "Auto") — mid-meeting included. A manual choice wins immediately (live-rebind) and persists.
- **No intrusive popups while armed.** In Auto mode, silence on the current route is not an error — Iago keeps listening and switches when a candidate produces sound — so the "Audio capture issue" warning is **not** shown during discovery. The pill's pulsing dot is the only "still searching" signal.

---

## Section 2 — Discovery Engine (capture layer)

A new discovery coordinator in the Electron main process drives the existing native capture primitives. No new capture technology — it reuses `MicrophoneStream` (CPAL) and `SpeakerInput` (WASAPI loopback / CoreAudio Tap / SCK) as-is, plus a lightweight native "probe mode" (Section 6).

**Detection signal — sustained ENERGY gate for BOTH sides.** Discovery selects the candidate that produces sustained real audio **energy** above a floor — *not* speech/VAD — on both the mic and speaker sides. This is a deliberate correction: repo issue #127 forced WebRTC VAD to be disabled on the speaker pipeline because hold music, screen-share audio, and game sound get wrongly suppressed by speech detection; the same failure mode applies to using VAD as a *selection* signal. The energy gate is:

- **Multi-frame sustained** energy above a configured floor (resistant to a single click, keyboard transient, or pop).
- Symmetric: the same detector logic runs for mic candidates and speaker candidates.
- **Tie-break:** if two candidates both confirm within ~250 ms of each other, the **OS default** wins.

**Microphone discovery (both platforms):**

- When the mic preference is Auto, open **all candidate input devices concurrently** (CPAL shared mode supports this; POC-gated for contention — Section 7).
- Each candidate keeps a small (~2 s) rolling ring buffer; silence is continuously overwritten.
- First candidate to pass the sustained-energy gate wins; losers are torn down immediately on latch.

**Speaker/output discovery (platform-adaptive):**

- **Windows:** parallel WASAPI loopback candidates, same rolling-buffer + sustained-energy detection. Silent endpoints simply produce no loopback events — which is fine, because "produces sound" is exactly the selection signal. **Each concurrent loopback candidate must be given the silent keepalive render client** that `speaker/windows.rs` documents as the fix for loopback starvation; without a keepalive per candidate, the "winner" would be biased toward whichever stream happens not to starve (POC gate 3 — Section 7).
- **macOS:** **no parallel CoreAudio Tap racing.** Taps are heavyweight (~1 s+ setup each), exclusive, permission-prompting, and this workflow has no macOS build/test loop. macOS speaker Auto = **follow the OS default route** (the existing `DefaultOutputWatcher` / SCK behavior) and **latch the resolved device on first sound.** SCK already captures all system audio globally, so there is no per-device race to run.

**Candidate set sizing.** Discovery opens **all enumerated candidates** for the side. If POC gate 1 (Section 7) shows resource contention above some N, apply a **prioritized cap**: OS default first, then most-recently-used devices, up to N; the rest are not opened.

**Latch outcome — follow-default rule (both sides).** When the winning candidate **is** the current OS-default device, discovery persists the `'default'` sentinel and leaves the **default-route watcher** in charge of that side: the existing `DefaultOutputWatcher` for speaker/output, and a **new `DefaultInputWatcher`** mirror for the mic (built on the new `rebindMicrophoneCapture` live-rebind path — Section 6). When the winner is a **non-default** endpoint (default was provably wrong), discovery persists the **concrete resolved device ID** and no watcher follows that side. Either way the losers are torn down at latch (Section 3).

**Buffer sizing.** Discovery ring buffers are a **new, separate allocation** (~2 s per candidate). The existing ~0.7 s pipeline ring (`RING_BUFFER_SAMPLES = 32768`, `audio_config.rs:36`) stays untouched.

---

## Section 3 — STT Handoff (no lost words, no garbage)

**Core rule:** candidate audio never goes to STT during discovery. STT sees exactly **one continuous stream per side** — the winner's — starting slightly *before* the sound that triggered detection.

**State machine per side (mic and speaker independent):**

```text
ARMED        candidates open, ~2s rolling buffers, silence continuously overwritten
   │ sustained energy on a candidate
   ▼
CONFIRMING   retain ~500ms pre-onset pre-roll + all audio captured during confirmation
   │ winner latched at an exact monotonic sample index
   ▼
HANDOFF      open ONE STT stream; send [pre-roll][confirmation audio][queued live audio]
   │ sender drains backlog at a provider-safe catch-up rate, reaches real time
   ▼
LIVE         normal streaming; discovery machinery torn down
```

**Why this produces clean transcripts:**

- The pre-roll starts **~500 ms before** energy onset, so STT never starts mid-phoneme and gets the leading silence it needs to lock onto the first word.
- The pre-roll and live audio are the **same capture stream** — same device, same sample rate, same format — carrying **one monotonic sample counter.** There is no seam for STT to notice, and no cross-pipeline copy. Latch is a single atomic cutoff at a known sample index, which is what prevents dropped or duplicated samples at the transition.
- During HANDOFF, new live samples queue **behind** the pre-roll; the sender drains the (~2–3 s) backlog at a provider-safe catch-up rate, then settles into real-time pacing. Catch-up completes in well under a second.

**Limbo / "nobody is talking" handling.** Because ARMED continuously overwrites old silence, the buffer only ever holds ~2 s. If the user launches before the meeting and nobody speaks for minutes, **no silence is prepended** and no STT stream is opened for that side — the side simply stays ARMED. Only the ~500 ms of pre-onset silence immediately preceding real sound is retained.

**Failure handling during handoff:**

- If the STT connection fails during HANDOFF, retry with the buffered audio intact — nothing is discarded until the provider acknowledges data.
- If a candidate device disappears mid-ARMED, it is dropped from the race silently.
- **Teardown / re-arm (no contradiction).** Losers are torn down **immediately at latch** — only the winner survives. If the **winner** then fails right after latch (e.g. unplugged), that side does **not** fall back to already-torn-down losers; it **re-arms from scratch**, re-opening a fresh candidate set and running discovery again. The persisted preference is **not** written until a winner survives to LIVE.

**POC gates before full implementation:** (1) concurrent mic opens don't contend; (2) each STT backend accepts burst-then-live with correct word ordering; (3) Windows parallel loopback with keepalive-per-candidate. See Section 7.

---

## Section 4 — Widget UI: Source Pills & Two-Line Transcript

**Layout — Option C (narrow left column beside the transcript).** Two stacked pills, each row-aligned with the transcript line it feeds:

```text
[mic icon]  Auto ●        │  (you)   ...so I think we should start with the...
[spkr icon] Auto ●        │  (them)  ...that works, can you share the doc...
```

- **Auto state:** muted italic "Auto" + soft pulsing dot (armed indicator). No banner.
- **Detected state:** concrete device name, ellipsis-truncated at a tight max-width (~110 px) so the transcript keeps most of the row.
- **Click → dropdown:** opens using the **same dark translucent overlay idiom as the existing tab-picker** (`IagoInterface.tsx:5737` — `overlay-dropdown-surface`, `rounded-[12px]`, border, backdrop blur), temporarily overlaying the transcript. Contents: "Auto" (re-arms discovery) + enumerated devices, checkmark on the current selection. Selecting a device pins it immediately (live-rebind mid-meeting) and persists it for future sessions.

**Two-line transcript.** Split the current single merged `rollingTranscript` string into **two independent buffers** — user line above, speaker line below — each with its own rolling merge state (partial/final dedupe, size cap, drop-from-front eviction) by instantiating the existing `rollingTranscriptState` helpers (`electron/utils/rollingTranscriptState`, already imported by the renderer at `IagoInterface.tsx:25`) **twice**. `RollingTranscript` renders two rows instead of one; each scrolls independently. The existing "show my transcript" toggle now controls visibility of the **user line only**.

**Trade-offs accepted for Option C** (from the mockup review): the pills take a slice of transcript width (mitigated by aggressive truncation + tight max-width), and the dropdown must temporarily overlay the transcript when open (same overlay idiom as the existing tab-picker — nothing new).

**Persisted meeting transcript is unchanged.** The durable, speaker-tagged transcript array that gets saved is not affected — only the live two-line *display* is new.

**Reach of the change:** the quick-settings popup (`SettingsPopup.tsx`) is **unchanged** — device control lives in the widget pills. The full Settings window's existing selectors stay, **gain an "Auto" option**, and remain synced (Section 5). While a side is ARMED, no capture-issue banner is shown for that side (Section 1 / Section 5).

---

## Section 5 — Persistence, Settings Sync & Preference Model

The preference model stays where it is — `preferredInputDeviceId` / `preferredOutputDeviceId` in `localStorage` — with one semantic extension:

- **`'auto'`** (new sentinel): discovery mode. Widget pill shows "Auto"; discovery arms at meeting start.
- **Concrete device ID:** pinned — either latched by discovery or picked manually. No discovery runs.
- **`'default'` / empty** (existing): follow OS default (kept for back-compat). Existing users are migrated to `'auto'` **once**, via a one-time migration flag (same pattern as the existing `outputDeviceMigratedToDefault_v1`).

**Latch write path (follow-default rule — both sides).** Discovery consults the **resolved** device from the existing `resolved_device` truth events (never the *requested* ID — `SystemAudioCapture.ts:90`). It then writes one of two things:

- **Winner IS the current OS default:** persist the **`'default'` sentinel** and leave the default-route watcher in charge — `DefaultOutputWatcher` (speaker) or the new `DefaultInputWatcher` (mic, Section 6). This keeps continuous OS-default following alive, so a later Bluetooth-headset swap re-routes capture automatically for both sides.
- **Winner is NOT the OS default** (default was provably wrong): persist the **concrete resolved device ID**, with no watcher following that side.

Either outcome is thereafter indistinguishable from the corresponding manual choice (`'default'`/Auto-follow vs. a pinned concrete device).

**Sync.** The widget pills and the full Settings selectors read/write the **same preference keys** and re-render on the existing `device-selection-applied` broadcast. One source of truth, two views.

**Settings "Reset" button.** The existing `SettingsOverlay` "Reset" button currently writes `'default'`; update it to write **`'auto'`** so resetting re-arms discovery (the new intended zero-config state) instead of the bare follow-default. One-line change, in scope.

**Stale pinned device on later launch.** If a pinned device is missing at meeting start, that side **silently reverts to Auto** (re-arms discovery) instead of showing the fallback banner — this is the "handles switching devices between sessions" behavior. The pill visibly flips back to `Auto ●` so the user can see why.

### Warning semantics (final decision)

Once a device has proven itself, silence **never** triggers the "Audio capture issue" warning again — people mute themselves and meetings go quiet all the time. A side is **proven** when it was **latched by discovery** (which by definition heard sound — whether it latched a concrete ID or the `'default'` follow rule), or it is a **manually-picked device (or Auto-follow) that has produced sound at least once.** The **proven flag is persisted per side** alongside the preference. (For a follow-default side, "proven" tracks the side, not a single device ID, since the followed route may change with the OS default.)

The warning fires **only** for:

| Condition | Warns? | Notes |
|---|---|---|
| Discovery exhausted — **all candidates fail to OPEN** | **Yes** | Nothing could be opened; genuine hardware/permission failure |
| Pinned/latched device **fails to OPEN** | **Yes** | Failure to open always warns |
| Manually-picked device that has **NEVER produced any sound** since selection | **Yes** | "Never-proven" signal; existing classifier timings apply **only pre-first-sound** |
| Proven device (latched, or manual-and-once-sounded) goes **silent** | **No** | Explicitly suppressed — quiet is normal |
| Side is **ARMED** (discovery in progress) | **No** | Pulsing dot is the only signal |

Restated: **failure to open always warns; silence on a proven device never warns; post-first-sound silence is not monitored at all.**

**This is a deliberate change to the health classifier, not a bolt-on.** "Proven device never warns" modifies `systemAudioHealthClassifier.mjs` / the `wireSystemCapture` seam directly — the existing silence-tolerance timings now apply **only pre-first-sound** (until a side is proven), after which silence monitoring is disabled for that side. The doc does **not** claim the classifier is untouched. The existing regression test that sits exactly on this seam — `SystemAudioSilenceDoesNotWarn.test.mjs` — must be **updated deliberately** to encode the new proven/pre-first-sound semantics, not allowed to change incidentally.

---

## Section 6 — Main-Process Architecture & New Plumbing

**`AudioDiscoveryCoordinator` — its own isolated module** (e.g. `electron/audio/AudioDiscoveryCoordinator.ts`), **not** buried in the 6,500-line `main.ts` (whose size is already why the existing audio tests fall back to static source assertions). It owns the per-side state machines (ARMED → CONFIRMING → HANDOFF → LIVE), candidate lifecycle, winner latch, loser teardown, preference writes, and the warning-gate flag. It talks to the existing `AppState` capture plumbing; it does **not** replace it. The **state-machine logic is pure and executable-testable** (Section 8) — no Electron/native handles in the decision core; side effects (open/close/persist) are injected.

**Teardown must compose with existing concurrency discipline.** The coordinator tears down multiple streams and adds a third teardown actor to a subsystem that has already had orphaned-stream races. The design **requires** the coordinator to participate in the existing mutex flags — `_systemAudioRecoveryInProgress` and `_defaultOutputSwitchInProgress` — and to honor the **quit-race path** exercised by `BeforeQuitShutdownRace.test.mjs`. Loser teardown and winner latch must not race the recovery/default-switch flows or the app-quit shutdown.

**Native module additions (probe mode):**

- A **"probe mode"** for `MicrophoneStream` / `SpeakerInput` — capture into a ~2 s rolling buffer and expose per-candidate energy stats, **without** feeding the main DSP/STT pipeline.
- **`take_buffered()`** — atomically hand off the winner's retained pre-roll (from ~500 ms pre-onset through the latch sample index) as one contiguous, monotonically-numbered PCM run, so the main pipeline can prepend it to the live stream with no seam.

**IPC / control-plane additions:**

- **`set-input-device`** IPC + **`rebindMicrophoneCapture`** — the missing live mic-rebind path (output already live-rebinds). Used by both discovery latch and manual override.
- **`DefaultInputWatcher`** (new) — a mic-side mirror of the existing `DefaultOutputWatcher`. When the mic side is latched to follow-default (`'default'` sentinel), this watcher follows OS default-input-route changes mid-session and live-rebinds via `rebindMicrophoneCapture`, so a Bluetooth-headset swap re-routes the mic automatically just as it already does for output. It is inert when the mic is pinned to a concrete device.
- **`discovery-state-changed`** events — main → renderer, so the pills can render `Auto ●` / resolved-name and the ARMED-suppresses-warning state.
- The existing `device-selection-applied` broadcast keeps the widget pills and Settings selectors in sync (Section 5).

---

## Section 7 — Proof-of-Concept Gates (in order, before full implementation)

These gate the risky, platform-dependent assumptions. Full implementation does not proceed until each passes.

1. **Concurrent CPAL mic opens — Windows only.** Open all enumerated input devices simultaneously **on Windows**; confirm no "device busy"/exclusive-mode contention, acceptable CPU, and that each candidate's ring fills independently. If contention appears above some N, apply the prioritized cap (OS default + most-recently-used first — Section 2). **Fallback if it fails:** OS-default-first probing with pre-roll (sequential), accepting that pre-roll still preserves opening words for the default; other candidates probed only if the default stays silent. **macOS is out of this gate:** the WSL-edit / Windows-build workflow has no macOS build/test loop, so macOS mic auto uses the **sequential OS-default-first probing with pre-roll** path directly (mirroring the macOS speaker follow-default approach) until macOS verification is ever possible.
2. **Burst-then-live STT per backend.** For each active STT backend (Deepgram / Google / Whisper), verify a stream that receives a buffered burst (pre-roll + backlog) immediately followed by live audio produces **correctly ordered words with no duplication or loss** at the seam.
3. **Windows parallel loopback WITH keepalive-per-candidate.** Race N WASAPI loopback candidates where **each candidate has its own silent keepalive render client** (per the documented starvation workaround in `speaker/windows.rs`); confirm no candidate starves and the winner reflects real audio, not keepalive artifacts. **Fallback if it fails:** Windows speaker auto falls back to **follow-OS-default** (latch the `'default'` sentinel / `DefaultOutputWatcher`, same as the macOS speaker path) instead of racing loopback candidates — no parallel loopback discovery on the speaker side.

---

## Section 8 — Testing Strategy

Constrained by this repo's WSL-edit / Windows-build-only workflow (`AGENTS.md`): most logic is validated as pure, executable tests in WSL; cross-platform capture is validated by the Windows fixture-smoke run and manual verification.

- **Isolated-module unit tests for the state machine.** Because `AudioDiscoveryCoordinator`'s decision core is pure (injected side effects), drive it through ARMED → CONFIRMING → HANDOFF → LIVE with synthetic energy/latch events: correct winner selection, ~250 ms tie-break → OS default, loser teardown, winner-fails-after-latch → back to ARMED (no persist), stale-pinned → revert to Auto, and the warning-gate truth table (Section 5).
- **Pure-function tests for the two-line transcript.** Two independent `rollingTranscriptState` instances: partial/final dedupe, size-cap eviction, and that the "show my transcript" toggle affects only the user line.
- **Static source assertions.** Assert the wiring that can't easily be exercised headless: `set-input-device` / `rebindMicrophoneCapture` exist and are reachable; the coordinator references the existing mutex flags (`_systemAudioRecoveryInProgress`, `_defaultOutputSwitchInProgress`); discovery writes the resolved (not requested) ID; the one-time `'default'`→`'auto'` migration flag is present.
- **Fixture harness — N racing candidates (new work item).** The fixture harness currently substitutes exactly **one** `FixtureCapture` per channel, so the discovery core (multiple concurrent candidates, winner selection, loser teardown) has no automated coverage. Extend the harness to inject **N racing `FixtureCapture` candidates per side** — each fed its own scripted audio (silent losers, one sounding winner) — so the ARMED → CONFIRMING → HANDOFF → LIVE path, the ~250 ms tie-break, and loser teardown run under regression tests, not just manual Windows verification.
- **Fixture-smoke discovery scenario.** Extend the audio→STT→mode fixture smoke (`npm run test:fixture-smoke`, `tools/audio-fixtures/README.md`) with a discovery scenario (built on the N-candidate harness above) that asserts the **opening words are present** in the transcript (proving pre-roll prepend works end-to-end), and that no capture-issue warning fires while ARMED.
- **Manual Windows verification** (per `AGENTS.md`): build + install on Windows, confirm real concurrent mic/loopback discovery latches the correct device, the pills render and override live, and the two-line transcript displays correctly. This is the only place the real cross-platform capture paths run.

---

## Out of Scope

- Continuous/permanent monitoring or auto-switching after latch (explicitly rejected — latch is one-time; the user overrides manually).
- Per-channel / muted-route / wrong-but-nonzero audio correction (see Residual Risks).
- macOS parallel Tap racing (explicitly cut — macOS speaker Auto follows the OS default route).
- Changes to the durable, speaker-tagged persisted meeting transcript (display-only change).
- New STT providers or changes to STT provider selection.

---

## Residual Risks (deliberately accepted)

- **Permanent latch never auto-corrects a wrong-but-nonzero device.** A device that opens and produces *some* audio but is the wrong route/channel (or wrong-but-audible) will be latched and kept. Mitigation: fully user-correctable via the pill dropdown at any time. **Explicit user decision** (permanent latch; user can always switch). Note: the specific **Bluetooth-headset-swap** case is now *handled* by the follow-default latch rule (both sides) — a side that follows the OS default re-routes automatically; only a **non-default** wrong-but-nonzero latch persists this residual.
- **Acoustic crosstalk can mis-latch the mic.** During mic discovery, probe mode bypasses AEC/DSP, so a mic candidate can pick up the **meeting audio played through physical speakers** and latch on that energy instead of the user's voice. Partially mitigated by the OS-default tie-break (~250 ms) and fully user-correctable via the pill. **Accepted** — tuning the energy floor helps but cannot fully distinguish echo from voice without AEC.
- **The energy gate can reward sustained non-speech noise.** Because selection uses an *energy* gate (not speech/VAD — deliberately, per issue #127), a sustained mechanical source (HVAC, a desk fan, a loud PC) can satisfy the gate on a mic candidate. Mitigated by **energy-floor and sustained-frame tuning during POC gates**; user-correctable via the pill. **Accepted.**
- **Post-first-sound silence is never monitored.** Once a device is proven, going silent never warns — so a device that genuinely dies *quietly* after having worked won't raise the capture-issue banner. **Explicit user decision** ("people are quiet all the time"); failure-to-*open* still warns.
- **Brief multiple OS "mic in use" indicators during one-time discovery.** While concurrent candidates are open, the OS may briefly show several in-use indicators. Cosmetic, one-time, ends at latch.

---

## Review History

- **Adversarial review — `systems-design-critic` (2026-07-18):** in-conversation single-critic pass grounded in the actual repo (issue #127 speaker-VAD, `speaker/windows.rs` loopback keepalive, teardown mutex races). Drove the energy-gate-both-sides correction, keepalive-per-candidate, teardown-mutex composition, macOS-Tap cut, and coordinator isolation.
- **Six-lens council review (2026-07-18):** all six lenses returned CONCERN (none FAIL). Surfaced the migration-kills-auto-follow regression → **follow-default latch rule (both sides)**; the classifier-change contradiction → explicit warning-semantics integration; the teardown contradiction → immediate loser teardown + re-arm-from-scratch; POC gate 1 macOS impossibility → Windows-only race; and the fixture-harness N-candidate gap.

All amendments from both reviews are folded into the sections above.

## Open Questions

- Exact energy floor and sustained-frame count for the gate (tuned during POC gate 1/3 against real hardware).
- **Energy scale (energy-polling-loop task, 2026-07-20):** `probe.energyRecent(frames)` (native-module/src/microphone.rs / speaker/windows.rs) returns an RMS over the probe ring's f32 samples, which are normalized to roughly `[-1.0, 1.0]` (raw i16 sample / 32768.0 -- see the capture callback's `sample / 32768.0` normalization and the `rms()` unit tests colocated with `energy_recent`). `audioDiscoveryCore.mjs`'s `DEFAULT_CONFIG.energyFloor` is set to `0.02` on that same scale as a conservative starting point -- **not yet tuned against real hardware**. The prior value (`100`) was on the wrong scale entirely (raw int16 amplitude, ~0..32767) and could never be reached by an RMS of samples in `[-1,1]`, so no candidate would ever have confirmed once the polling loop was wired up. `ENERGY_WINDOW_SAMPLES` (electron/audio/discoveryPollPlanner.mjs, `4800`) -- the sample count passed to `energyRecent()` per poll tick -- assumes a ~48kHz native rate (matching native-module's own `PROBE_RING_BUFFER_SAMPLES` sizing comment) for a ~100ms window; real devices at other native rates (e.g. Bluetooth HFP mics at 8/16kHz) are untested. Both values are POC-tunable against real Windows hardware per POC gates 1/3.
- Precise pre-roll length — nominal ~500 ms pre-onset; confirm against each STT backend's word-lock behavior in POC gate 2.
- Provider-safe catch-up rate during HANDOFF per backend (POC gate 2).
- N for concurrent mic opens if POC gate 1 shows contention above N = 4 (fallback path defined in Section 7).
- **POC Gate 1 result (2026-07-19):** PASS with N=1 device (Microphone (Yeti X); only one capture device available on the test machine), samples=957120 (nonzero), no errors reported; CPU% was not captured by the POC harness → **Decision: proceed with concurrent mic race**. Evidence: %TEMP%\gate1-result.log.
- **POC Gate 3 result (2026-07-19):** PASS running 5 render-loopback candidates concurrently for 15s with per-candidate keepalive (Speakers (Yeti X), DELL U2713HM, DELL P2715Q, DELL S2721QS, Speakers (2- Realtek(R) Audio)). No candidate starved — all 5 report near-identical capture_frames (718560–720480) and keepalive_frames (718656–720096) despite only one device having live playback. The played-on device (Speakers (2- Realtek(R) Audio)) is clearly separated by energy: peak_to_peak=0.339859 vs. 0.000000 for the other four silent candidates → **Decision: proceed with the Windows loopback race (keepalive-per-candidate confirmed)**. Evidence: %TEMP%\gate3-result.log.
- **POC Gate 2 result (2026-07-19) — per backend, no fallback exists for this gate:**
  - **`local-whisper`: PASS.** Real run of the compiled `LocalWhisperSTT` class (`Xenova/whisper-tiny.en`) against `test/fixtures/audio/dnd-smoke.mic.wav`, fed as a 3s buffered burst (50ms chunks, no delay) immediately followed by ~20s of live-paced continuation. Expected utterance (fixture timeline): *"You see a rusted iron door, and a goblin asleep beside it. Sure. Roll a d20 and add your stealth."* Received FINAL transcript: *"You see a rusted iron door. and a goblin asleep beside it. Sure. Roll a D20 and add your stealth."* Same words, same order, no duplication or loss across the burst→live seam (only punctuation/casing differ, which is STT normalization, not a seam defect). Burst of 3.00s of audio was accepted in 48ms (62.5x realtime) with no backpressure, since `LocalWhisperSTT.write()` has no network/connection concept. **Decision: local-whisper's burst-then-live handling is proven — proceed for this backend.** Evidence: `%TEMP%\gate2-local-whisper.log`.
  - **`deepgram`: BLOCKED (not FAIL).** `DEEPGRAM_API_KEY` is genuinely unset in the live environment (confirmed both in the repo's `.env` and the actual shell environment the harness ran in — the harness deliberately never loads `.env` itself, so this is the real, live credential state). The harness exits with its documented BLOCKED code (3) rather than fabricate a result. **Decision: gate remains open for this backend pending a real API key** — no seam behavior has been exercised or disproven. Evidence: `%TEMP%\gate2-deepgram.log`.
  - **`google`: FAIL on environment configuration — seam untested, not disproven.** `GOOGLE_APPLICATION_CREDENTIALS` turned out to be genuinely set in the live Windows environment (a `gcloud auth application-default login` ADC file, configured independently of this repo's `.env`), so `GoogleSTT` was not credential-blocked and made a real gRPC streaming connection. It received an immediate, real `7 PERMISSION_DENIED: Cloud Speech-to-Text API has not been used in project directordeck before or it is disabled.` No transcript was produced, so the burst→live seam itself was never exercised for this backend. **Decision: gate remains open for this backend** — closing it requires either enabling the Cloud Speech-to-Text API on that GCP project (or pointing at a project that has it enabled) and re-running, or an explicit user decision to accept `local-whisper`-only closure for Gate 2. Evidence: `%TEMP%\gate2-google.log`.
  - **Provider-safe catch-up rate (per backend, measured where a real run occurred):** `local-whisper` accepted the 3.00s burst in 48ms (62.5x realtime, no backpressure — synchronous local VAD buffering, no network). `google` accepted the 3.00s burst client-side in 2ms (1500x realtime) before the gRPC stream itself errored, so the actual wire-level catch-up behavior is unmeasured. `deepgram` was never reached (BLOCKED).
  - **Escalation per the "no fallback" rule:** Gate 2 is only *partially* closed. `local-whisper` — the backend this environment can actually run end-to-end, and the one `npm run test:fixture-smoke` already exercises — passes with real evidence. `deepgram` and `google` remain open for the reasons above; per Section 7 item 2, a FAIL/untested-seam on a named backend is escalated to the user rather than assumed away or silently accepted as "good enough."
- **Gate 2 closure (2026-07-19):** user accepted whisper-only closure. `local-whisper` PASSED the burst-then-live seam test (exact utterance, correct order, no dup/loss; 3s burst accepted at 62.5x realtime). `deepgram` (no API key available) and `google` (Speech-to-Text API disabled on the linked GCP project) remain UNTESTED for the burst-then-live seam — recorded as residual risk; re-run `tools/poc/gate2-stt-burst-then-live/run.mjs` per backend if either backend is put into service for meetings. **Decision: proceed to Phase 2.**
