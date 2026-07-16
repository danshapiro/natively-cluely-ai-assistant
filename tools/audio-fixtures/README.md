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
