# Audio Fixture Generator

Standalone Node tool (not part of the Electron build — run it in WSL with
plain `node`) that generates paired audio fixtures simulating a two-person
conversation for the test harness:

- `<name>.mic.wav` — the local user's side of the conversation (silence while
  the other person is talking)
- `<name>.speaker.wav` — the remote person's side (silence while the local
  user is talking)
- `<name>.timeline.json` — sidecar describing every turn's speaker, channel,
  text, and start/end offsets (ms) on the shared timeline

Both WAVs are the same total length, 16000 Hz, mono, 16-bit PCM. Speech is
synthesized with OpenAI TTS (`gpt-4o-mini-tts` by default), one distinct
voice per side.

## Usage

```bash
node tools/audio-fixtures/generate.mjs tools/audio-fixtures/scripts/dnd-session.json
node tools/audio-fixtures/generate.mjs tools/audio-fixtures/scripts/team-meeting.json

# custom output directory
node tools/audio-fixtures/generate.mjs tools/audio-fixtures/scripts/dnd-session.json --out-dir test/fixtures/audio
```

Default `--out-dir` is `test/fixtures/audio` (relative to the current working
directory). Fixture outputs (WAVs + timeline.json) are meant to be committed
to the repo — they are the checked-in test fixtures. Only the raw-PCM
snippet cache (`tools/audio-fixtures/.cache/`) is git-ignored.

## Script format

```json
{
  "name": "dnd-session",
  "description": "optional, human-readable",
  "model": "gpt-4o-mini-tts",
  "voices": { "me": "onyx", "them": "nova" },
  "instructions": { "me": "optional style prompt", "them": "optional style prompt" },
  "defaultGapSeconds": 0.8,
  "turns": [
    { "speaker": "me", "text": "...", "pauseAfter": 1.5 }
  ]
}
```

- `speaker`: `"me"` (local user → `mic` channel/file) or `"them"` (remote
  person → `speaker` channel/file).
- `pauseAfter` (optional, seconds): overrides `defaultGapSeconds` for the
  silence gap following that specific turn.
- Per-turn `"instructions"` overrides the per-speaker default from the
  top-level `instructions` map.

## Credentials

TTS calls go through the local **onecli credential gateway** (proven working
mechanism on this machine):

1. `curl http://127.0.0.1:10254/v1/agents` → pick the `isDefault: true` agent
   (or first entry) and use its `accessToken`.
2. Call `https://api.openai.com/v1/audio/speech` through the gateway's MITM
   proxy at `127.0.0.1:10255`, with `Proxy-Authorization: Basic <base64 of
   "x:AGENT_TOKEN">` and a placeholder `Authorization: Bearer` header (the
   gateway injects the real key).

If the gateway isn't reachable, the tool falls back to calling OpenAI
directly using the `OPENAI_API_KEY` environment variable. If neither is
available, it exits with a clear error.

## Caching

Each synthesized snippet (one API call per unique `model|voice|instructions|
text` combination) is cached as raw 24kHz PCM in
`tools/audio-fixtures/.cache/<sha256>.pcm`. Re-running the generator (e.g.
after only tweaking `pauseAfter` values) reuses cached audio and makes no new
API calls. Delete `tools/audio-fixtures/.cache/` to force full regeneration.

## Processing pipeline

1. Fetch (or reuse cached) raw PCM per turn — OpenAI's `response_format:
   "pcm"` is headerless 24000 Hz mono signed 16-bit little-endian.
2. Resample 24000 Hz → 16000 Hz with linear interpolation.
3. Assemble the shared timeline in the sample domain (avoids ms/sample
   rounding drift): 500 ms leading silence, then each turn's audio placed on
   its channel at the current cursor (other channel stays zero-filled for
   that span), cursor advances by snippet length + gap; 2000 ms trailing
   silence appended after the last turn's gap.
4. Write two standard 44-byte-header RIFF/PCM WAV files plus the
   `timeline.json` sidecar.

## Included scripts

- `scripts/dnd-session.json` — ~3 minute D&D session (DM = `me`/`onyx`,
  player = `them`/`nova`). Contains the exact phrases that trigger the app's
  D&D DM-helper dynamic actions (`electron/services/modes/
  factoryModePresets.ts` / `DynamicActionDetector`): "what do I see", "Can I
  do that", "ability check", "DC 15 saving throw", "roll initiative".
- `scripts/team-meeting.json` — ~2 minute two-person project-sync meeting
  with a blocker, a decision, and action items with fixed explicit dates.

## Running fixtures through the app

Dev-only "fixture playback mode" feeds a `.mic.wav` + `.speaker.wav` pair
through the app's REAL STT/meeting pipeline in place of native audio capture,
optionally drives a full meeting end-to-end automatically, and writes every
observable event to a JSONL log. It is entirely opt-in via environment
variables and is completely inert unless `IAGO_FIXTURE_MIC` AND
`IAGO_FIXTURE_SPEAKER` are both set — and only takes effect in an unpackaged
(dev) build, never in a packaged installer/exe.

| Env var | Required | Description |
| --- | --- | --- |
| `IAGO_FIXTURE_MIC` | yes (with `IAGO_FIXTURE_SPEAKER`) | Path to the local-user WAV fixture (16kHz mono PCM16). Substitutes for `MicrophoneCapture`. |
| `IAGO_FIXTURE_SPEAKER` | yes (with `IAGO_FIXTURE_MIC`) | Path to the remote/system-audio WAV fixture (16kHz mono PCM16). Substitutes for `SystemAudioCapture`. |
| `IAGO_FIXTURE_AUTORUN` | no | Set to `1` to automatically activate the mode (if given), start a meeting, wait for both fixtures to finish playing, drain, end the meeting, flush the log, and quit the process (exit code 0 on success, non-zero on error/timeout). Without this, fixture captures are wired in but you drive Start/Stop from the UI yourself. |
| `IAGO_FIXTURE_MODE` | no | A `ModeKind` (e.g. `dnd-dm-helper`, `team-meet`) to activate before starting the meeting. |
| `IAGO_FIXTURE_LOG` | no | Path to the JSONL run log (append mode). Default: `<userData>/fixture-run.jsonl`. |
| `IAGO_FIXTURE_USER_DATA` | no | Override for the isolated userData dir. Default: `<tmpdir>/iago-fixture-userdata`. Fixture runs always get their own userData (own single-instance lock, DB, settings, credentials), so they can run alongside the installed app. Set the `IAGO_FIXTURE_*` variables in the shell, not `.env` — the userData redirect runs before `.env` is loaded. |
| `IAGO_FIXTURE_STT` | no | Forces the STT provider for this run (e.g. `local-whisper`, `openai`) via the same setter the Settings UI uses. |
| `IAGO_FIXTURE_DRAIN_MS` | no | MINIMUM post-playback drain (floor) before ending the meeting. Default `10000`. Actual drain = max(this floor, time until transcript quiescence), capped by `IAGO_FIXTURE_DRAIN_MAX_MS`. |
| `IAGO_FIXTURE_QUIESCENCE_MS` | no | Transcript quiescence window: after playback, keep draining until NO transcript event (interim or final) has arrived for this long — local-whisper lags real time, so a fixed drain can discard its backlog. Default `12000`. |
| `IAGO_FIXTURE_DRAIN_MAX_MS` | no | Overall cap on the post-playback drain, regardless of quiescence. Default `90000`. A `drain_complete` JSONL line records which bound ended the drain (`floor`/`quiescence`/`cap`). |
| `IAGO_FIXTURE_TIMEOUT_MS` | no | Hard timeout for the whole autorun. Default: longer fixture's duration + `120000`. |
| `IAGO_FIXTURE_DISCOVERY_CANDIDATES` | no | JSON manifest activating **discovery-fixture mode** (Task 4.6) -- see below. Requires `IAGO_FIXTURE_MIC`/`IAGO_FIXTURE_SPEAKER` too (fixture mode's base gate). |

### Discovery-fixture mode (N racing candidates)

Auto-mode discovery (`docs/designs/audio-device-auto-selection.md`) drives
native `AudioProbe` objects (`openAudioProbe`), NOT the `FixtureCapture`
class the table above substitutes for `MicrophoneCapture`/
`SystemAudioCapture` -- so exercising the ARMED -> CONFIRMING -> HANDOFF ->
LIVE race under fixtures needed its own seam: `FixtureAudioProbe`
(`electron/audio/FixtureAudioProbe.ts`) duck-types the probe surface
(`play`/`pause`/`energyRecent`/`getSampleIndex`/`takeBuffered`/
`getResolvedDeviceId`) main.ts's discovery path calls, fed by scripted PCM
per candidate.

Set `IAGO_FIXTURE_DISCOVERY_CANDIDATES` to a JSON manifest, one entry per
side (`mic`/`speaker`), each with a candidate list -- exactly one candidate
should carry real (non-silent) audio (the "winner"); the rest are silent
("losers"), exercising loser teardown:

```json
{
  "mic": {
    "winner": "fixture-mic-winner",
    "candidates": [
      { "deviceId": "fixture-mic-winner", "wav": "C:\\repo\\test\\fixtures\\audio\\dnd-smoke.mic.wav" },
      { "deviceId": "fixture-mic-loser-1", "silentMs": 20000 },
      { "deviceId": "fixture-mic-loser-2", "silentMs": 20000 }
    ]
  },
  "speaker": {
    "winner": "fixture-speaker-winner",
    "candidates": [
      { "deviceId": "fixture-speaker-winner", "wav": "C:\\repo\\test\\fixtures\\audio\\dnd-smoke.speaker.wav" },
      { "deviceId": "fixture-speaker-loser-1", "silentMs": 20000 },
      { "deviceId": "fixture-speaker-loser-2", "silentMs": 20000 }
    ]
  }
}
```

- `wav` (absolute path) -- a 16kHz mono PCM16 WAV, loaded via the same
  `parseWavFile` FixtureCapture uses, normalized to `[-1, 1]` float32.
- `silentMs` (default `20000`) -- generates that many milliseconds of
  zero-filled PCM instead of loading a file.
- `winner` is informational only -- the real winner is whichever candidate's
  script actually sustains energy above `audioDiscoveryCore.mjs`'s
  `energyFloor` (0.02 RMS) for `sustainFrames` (3) consecutive poll ticks;
  silent candidates structurally cannot.

When active, `armAudioDiscovery`'s candidate enumeration is replaced by this
manifest's candidate ids (instead of real `AudioDevices.getInputDevices()`/
`getOutputDevices()`), and `discoveryOpenCandidates` opens a
`FixtureAudioProbe` per candidate instead of a native probe.

**HANDOFF continuation (pre-roll, no duplication):** the winner's WAV is
scripted at both layers -- as the probe's ARMED-phase script AND (once
latched) as the `IAGO_FIXTURE_MIC`/`IAGO_FIXTURE_SPEAKER` path for the live
post-HANDOFF capture. To make the pre-roll mechanism a REAL, provable
seam (not vacuously true), the live `FixtureCapture` resumes streaming from
the exact byte offset the winning probe was latched at (`FixtureCapture`'s
new `startOffsetBytes` option, threaded through
`captureFactory.setPendingFixtureStartOffsetBytes`) instead of replaying the
WAV from byte 0 -- so the pre-roll (the probe's `takeBuffered()` output) and
the live continuation are complementary, non-overlapping slices of ONE
timeline, exactly like real hardware. If pre-roll were broken, the opening
words would be genuinely missing from the transcript, not merely duplicated.

**Speaker-side resolution:** `discoveryOpenStt`'s speaker branch only
advances HANDOFF -> LIVE after a `resolved_device` truth event
(`SystemAudioCapture`'s truth-reporting convention) -- `FixtureCapture` does
not normally emit one. Discovery-fixture mode threads the winner's resolved
id through `captureFactory.setPendingFixtureResolvedDeviceId`, and
`FixtureCapture` emits a synthetic `resolved_device` event
(`{ id, usedFallback: false }`) shortly after `start()` ONLY when that id was
explicitly set -- never in a normal (non-discovery) fixture run.

See the "Discovery scenario" section under Smoke test below for the
end-to-end fixture-smoke scenario built on this manifest.

Example (PowerShell, from the Windows build checkout):

```powershell
$env:IAGO_FIXTURE_MIC="test\fixtures\audio\dnd-session.mic.wav"; $env:IAGO_FIXTURE_SPEAKER="test\fixtures\audio\dnd-session.speaker.wav"; $env:IAGO_FIXTURE_MODE="dnd-dm-helper"; $env:IAGO_FIXTURE_AUTORUN="1"; $env:IAGO_FIXTURE_LOG="$env:TEMP\iago-fixture-run.jsonl"; npm start
```

The JSONL log records (one JSON object per line, `ts` + `type` + type-specific
fields): `run_start`, `stt_provider_set`, `mode_set`, `meeting_started`,
`transcript` (finals always; interims sampled), `dynamic_action`,
`capture_complete` (per channel), `playback_complete`, `meeting_ended`,
`run_end` (status + per-speaker transcript totals), and `error`.

## Smoke test (Windows-only)

```powershell
npm run test:fixture-smoke
```

Runs `scripts/fixture-smoke.ps1` from the Windows checkout root: launches the
app hidden in fixture autorun mode against the ~23s `dnd-smoke` fixture
(local-whisper STT, `dnd-dm-helper` mode), waits for the run to complete,
kills the process tree, and verifies the JSONL run log with
`tools/audio-fixtures/verify-run.mjs`. It PASSes only if the run completed
(`run_end` status `ok`), BOTH channels produced final transcripts, both D&D
dynamic actions fired (`dm_scene_break` from "what do I see", `dm_rules_question`
from "can I do that" / "ability check"), and no STT errors were logged — i.e.
the full audio → capture → STT → transcript → mode/dynamic-action pipeline
works end-to-end.

### Discovery scenario (Task 4.7)

By default, `npm run test:fixture-smoke` runs a SECOND, independent app
invocation after the scenario above (pass `-SkipDiscovery` to run only the
original scenario): both sides set to `'auto'` prefs, racing the Task 4.6
N-candidate fixture-discovery manifest (one scripted winner + two silent
losers per side), using the SAME `dnd-smoke.mic.wav`/`dnd-smoke.speaker.wav`
as both the winning candidate's ARMED-phase script AND the post-HANDOFF live
`IAGO_FIXTURE_MIC`/`IAGO_FIXTURE_SPEAKER` continuation (see the "Discovery-
fixture mode" section above for why the live capture resumes from the exact
latch offset instead of replaying from byte 0 -- what makes this a REAL
pre-roll test, not a vacuous one). Its own isolated userData dir and JSONL
log (`%TEMP%\iago-fixture-discovery.jsonl`) keep it independent of the first
scenario's run.

Verified via `tools/audio-fixtures/verify-discovery-run.mjs` (pure assertion
logic in `discoveryAssertions.mjs`, unit-testable headlessly in WSL --
`node --test tools/audio-fixtures/__tests__/discoveryAssertions.test.mjs`):

```bash
node tools/audio-fixtures/verify-discovery-run.mjs <run.jsonl> \
  --expect-latch mic=fixture-mic-winner \
  --expect-latch speaker=fixture-speaker-winner \
  --expect-opening user="you see" \
  --expect-opening interviewer="finally"
```

PASSes only if:

- **(a) correct latch** -- each side's `discovery_latched` event (logged from
  `persistDiscoveryLatch`) names its scripted winner device id, never a
  loser.
- **(b) opening words present** -- each channel's transcript contains its
  known opening phrase from `dnd-smoke.timeline.json` (interviewer/speaker:
  "Finally, we made it to the vault door..."; user/mic: "You see a rusted
  iron door...") -- proving the pre-roll prepend actually carried the onset
  audio into STT, not just that the live capture eventually said the words.
- **(c) no ARMED-window warning** -- no `capture_issue_warning` event
  (logged from `sendAudioCaptureFailed`, the same broadcast point every
  capture-issue warning funnels through) falls between a side's first
  `discovery_state` `ARMED` line and its first `LIVE` line, in JSONL file
  order (design Section 1: "No intrusive popups while armed").

Takes ~2-4 minutes (dominated by app startup + first-run whisper model
download into the isolated fixture userData; subsequent runs reuse it). Both
log paths (JSONL + dev console) are printed on completion. Parameters:
`-Fixture`, `-Mode`, `-Stt`, `-TimeoutMinutes` — e.g. the full ~3min session:
`powershell -File scripts/fixture-smoke.ps1 -Fixture dnd-session -TimeoutMinutes 15`.

This is **Windows-only** (real Electron run with the native audio module
substituted by fixture captures). Unit tests (`npm test`) remain the
WSL-safe flow.

The verifier is standalone (no deps) and can check any fixture run log:

```bash
node tools/audio-fixtures/verify-run.mjs <run.jsonl> \
  --expect-actions dm_scene_break,dm_rules_question --min-finals-per-channel 1
```
