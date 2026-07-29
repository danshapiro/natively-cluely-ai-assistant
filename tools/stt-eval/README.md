# stt-eval — STT provider evaluation harness

Compares the STT providers iago can use, on real meeting audio:
**gpt-realtime-whisper** (OneCLI gateway WS), **Deepgram nova-3** (batch + streaming),
**parakeet-tdt-0.6b-v3** and **nemotron-speech-streaming-en** (local, onnx-asr).
Produces WER (vs an LLM-adjudicated gold), latency, RTF, and cost tables.

## PRIVACY — read first

The corpus audio and EVERYTHING derived from it (transcripts, gold, report,
excerpt lists, speaker names) is private. All outputs go to `/tmp/stt-eval/`
(override: `STT_EVAL_OUT`). **Never commit anything from there.** The corpus
location is referenced only via `STT_EVAL_AUDIO_DIR`
(default: `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`).
Committed docs may contain counts and methodology only. Never print or copy
`aoc_` gateway tokens or the Deepgram key
(`~/.iago-stt-eval-keys.env`, override: `STT_EVAL_KEYS_FILE`).

## Prerequisites

- OneCLI gateway running (dashboard 127.0.0.1:10254, proxy 10255). There is
  deliberately NO `OPENAI_API_KEY` — the gateway is the only OpenAI path.
- `ffmpeg`/`ffprobe`, `python3`, Node 22, repo `node_modules` (run from repo root).

## Run order (from the repo root)

    bash tools/stt-eval/setup.sh                    # venv + sanity checks
    node tools/stt-eval/lib/gateway.mjs --probe     # gateway reachable?
    node tools/stt-eval/extract-clips.mjs           # 3 x 15-min excerpts -> /tmp (once; slow mount)

    # accuracy legs (idempotent; --force to redo)
    for c in clip1 clip2 clip3; do node tools/stt-eval/run-grw.mjs --clip $c --mode accuracy; done
    for c in clip1 clip2 clip3; do node tools/stt-eval/run-deepgram.mjs --mode batch --clip $c; done
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model nemotron   # N/A allowed

    # latency leg (clip1, real-time)
    node tools/stt-eval/run-grw.mjs --clip clip1 --mode latency
    node tools/stt-eval/run-deepgram.mjs --mode stream --clip clip1

    # gold + report
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py
    # -> /tmp/stt-eval/report.md

## Local streaming legs

Three additional $0 legs evaluate LOCAL STREAMING (not just local batch); all
record spend-ledger entries at $0 so the cost table stays complete.

- **Leg A — `parakeet-stream`** (parakeet-tdt-0.6b-v3 CHUNKED-STREAM): a
  deliberate replication of winpepper's documented-broken chunked-TDT streaming
  attempt (2 s windows, cross-chunk encoder/decoder state carry, running mel
  normalization, RMS silence gate), run to test whether the blank-collapse
  failure reproduces here. Output is scored as-is — a `degenerate` honesty flag
  in the meta marks clips where post-first chunks collapse to zero tokens, and
  the report prints the counts; streamed output is never silently substituted
  with batch.
- **Leg B — `nemotron-stream`** (nemotron-speech-streaming-en STREAM): true
  cache-aware streaming via sherpa-onnx using the 1120ms int8 export
  (`att_context_right=13`, winpepper's production lookahead: ~1.04 s
  algorithmic right-context), downloaded to `/tmp/stt-eval/models/`.

Commands (from the repo root; sherpa-onnx is Leg B's runtime):

    /tmp/stt-eval/venv/bin/pip install sherpa-onnx
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest|--smoke|--mode accuracy|--mode latency --clip clip1
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest|--smoke|--mode accuracy|--mode latency|--mode parity

### Leg C — parakeet-buffered-stream (buffered sliding-window re-decode)

parakeet-tdt-0.6b-v3 used only in its proven regime: an 18 s rolling window is
batch re-decoded as audio arrives (adaptive cadence, >= 2 s new audio per
decode) and text commits via LocalAgreement-2 stable-prefix agreement between
consecutive decodes (1.5 s holdback; window start slides only over committed
audio; hard lag-abort guard). This replaces the DEGENERATE cache-carry Leg A
approach, which is kept in the report as the negative baseline. Trades commit
latency for batch-grade accuracy by construction.

    # accuracy (all 3 clips, REAL-TIME PACED — ~47 min unattended)
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --mode accuracy
    # latency (clip1, ~15.5 min)
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --mode latency
    # smoke (first 60 s of clip1, fast-fed)
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --smoke

Adds to the report: WER/parity/proper-noun rows plus commit-lag (median/p90 ms
from a word's audio position to committed text — approximated via window
bookkeeping, not forced alignment) and achieved decode cadence.

Metrics these legs add to the report:

- **Streamed vs own-batch parity**: WER of each leg's streamed output against
  the SAME model's batch output — separates "streaming implementation broke the
  model" from "the model is just weaker".
- **Local streaming latency** (clip1, real-time 50 ms-frame paced feed, n=1):
  time-to-first-interim, post-stop latency (stop speaking -> final text,
  winpepper's primary dictation metric), and feed RTF. feed RTF (CPU) is
  process-CPU-seconds/audio-seconds (thread-aggregated); feed RTF (wall) ~= 1
  is the real-time-viability signal.
- **Pacing-independence protocol**: clip1 is streamed real-time paced and
  compared to the same model's batch output (`--mode parity`); only if parity
  WER is ~0 are clips 2-3 fed faster than real time for accuracy, so the
  accuracy rows remain valid streaming numbers.

## Budget

Hard cap **$5.00**, enforced before every paid call via the durable ledger
`~/.local/state/stt-eval/spend.jsonl` (kept OFF /tmp so a wipe can never reset the
cap; `STT_EVAL_OUT` relocates it for tests). Rates: gpt-realtime-whisper $0.017/min;
nova-3 $0.0077/min (English list rate — promos exist but the ledger never relies on
them); locals free; judge tokens estimated via
`STT_EVAL_JUDGE_USD_PER_MTOK_IN`/`_OUT` (defaults $5/$30 per Mtok, gpt-5.6-sol
standard tier). A full run costs ~$3.50-4.50.

## Design notes

- gpt-realtime-whisper uses the SAME session shape as production
  (`electron/audio/OpenAIStreamingSTT.ts`): `session.update` type `transcription`,
  `audio/pcm` @ 24 kHz, `delay: low`, `language: en`, no `turn_detection`; manual
  `input_audio_buffer.commit` every ~9 s of audio with a >=100 ms commit guard.
- Accuracy legs stream at 8x pace; the latency leg is real-time (pace 1).
- Gold: per 180 s window, all provider outputs + the time-matched Google-Meet
  reference slice are reconciled by gpt-5.6-sol (`reasoning_effort: medium`,
  no-invention rule, responses cached under /tmp). The Google reference is
  machine ASR — one adjudication voice, not ground truth.
- WER: jiwer over identically normalized text (lowercase, punctuation stripped,
  whitespace collapsed, standalone digits spelled out). Proper-noun recall is
  reported separately (fantasy vocab is a brutal test; gpt-realtime-whisper has
  no prompt steering).
- Local models transcribe in 30 s chunks (boundary words may split — caveat in
  the report). nemotron may be reported N/A if onnx-asr cannot load it.

## Tests

    node --test "tools/stt-eval/__tests__/*.test.mjs"
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest

No network, no corpus access in tests. This is tooling — unit-ish sanity only.
