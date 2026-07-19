# Gate 2: Burst-then-Live STT Seam

⚠️ **NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.**

Answers the question in
[`docs/designs/audio-device-auto-selection.md`](../../../docs/designs/audio-device-auto-selection.md),
Section 7.2: for each active STT backend, does a stream that receives a
buffered burst (pre-roll + backlog) immediately followed by live audio
produce **correctly ordered words with no duplication or loss** at the seam?

## Task 2.1 findings — active backends and their send entry points

`electron/main.ts` wires STT provider selection with an API-key-gated
fallback chain (grep: `class .*(Deepgram|Google|Whisper|Soniox|Groq).*(Stt|STT|Transcri)`
and the `write(`/`send(`/`push` call sites in `electron/audio/`):

| Backend | Class | Constructor | Credential | Send method | Transcript event |
| --- | --- | --- | --- | --- | --- |
| Deepgram | `DeepgramStreamingSTT` (`electron/audio/DeepgramStreamingSTT.ts`) | `new DeepgramStreamingSTT(apiKey, channel)` | `DEEPGRAM_API_KEY` | `write(chunk: Buffer)` — buffers up to 500 chunks internally until the WS opens, then flushes | `'transcript'` → `{ text, isFinal, confidence }` |
| Google | `GoogleSTT` (`electron/audio/GoogleSTT.ts`) | `new GoogleSTT(label)` | `GOOGLE_APPLICATION_CREDENTIALS` (service-account JSON path) | `write(audioData: Buffer)` | `'transcript'` → `{ text, isFinal, confidence }` |
| Soniox | `SonioxStreamingSTT` (`electron/audio/SonioxStreamingSTT.ts`) | `new SonioxStreamingSTT(apiKey)` | `SONIOX_API_KEY` (via `CredentialsManager.getSonioxApiKey()`) | `write(chunk: Buffer)` | `'transcript'` → `{ text, isFinal, ... }` |
| OpenAI | `OpenAIStreamingSTT` (`electron/audio/OpenAIStreamingSTT.ts`) | `new OpenAIStreamingSTT(apiKey, baseUrl)` | `OPENAI_API_KEY` | (not wired into this harness — see below) | `'transcript'` |
| **Local Whisper** | `LocalWhisperSTT` (`electron/audio/LocalWhisperSTT.ts`) | `new LocalWhisperSTT(modelId)` | **none** — fully local ONNX inference via `@huggingface/transformers` | `write(chunk: Buffer)` | `'transcript'` → `{ text, isFinal, confidence }` |

`main.ts`'s actual selection logic (`~electron/main.ts:1648-1740`): try the
configured cloud provider, and if its API key is absent, **fall back to
`GoogleSTT`** — for every cloud provider, not just its own. `LocalWhisperSTT`
is selected explicitly (`sttProvider === 'local-whisper'`), not as a
fallback target.

**Which backends are ACTUALLY usable in this dev environment (checked
without ever printing the values):** every cloud credential in this
repo's `.env` file (`DEEPGRAM_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`,
`GOOGLE_CLIENT_ID`/`SECRET`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`,
`GROQ_API_KEY`, checked in both the WSL repo and the Windows build
checkout) is still the literal `.env.example` placeholder. The harness
itself never loads `.env` (unlike the Electron app, which loads it at
startup) — it only sees whatever is already in the live process
environment. On the actual Windows machine this harness ran on, that live
environment turned out to have a **real, working `GOOGLE_APPLICATION_CREDENTIALS`**
pointing at a `gcloud auth application-default login` ADC file
(`%APPDATA%\gcloud\application_default_credentials.json`) — set as a
persistent Windows user environment variable, independent of the repo's
`.env`. So `google` was NOT credential-blocked in practice (see the real
run below); `deepgram` genuinely was (`DEEPGRAM_API_KEY` unset in the live
environment, real BLOCKED exit). **`local-whisper`** remains the only
backend that produced a real end-to-end transcript, matching
`tools/audio-fixtures/README.md`'s fixture-smoke default
(`npm run test:fixture-smoke` uses `local-whisper` STT) — it's the only
backend this dev machine has ever actually exercised successfully.

The harness (`run.mjs`) implements a `BACKEND_REGISTRY` for all three of
`deepgram` / `google` / `local-whisper` (Soniox/OpenAI/ElevenLabs were not in
the design doc's named list and were left out to keep the harness's scope
matching Section 7 item 2 exactly) so it's ready to test Deepgram/Google the
moment real keys exist — but this run only exercises `local-whisper` with
real evidence. See "Result" below for exactly what that means for Gate 2's
closure and the escalation this produces.

## Import strategy — the SAME class the app uses, not a reimplementation

The harness imports the compiled backend client straight out of
`dist-electron/electron/audio/<Class>.js` — produced by
**`npm run build:electron`** (esbuild, `bundle: true`, per-file entry
points, `outbase` preserves `electron/...` structure) — the exact same
build output the real Electron app loads. This is **not** a
reimplementation: `LocalWhisperSTT`/`DeepgramStreamingSTT`/`GoogleSTT` are
`require()`'d directly from that compiled output via `createRequire`.

**One documented, harmless deviation:** the harness runs under plain
`node`, not a full Electron process. `LocalWhisperSTT` → `modelManager.ts`
→ `getModelsDir()` does `const { app } = require('electron')` to compute
`app.getPath('userData')` for the model cache directory. Under plain node,
requiring the `electron` npm package returns a path string (not the
Electron API), so destructuring `app` yields `undefined` and
`app.getPath` throws — but this call happens inside a `.then()` on a
promise chain in `configureTransformersCache()` that is already wrapped in
`.catch(() => {})` in production code, **not** something this harness added.
The practical effect: Transformers.js falls back to its own default cache
directory instead of Electron's `userData/whisper-models`. Model download,
inference, VAD, streaming/LocalAgreement-2, and transcript emission are all
byte-identical to production — only the cache *location* differs. This has
no bearing on the burst→live seam behavior gate 2 exists to test.

The harness also deliberately defaults `local-whisper`'s model to
`Xenova/whisper-tiny.en` (39MB) rather than the app's own default
(`Xenova/whisper-small.en`, 244MB) purely to keep first-run download time
reasonable for a spike. Override with `--model` to test the app's actual
default model.

## Run

```bash
# once per Windows checkout, so dist-electron/ exists:
npm run build:electron

node tools/poc/gate2-stt-burst-then-live/run.mjs --backend local-whisper \
  --wav test/fixtures/audio/dnd-smoke.mic.wav
```

Repeat once per backend under test (`--backend deepgram`, `--backend
google`), pointing `--wav` at the same fixture each time so results are
comparable. `--backend` defaults to `deepgram` if omitted. Flags:

| Flag | Default | Notes |
| --- | --- | --- |
| `--wav` | (required) | Path to a mic/speaker fixture WAV |
| `--backend` | `deepgram` | `deepgram` \| `google` \| `local-whisper` |
| `--model` | `Xenova/whisper-tiny.en` | `local-whisper` only |
| `--dist-electron` | `<repoRoot>/dist-electron` | Override the compiled-output location |
| `--drain-ms` | `15000` | Time to wait for trailing finals after `stop()` |

Exit codes: `2` = bad/missing `--wav` or unknown `--backend`; `3` = **BLOCKED**,
the backend's required credential env var is unset or still the
`.env.example` placeholder (the harness never fabricates a transcript/verdict
in this case); `4` = failed to construct the real client (e.g.
`dist-electron/` missing — run `npm run build:electron` first).

## What it does

1. Parses the WAV's **real** RIFF/PCM header (`parseWavHeader`) — sample
   rate, bit depth, channel count, data chunk offset/length — rather than
   assuming 16000 Hz / 16-bit / mono. (This repo's fixtures happen to be
   16000 Hz mono 16-bit today; the harness no longer hardcodes that.)
2. Splits the PCM into a ~3s leading **burst** (capped at the clip length
   for short clips) and the remaining **live** continuation, using the
   real bytes/sec derived from the header.
3. Constructs the **real** backend client (see "Import strategy" above),
   wires its `'transcript'` event to a collector, and calls `start()`.
4. `feedFast(burst, ...)` sends the burst in real-time-equivalent 50ms
   chunks back-to-back with **no delay** — simulating catching the backend
   up on buffered pre-roll/backlog — and times how long that took.
5. `feedRealtime(live, ...)` sends the live continuation in the same
   50ms-chunk size, with a **50ms `setTimeout`** between each chunk —
   simulating real-time audio arrival.
6. Calls `stop()`, then `waitForDrain()` if the client exposes it (as
   `LocalWhisperSTT` does) or a fixed drain delay otherwise, so trailing
   finals aren't cut off.
7. Prints every transcript event (`[partial]`/`[FINAL]`) as it arrives, the
   concatenated FINAL transcript, and — if the fixture has a sibling
   `<name>.timeline.json` (as `tools/audio-fixtures/generate.mjs` writes) —
   the **expected utterance** for that channel, so word-order/dup/loss can
   be checked directly against ground truth.

## PASS criteria

The received FINAL transcript **matches the expected utterance from the
fixture's timeline, in order, with no duplicated or dropped words across
the burst→live seam.** This is a human judgment call the harness supports
with printed evidence — it does not auto-compute a verdict, because
"correctly ordered, no dup/loss" for a real (non-deterministic) STT output
is not a safe string-equality check.

## FALLBACK

There is **NO fallback** for this gate. A FAIL escalates to the user — do
not invent a workaround, silently retry with different chunk/delay
parameters, or treat a partial pass as sufficient.

## Result (recorded 2026-07-19)

See `docs/designs/audio-device-auto-selection.md` Open Questions for the
authoritative per-backend entries. Summary:

| Backend | Status | Evidence |
| --- | --- | --- |
| `local-whisper` | **PASS** | Real run against `test/fixtures/audio/dnd-smoke.mic.wav` via the compiled `LocalWhisperSTT` class (`Xenova/whisper-tiny.en`) — see `%TEMP%\gate2-local-whisper.log`. Expected: *"You see a rusted iron door, and a goblin asleep beside it. Sure. Roll a d20 and add your stealth."* Received FINAL transcript (concatenated): *"You see a rusted iron door. and a goblin asleep beside it. Sure. Roll a D20 and add your stealth."* Same words, same order, no duplication, no loss, across the burst→live seam (burst = first 3s, live = remaining ~20s) — only differences are punctuation/casing (STT normalization, not a seam defect). |
| `deepgram` | **BLOCKED** — not FAIL | `DEEPGRAM_API_KEY` is genuinely unset in the live shell environment (harness doesn't load `.env`) — real exit code 3, see `%TEMP%\gate2-deepgram.log`. Needs a real Deepgram API key to close this gate for this backend. |
| `google` | **FAIL (environment-configuration, not seam)** — real attempt made | `GOOGLE_APPLICATION_CREDENTIALS` turned out to be genuinely set in the live Windows environment (a `gcloud auth application-default login` ADC file, set independent of the repo's `.env`), so the harness was NOT credential-blocked and `GoogleSTT` made a real gRPC connection — see `%TEMP%\gate2-google.log`. It received a real, immediate `7 PERMISSION_DENIED: Cloud Speech-to-Text API has not been used in project directordeck before or it is disabled.` No transcript was produced; the seam itself was never exercised. This is a real, actionable environment gap (enable the Speech-to-Text API for that GCP project, or point at a project that has it enabled) — not a fabricated result and not evidence the seam handling itself fails. |

**Escalation:** per the "no fallback" rule, Gate 2 is only *partially*
closed. `local-whisper` — the one backend this environment can actually run
end-to-end today (and the one `npm run test:fixture-smoke` already
exercises) — passes with real evidence. `deepgram` is blocked on a missing
API key. `google` has working credentials but the linked GCP project
doesn't have the Speech-to-Text API enabled, so its burst→live seam
behavior remains genuinely untested. Both are real, disclosed gaps —
closing them requires either a Deepgram API key, enabling the Speech-to-Text
API on a real GCP project (or pointing at one that already has it), or an
explicit user decision to accept `local-whisper`-only closure for this gate.

## Open question: provider-safe catch-up rate

Design doc Open Questions (Section 8): *"Provider-safe catch-up rate during
HANDOFF per backend (POC gate 2)."* — i.e. the rate at which buffered
burst audio can be pushed to a backend without desyncing word timing or
tripping rate limits/backpressure. The harness prints the burst's wall-clock
send duration and a catch-up ratio (audio-seconds-covered ÷ real-seconds-taken)
for every run.

| Backend | Burst seconds | Burst send duration | Catch-up ratio | Verdict |
| --- | --- | --- | --- | --- |
| local-whisper (Xenova/whisper-tiny.en) | 3.00s | 48ms | 62.5x realtime | PASS (no seam duplication/loss observed) |
| deepgram | n/a | n/a | n/a | BLOCKED (`DEEPGRAM_API_KEY` unset) |
| google | 3.00s | 2ms | 1500.0x realtime | Burst accepted instantly by the local write() call (buffers client-side before the gRPC stream flushes), but the stream itself errored (`PERMISSION_DENIED`, API not enabled) before any transcript came back — catch-up rate for the actual wire/backpressure behavior is unmeasured. |

Note on `local-whisper`'s catch-up ratio: unlike the cloud backends (which
have a real network connection/backpressure to catch up against),
`LocalWhisperSTT.write()` is fully synchronous local VAD buffering with no
connection concept — "catch-up" here just reflects how fast the burst can
be pushed into that buffer, not a provider rate limit. The seam behavior
that matters (correct word order / no dup/loss across burst→live) is
exactly what the PASS result above verifies.
