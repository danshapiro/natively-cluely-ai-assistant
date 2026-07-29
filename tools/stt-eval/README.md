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

No network, no corpus access in tests. This is tooling — unit-ish sanity only.
