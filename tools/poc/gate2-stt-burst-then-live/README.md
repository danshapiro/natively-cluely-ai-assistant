# Gate 2: Burst-then-Live STT Seam

⚠️ **NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.**

Answers the question in
[`docs/designs/audio-device-auto-selection.md`](../../../docs/designs/audio-device-auto-selection.md),
Section 7.2: for each active STT backend (Deepgram / Google / Whisper), does a
stream that receives a buffered burst (pre-roll + backlog) immediately
followed by live audio produce **correctly ordered words with no duplication
or loss** at the seam?

## Run

```bash
node tools/poc/gate2-stt-burst-then-live/run.mjs --backend deepgram --wav test/fixtures/audio/dnd-smoke.mic.wav
```

Repeat once per backend under test (`--backend google`, `--backend
local-whisper`, etc.), pointing `--wav` at the same fixture each time so
results are comparable. `--backend` defaults to `deepgram` if omitted. The
harness exits with code `2` if `--wav` is missing or points at a nonexistent
file.

**Before this can produce a verdict:** the real backend-client construction
and the `pushAudio`/`write`/`feed` call in `run.mjs`'s `main()` are marked
`TODO(gate2)` — fill them in using Task 2.1's findings on constructing each
backend's client. The harness must import the **same** backend client class
the Electron app uses (`electron/audio/DeepgramStreamingSTT.ts`,
`electron/audio/GoogleSTT.ts`, `electron/audio/LocalWhisperSTT.ts`, etc.) —
not a reimplementation — so this gate proves something about the real
integration.

## What it does

1. Reads 16-bit PCM samples from the WAV (skips the standard 44-byte
   RIFF/PCM header), assuming 16000 Hz mono (`BYTES_PER_SEC = 32000`; adjust
   if a fixture's actual sample rate differs).
2. Splits the PCM into a ~3s leading **burst** (capped at the clip length for
   short clips) and the remaining **live** continuation.
3. `feedFast(burst, sendFn)` sends the burst in 50ms chunks
   (`BYTES_PER_SEC / 20` bytes each) back-to-back with **no delay** —
   simulating catching the backend up on buffered pre-roll/backlog.
4. `feedRealtime(live, sendFn)` sends the live continuation in the same
   50ms-chunk size, with a **50ms `setTimeout`** between each chunk —
   simulating real-time audio arrival.
5. `onTranscript(text, isFinal)` collects every transcript event as
   `{text, isFinal, t}` and prints `[partial]`/`[FINAL]` lines as they
   arrive, so the seam can be inspected live as well as after the run.
6. Prints the full received transcript at the end for manual
   word-order/duplication/loss inspection against the fixture's known
   utterance.

## PASS criteria

The received transcript **equals the known utterance from the fixture, in
order, with no duplicated or dropped words across the burst→live seam.**

## FALLBACK

There is **NO fallback** for this gate. A FAIL escalates to the user — do
not invent a workaround, silently retry with different chunk/delay
parameters, or treat a partial pass as sufficient.

## Open question: provider-safe catch-up rate

Design doc Open Questions (Section 8): *"Provider-safe catch-up rate during
HANDOFF per backend (POC gate 2)."* — i.e. the rate at which buffered
burst audio can be pushed to a backend without desyncing word timing or
tripping rate limits/backpressure.

**Observed catch-up rate:** TBD — record per backend after running this
harness against the real client (post Task 2.1 wiring), e.g.:

| Backend | Burst seconds | Burst send duration | Verdict |
| --- | --- | --- | --- |
| deepgram | (fill in) | (fill in) | (fill in) |
| google | (fill in) | (fill in) | (fill in) |
| local-whisper | (fill in) | (fill in) | (fill in) |
