# STT Local Streaming Legs Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Extend the STT eval harness (`tools/stt-eval/`) with two LOCAL STREAMING legs — (A) parakeet-tdt-0.6b-v3 chunked-TDT windowed re-decode (faithful replication of winpepper's documented-broken attempt) and (B) nemotron-speech-streaming-en-0.6b true cache-aware streaming via sherpa-onnx — run both against the existing 3 clips + gold, and REDO the report's assessment: does any local streaming option contend for Iago's primary STT slot vs Deepgram nova-3?

**Architecture:** The harness has NO leg interface — legs are standalone scripts communicating through a file contract under `$OUT` (`/tmp/stt-eval`): read `audio/manifest.json`, write `transcripts/<provider>/<clipId>.{txt,meta.json,segments.jsonl}` (+ optional `traces/*.jsonl`). We add two standalone Python scripts (`py/parakeet_stream.py`, `py/nemotron_stream.py`) and extend `py/make_report.py` (provider lists, a new streamed-vs-batch parity table, a local-streaming latency table, rewritten Recommendation). Do NOT resurrect any `providers/` factory pattern (v2 deliberately deleted it). Do NOT touch `py/adjudicate.py`'s `PROVIDERS` list — that invalidates the 15 cached gold prompts and re-spends judge money.

**Tech Stack:** Python 3 in `/tmp/stt-eval/venv` (numpy 2.5.1, onnxruntime 1.28.0, onnx-asr 0.12.0, jiwer 4.0.0 already installed; sherpa-onnx to be installed). ONNX models: HF-cached `istupakov/parakeet-tdt-0.6b-v3-onnx` (already downloaded by the batch leg) and sherpa-onnx nemotron 1120ms int8 export (to download, ~465 MB; 560ms/160ms variants exist as fallbacks). sherpa-onnx 1.13.4 wheel verified installable/importable alongside numpy 2.5.1 (it bundles its own ONNX runtime — the venv's onnxruntime pin does not govern Leg B).

## Global Constraints

- Worktree: `/home/dan/code/iago/.worktrees/stt-local-streaming` — run all commands from this directory unless stated otherwise.
- Python interpreter for ALL harness work: `/tmp/stt-eval/venv/bin/python` (never the system python).
- Output root `$OUT` = `/tmp/stt-eval` (the scripts read env `STT_EVAL_OUT`, default `/tmp/stt-eval`).
- **PRIVACY:** All audio-derived output (transcripts, gold, report.md, traces, meta) stays under `/tmp/stt-eval`. NOTHING derived from the private audio is committed. No transcript text, no speaker names, no D&D campaign proper nouns in committed files OR commit messages. `report.md` is NEVER committed.
- **Budget:** expected spend this run = **$0** (both new legs are local). Local legs record `usd: 0` ledger entries (spend-ledger discipline). Only contingency: gold regeneration via the OneCLI gateway judge, capped at **$2** (overall ledger cap stays $5). Do NOT call the gateway otherwise.
- **FORBIDDEN:** `npm run dist` / `npm run start`; committing anything derived from the private audio; touching product code (`electron/`, `src/`); editing `py/adjudicate.py`'s `PROVIDERS` list.
- **Adjudication interaction (verified in code):** NEVER write `segments.jsonl` under `transcripts/nemotron*/`, and the new REAL nemotron meta files must NOT contain an `na` key (`make_report.py` renders a provider fully N/A if any clip's meta merely CONTAINS that key; `adjudicate.py` skips a provider on the same key-membership test). Once `transcripts/nemotron/` holds real meta, any future `adjudicate.py` run exits FATAL on the missing `segments.jsonl` BEFORE any judge call — safe (no spend, gold cache intact). If gold must ever be regenerated after Task 5, temporarily swap nemotron's meta files for `{"na": "..."}` markers, run adjudicate, then restore.
- No repo TypeScript is touched → npm-test baseline protocol NOT required; `tsc` only needed IF any repo TS is touched (it must not be).
- Model downloads go to `/tmp/stt-eval/models/` (check `df -h /tmp` first; prune `/tmp/stt-eval/tmp/` if free space < 5 GB).
- Commits: conventional commits with trailer `Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>`.
- The eval RUN is part of this task: both legs executed on the 3 clips, outputs verified, report updated, and the final recap must convey the redone verdict with key numbers.

## Prior-run numbers (context for the Recommendation rewrite)

From `/tmp/stt-eval/report.md`: Deepgram nova-3 WER 0.179 mean / 94% proper-noun recall / TTFI −39 ms med / time-to-final 605 ms med (current primary pick); parakeet-tdt-0.6b-v3 BATCH WER 0.185 / 96% PN / RTF 0.244; gpt-realtime-whisper WER 0.303. `transcripts/nemotron/` currently holds only `na` meta files (prior 401 on istupakov's nemotron repo — this plan replaces them via sherpa-onnx).

## File Structure

| Path | Status | Responsibility |
|---|---|---|
| `tools/stt-eval/py/parakeet_stream.py` | Create | Leg A: mel front-end port, RMS gate, running normalizer, windowed re-encode + TDT greedy decoder with cross-chunk state, degenerate/fell-back flags, accuracy + latency modes, `--selftest` |
| `tools/stt-eval/py/nemotron_stream.py` | Create | Leg B: sherpa-onnx model bring-up (1120ms int8 export), fast-fed accuracy decode (= nemotron batch analogue), real-time-paced latency run, pacing-independence parity check, `--selftest` |
| `tools/stt-eval/py/make_report.py` | Modify | `PROVIDERS`/`LABELS` additions, streamed-vs-own-batch parity table, local-streaming latency table, degenerate notes, rewritten Recommendation, `selftest()` additions |
| `tools/stt-eval/README.md` | Modify | Document the two new legs, commands, models, metrics |

Both leg scripts are deliberately standalone single files (harness convention: file contract, no shared leg library; spend/pacer logic is duplicated per script by design, mirroring the existing mjs/py duplication).

**Provider keys and artifact layout** (the file contract all tasks share):

- `parakeet-stream` — Leg A accuracy outputs: `transcripts/parakeet-stream/clip{1,2,3}.{txt,meta.json,segments.jsonl}`
- `parakeet-stream-latency` — Leg A latency run (clip1 only): `transcripts/parakeet-stream-latency/clip1.{txt,meta.json}` + `traces/parakeet-stream-latency-clip1.jsonl`
- `nemotron` — Leg B fast-fed full-clip decode = nemotron's own batch/offline analogue (fills the existing N/A row): `transcripts/nemotron/clip{1,2,3}.{txt,meta.json}`
- `nemotron-stream` — Leg B streaming outputs: clip1 from the real-time run; clips 2–3 per the parity decision (Task 5): `transcripts/nemotron-stream/clip{1,2,3}.{txt,meta.json}`
- `nemotron-stream-latency` — Leg B latency run (clip1): `transcripts/nemotron-stream-latency/clip1.{txt,meta.json}` + `traces/nemotron-stream-latency-clip1.jsonl`

The `-latency` providers are NOT added to `make_report.PROVIDERS` (mirrors the existing `grw-latency` pattern: latency runs must not clobber accuracy artifacts and don't enter WER tables).

**meta.json schema for the new legs** (consumed by Task 6's report code — field names are load-bearing):

```json
{
  "provider": "parakeet-stream",
  "clip": "clip1",
  "model": "istupakov/parakeet-tdt-0.6b-v3-onnx (fp32)",
  "mode": "accuracy",
  "audioSeconds": 900.0,
  "wallSeconds": 123.4,
  "rtf": 0.137,
  "degenerate": true,
  "chunks": 447,
  "zeroTokenChunksPostFirst": 440,
  "streamedTokenCount": 12,
  "subsamplingF": 8,
  "notes": "fp32 ONNX (winpepper's finding was on int8)"
}
```

Latency-mode meta adds: `"ttfiMs"`, `"postStopMs"`, `"feedRtfCpu"` (process-CPU-seconds / audioSeconds), `"feedRtfWall"`. Leg B meta uses `"degenerate": false` always and adds `"parityWerClip1"` (nemotron-stream only) and `"pacing": "realtime" | "fast-fed (pacing-independence verified via clip1 parity)"`.

---

### Task 1: Preflight verification + Leg B model bring-up (`nemotron_stream.py` scaffold)

The sherpa-onnx↔nemotron correspondence is LOAD-BEARING for Leg B and was VERIFIED end-to-end in a disposable sandbox (2026-07-29 load-bearing validation; evidence in the workflow logs' `reports/V1.md`, `V2.md`, `V5.md`): the pip wheel (sherpa-onnx 1.13.4) installs and imports cleanly; the exports download, load via the exact `from_transducer` call below, and decode full 900 s clips through ONE stream with no endpoint resets or truncation. IMPORTANT variant correction: the export names encode the MODEL CHUNK — name = (att_context_right+1)×80 ms, so 160ms↔R=1, 560ms↔R=6, 1120ms↔R=13. winpepper's "160 ms" was its FEED/staging size (a different knob, which we also keep — see `CHUNK_SAMPLES`); its production model ran att_context_right=13 (~1040 ms right lookahead) = the **1120ms** export. Sandbox clip1 measurements (WER vs gold / fast-fed wall RTF): 1120ms 0.1991 / 0.149; 560ms 0.2134 / 0.396; 160ms 0.2630 / 0.922 — 1120ms is best on every axis, both winpepper-faithful AND the model's best case, so it is the primary export: `sherpa-onnx-nemotron-speech-streaming-en-0.6b-1120ms-int8-2026-04-25.tar.bz2` on the sherpa-onnx GitHub releases `asr-models` tag.

**Files:**
- Create: `tools/stt-eval/py/nemotron_stream.py`

**Interfaces:**
- Produces (consumed by Task 5): functions `ensure_model() -> dict` (paths for encoder/decoder/joiner/tokens), `make_recognizer(paths, num_threads=4)`, `decode_fast(rec, samples, on_partial=None)`, `read_wav16k(path) -> np.ndarray float32`, `plan_frames(n_samples, frame=FRAME_SAMPLES)`, `latency_from_events(events)`, `parity_decision(wer_value, threshold=0.01)`; CLI `nemotron_stream.py [--selftest] [--smoke]` only — the run-mode CLI (`--mode accuracy|latency|stream-realtime [--clip clipN]`) and `add_spend_zero(leg, note)` are added by Task 5, so Task 1's `main()` deliberately rejects `--mode` with "not implemented yet".
- Produces (consumed by Task 6): the artifact/meta contract described in File Structure.

- [ ] **Step 1: Verify the eval assets exist (clips, gold, parakeet batch transcripts, disk)**

Run:
```bash
ls -l /tmp/stt-eval/audio/clip{1,2,3}.16k.wav /tmp/stt-eval/audio/manifest.json \
      /tmp/stt-eval/gold/clip{1,2,3}.gold.txt \
      /tmp/stt-eval/transcripts/parakeet/clip{1,2,3}.txt
df -h /tmp | tail -1
```
Expected: all 10 files listed (clips are ~28.8 MB each), free space > 5 GB (last check: 926 GB free).

**Contingency (only if files are missing — as of 2026-07-28 they all exist):**
- Clips missing → `node tools/stt-eval/extract-clips.mjs` (reads `STT_EVAL_AUDIO_DIR`, default `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`; outputs stay in `/tmp`).
- Gold missing → check ledger first (`cat ~/.local/state/stt-eval/spend.jsonl`), then `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py` — HARD CAP $2 for this contingency; if the cached prompts survive it should cost ~$0. Do NOT modify `adjudicate.py`'s `PROVIDERS`.
- Parakeet batch transcripts missing → `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet` (local, free, ~11 min).

- [ ] **Step 2: Install sherpa-onnx into the venv**

Run:
```bash
/tmp/stt-eval/venv/bin/pip install sherpa-onnx
/tmp/stt-eval/venv/bin/python -c "import sherpa_onnx; print(sherpa_onnx.__version__)"
```
Expected: a version ≥ 1.10 prints (1.13.4 verified working in the sandbox validation). (pip install is allowed in `/tmp/stt-eval/venv` per constraints.)

- [ ] **Step 3: Write the failing selftest**

Create `tools/stt-eval/py/nemotron_stream.py` with ONLY the selftest and a main stub (implementation follows in Step 5):

```python
#!/usr/bin/env python3
"""Leg B: nemotron-speech-streaming-en-0.6b TRUE streaming via sherpa-onnx.

winpepper's production streaming path (cache-aware FastConformer-RNNT), replicated
with the sherpa-onnx pre-exported 1120ms-chunk int8 ONNX graphs (att_context_right=13
= winpepper's production lookahead; winpepper's "160 ms" was FEED size, kept below).
Free/local -- records $0 ledger entries only.
Artifacts: transcripts/nemotron/ (fast-fed = its own batch/offline analogue),
transcripts/nemotron-stream/ (streaming), transcripts/nemotron-stream-latency/ + trace.
"""
import json, os, sys, time, wave
from pathlib import Path

import numpy as np

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
MODEL_NAME = "sherpa-onnx-nemotron-speech-streaming-en-0.6b-1120ms-int8-2026-04-25"
MODEL_URL = ("https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
             + MODEL_NAME + ".tar.bz2")
MODELS_DIR = OUT / "models"
SR = 16000
FRAME_SAMPLES = 800          # 50 ms feed frames (winpepper bench methodology)
CHUNK_SAMPLES = 2560         # 160 ms FEED size (winpepper's engine feed cadence; the MODEL chunk, 1120 ms, is baked into the export)
TAIL_PAD_S = 0.8             # trailing silence to flush the final chunk


def plan_frames(n_samples, frame=FRAME_SAMPLES):
    """(offset, length) 50ms frame schedule covering all samples; last frame may be short."""
    return [(off, min(frame, n_samples - off)) for off in range(0, n_samples, frame)]


def latency_from_events(events):
    """Compute latency stats from a list of {t, ev} dicts (t = wall seconds).

    Events: 'feed_start', 'first_interim' (optional), 'last_sample', 'final'.
    Returns dict with ttfiMs (None if no interim) and postStopMs.
    """
    by = {}
    for e in events:
        by.setdefault(e["ev"], e["t"])   # first occurrence wins
    ttfi = (by["first_interim"] - by["feed_start"]) * 1000.0 if "first_interim" in by else None
    post_stop = (by["final"] - by["last_sample"]) * 1000.0
    return {"ttfiMs": ttfi, "postStopMs": post_stop}


def parity_decision(wer_value, threshold=0.01):
    """True -> pacing-independent: fast-fed transcripts are valid streaming outputs."""
    return wer_value < threshold


def selftest():
    # frame schedule math
    fr = plan_frames(2000, frame=800)
    assert fr == [(0, 800), (800, 800), (1600, 400)], fr
    assert plan_frames(800, frame=800) == [(0, 800)]
    assert sum(n for _, n in plan_frames(14400000)) == 14400000  # 15 min fully covered
    # latency computation from synthetic events
    ev = [{"t": 10.0, "ev": "feed_start"}, {"t": 10.5, "ev": "first_interim"},
          {"t": 12.0, "ev": "first_interim"},  # later interims ignored
          {"t": 910.0, "ev": "last_sample"}, {"t": 910.2, "ev": "final"}]
    st = latency_from_events(ev)
    assert abs(st["ttfiMs"] - 500.0) < 1e-6, st
    assert abs(st["postStopMs"] - 200.0) < 1e-6, st
    assert latency_from_events([{"t": 0, "ev": "feed_start"}, {"t": 9, "ev": "last_sample"},
                                {"t": 9.1, "ev": "final"}])["ttfiMs"] is None
    # parity decision
    assert parity_decision(0.0) and parity_decision(0.009)
    assert not parity_decision(0.02)
    print("nemotron_stream selftest OK")


def main():
    if "--selftest" in sys.argv:
        return selftest()
    raise SystemExit("not implemented yet")


if __name__ == "__main__":
    main()
```

- [ ] **Step 4: Run the selftest to verify it passes (pure logic), and that main fails cleanly**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest`
Expected: `nemotron_stream selftest OK`
Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --smoke`
Expected: `SystemExit: not implemented yet` (nonzero exit).

- [ ] **Step 5: Implement `ensure_model`, wav reading, recognizer construction, and `--smoke`**

Add to `nemotron_stream.py` (above `selftest()`):

```python
def ensure_model():
    """Download + extract the sherpa-onnx nemotron 1120ms export; return file paths."""
    d = MODELS_DIR / MODEL_NAME
    if not d.is_dir():
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        tarball = MODELS_DIR / (MODEL_NAME + ".tar.bz2")
        if not tarball.exists():
            rc = os.system(f"curl -fL --retry 3 -o '{tarball}.part' '{MODEL_URL}' "
                           f"&& mv '{tarball}.part' '{tarball}'")
            if rc != 0:
                raise SystemExit(f"model download failed (rc={rc}): {MODEL_URL}")
        rc = os.system(f"tar xjf '{tarball}' -C '{MODELS_DIR}'")
        if rc != 0:
            raise SystemExit("model extraction failed")
    def one(pat):
        hits = sorted(d.glob(pat))
        if not hits:
            raise SystemExit(f"missing {pat} under {d} -- contents: {[p.name for p in d.iterdir()]}")
        return str(hits[0])
    return {"encoder": one("*encoder*.onnx"), "decoder": one("*decoder*.onnx"),
            "joiner": one("*joiner*.onnx"), "tokens": one("tokens.txt"), "dir": str(d)}


def read_wav16k(path):
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2, \
            (w.getframerate(), w.getnchannels(), w.getsampwidth())
        data = w.readframes(w.getnframes())
    return (np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0)


def make_recognizer(paths, num_threads=4):
    import sherpa_onnx
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=paths["tokens"], encoder=paths["encoder"], decoder=paths["decoder"],
        joiner=paths["joiner"], num_threads=num_threads, sample_rate=SR,
        feature_dim=80, decoding_method="greedy_search")


def decode_fast(rec, samples, on_partial=None):
    """Feed all samples through the streaming recognizer as fast as possible.

    Deterministic cache-aware decode of the full clip -- this IS nemotron's
    own batch/offline analogue (same engine, full audio). Returns final text.
    """
    stream = rec.create_stream()
    for off, n in plan_frames(len(samples), frame=CHUNK_SAMPLES):
        stream.accept_waveform(SR, samples[off:off + n])
        while rec.is_ready(stream):
            rec.decode_stream(stream)
            if on_partial is not None:
                on_partial(rec.get_result(stream))
    stream.accept_waveform(SR, np.zeros(int(TAIL_PAD_S * SR), dtype=np.float32))
    stream.input_finished()
    while rec.is_ready(stream):
        rec.decode_stream(stream)
    return rec.get_result(stream).strip()
```

Notes for the implementer (sandbox-validated 2026-07-29 on sherpa-onnx 1.13.4 with the 1120ms/560ms/160ms exports — the exact call above worked first try; the fallbacks below are only for version drift):
- `feature_dim=80` (the wheel default) works with these exports (validated). If construction or the smoke decode fails/garbles on a future version, read the `README.md` inside the extracted model dir and any `*.py` test script the archive ships, and set the documented value. The smoke gate in Step 6 is the arbiter.
- If `from_transducer` lacks a parameter in the installed version, fall back to the `OnlineRecognizerConfig`/`OnlineModelConfig` construction style; keep the same file paths.
- `rec.get_result(stream)` returns a string (validated on 1.13.4); if a future version returns an object, use `.text`.
- Do NOT enable endpoint detection (`enable_endpoint_detection` stays at its default False): the verified full-clip single-stream behavior (no resets/truncation across 900 s) is conditional on endpointing being off.

Wire `--smoke` into `main()` (replace the `raise SystemExit`):

```python
def cmd_smoke():
    paths = ensure_model()
    rec = make_recognizer(paths)
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    wav = manifest["clips"][0]["wav16k"]
    samples = read_wav16k(wav)[: SR * 30]     # first 30 s of clip1
    t0 = time.monotonic()
    text = decode_fast(rec, samples)
    wall = time.monotonic() - t0
    print(f"SMOKE rtf={wall/30:.3f} words={len(text.split())}")
    print(text[:200])
    assert len(text.split()) >= 20, "smoke decode produced implausibly little text"


def main():
    if "--selftest" in sys.argv:
        return selftest()
    if "--smoke" in sys.argv:
        return cmd_smoke()
    raise SystemExit("--mode not implemented yet (Task 5)")
```

- [ ] **Step 6: Run the smoke gate (downloads ~465 MB on first run)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --smoke` (allow ~5 min for download; use a 600 s command timeout)
Expected: `SMOKE rtf=0.xxx words=NN` with NN ≥ 20 and the printed prefix being plausible English speech (do NOT paste more than needed to eyeball it; it is private content — never commit it).

**Fallback ladder (only if this fails after honest debugging of feature_dim/API):**
1. Try the 560ms variant (R=6, ~480 ms lookahead; sandbox clip1 WER 0.2134, RTF 0.396), then the 160ms variant (R=1): same URL with `1120ms` → `560ms`/`160ms`. All three variants were sandbox-validated to download/load/decode on 2026-07-29, so reaching this rung implies environment drift — record the deviation (export used + lookahead) in meta `notes`.
2. If sherpa-onnx genuinely cannot load any nemotron export: build transcribe.cpp — `git clone https://github.com/handy-computer/transcribe.cpp /tmp/stt-eval/build/transcribe.cpp && cd /tmp/stt-eval/build/transcribe.cpp && git checkout v0.1.3 && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j` with GGUF from HF `handy-computer/nemotron-speech-streaming-en-0.6b-gguf` (Q8_0, ~730 MB; NOT `istupakov/` — that was the prior run's 401). Wrap its CLI from `nemotron_stream.py` keeping the same artifact contract. (Web research rated this path doubtful — sherpa-onnx is strongly preferred.)
3. If BOTH fail after honest effort: write `transcripts/nemotron-stream/clip{1,2,3}.meta.json` with `{"na": "sherpa-onnx and transcribe.cpp both failed: <specific reasons>"}`, leave `transcripts/nemotron/` as-is, and proceed with Leg A only. Do not sink unbounded hours — this is the spec's explicit bound.

- [ ] **Step 7: Run selftest once more, then commit**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest`
Expected: `nemotron_stream selftest OK`

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/nemotron_stream.py
git commit -m "feat(stt-eval): nemotron sherpa-onnx streaming leg scaffold with model bring-up

Verified the load-bearing sherpa-onnx <-> nemotron-speech-streaming-en-0.6b
correspondence (1120ms int8 export = winpepper's att_context_right=13
production config) with a 30s smoke decode.

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: Leg A DSP — mel front-end, RMS gate, running normalizer

Pure-numpy DSP for the parakeet chunked leg. The mel front-end must match the batch leg's; **onnx-asr's nemo preprocessing is the reference** — the selftest gates our port against `onnx_asr.preprocessors` output (which includes per-utterance CMVN; we compare after applying whole-utterance CMVN to our raw mels).

**Files:**
- Create: `tools/stt-eval/py/parakeet_stream.py`

**Interfaces:**
- Produces (consumed by Tasks 3–4, same file): `log_mel(samples: np.ndarray) -> np.ndarray [T,128] float32` (raw, UN-normalized); `incremental_mel(kept: np.ndarray, mel_done: int, n_complete: int) -> [n_complete-mel_done,128] float32` (windowed trailing recompute, equal to `log_mel(kept)[mel_done:n_complete]` — exists because full-buffer recompute was benchmarked at ~5.2 s/call at a 900 s buffer, which breaks Task 4's 50 ms pacing); `class RunningNorm` with `.add(frames [T,128])` and `.normalize(frames) -> [T,128] float32`; `class RmsGate(threshold=0.002)` with `.push(buf) -> buf|None`.

- [ ] **Step 1: Write the failing selftest**

Create `tools/stt-eval/py/parakeet_stream.py`:

```python
#!/usr/bin/env python3
"""Leg A: parakeet-tdt-0.6b-v3 chunked-TDT windowed re-decode (winpepper replication).

Faithful Python port of winpepper's ParakeetStreamingSession (documented BROKEN there:
every post-first chunk's joint collapses to blank on the int8 model; we run fp32).
EXPECTED OUTCOME: blank-collapse. The per-clip 'degenerate' honesty flag records it;
streaming output is NEVER silently replaced with batch output.
Free/local -- records $0 ledger entries only.
"""
import json, os, sys, time, wave
from pathlib import Path

import numpy as np

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
SR = 16000
PREEMPH = 0.97
N_FFT = 512
HOP = 160
WIN = 400
N_MELS = 128
CHUNK_MEL_FRAMES = 200        # 2.0 s  (winpepper ParakeetStreamingSession default)
LEFT_CTX_MEL_FRAMES = 100     # 1.0 s, re-encoded every chunk then discarded
RMS_GATE = 0.002
FRAME_SAMPLES = 800           # 50 ms push buffers (winpepper bench)
MAX_TOKENS_PER_STEP = 10


def selftest():
    # --- mel frame count math: frames = len // 160 + 1
    for n in (16000, 16001, 15999, 800):
        assert log_mel(np.zeros(n, np.float32)).shape == (n // HOP + 1, N_MELS), n
    # --- mel parity vs onnx-asr reference. The reference applies masked CMVN: stats over
    #     only the first features_lens = len//160 valid frames (one FEWER than our
    #     T = len//160 + 1), with ddof=1 (see installed numpy_preprocessor.py). The harness
    #     below mirrors that exactly on our raw mels; a full-T/ddof=0 harness produces
    #     max|diff| ~ 2.9 on this signal even when log_mel itself is correct.
    from onnx_asr.preprocessors.numpy_preprocessor import NemoPreprocessorNumpy   # validated on onnx-asr 0.12.0: (1,16000)->(1,128,101); NOT re-exported from onnx_asr.preprocessors
    ref_pre = NemoPreprocessorNumpy("nemo128")
    rng = np.random.default_rng(0)
    sig = (0.1 * np.sin(2 * np.pi * 440 * np.arange(16000) / SR)
           + 0.01 * rng.standard_normal(16000)).astype(np.float32)
    res = ref_pre(sig[None, :], np.array([16000], dtype=np.int64))
    ref = res[0] if isinstance(res, tuple) else res
    ref_len = res[1] if isinstance(res, tuple) else np.array([ref.shape[2]])
    ours = log_mel(sig)                                   # [T,128] raw
    valid = int(ref_len[0])                               # reference masks CMVN to len//160 frames
    mean = ours[:valid].mean(axis=0)
    std = ours[:valid].std(axis=0, ddof=1)
    ours_cmvn = ((ours - mean) / (std + 1e-5)).T[None]    # [1,128,T]
    assert ref.shape == ours_cmvn.shape, (ref.shape, ours_cmvn.shape)
    diff = float(np.abs(ref[0, :, :valid] - ours_cmvn[0, :, :valid]).max())
    assert diff < 0.02, f"mel parity vs onnx-asr failed: max|diff|={diff}"
    # --- incremental mel (Task 4 latency mode): windowed trailing recompute == full recompute
    sig2 = (0.05 * rng.standard_normal(SR * 4)).astype(np.float32)
    full = log_mel(sig2)
    for done, upto in ((0, 3), (3, 50), (50, 201), (201, full.shape[0])):
        inc = incremental_mel(sig2, done, upto)
        assert inc.shape == (upto - done, N_MELS), (done, upto, inc.shape)
        assert float(np.abs(inc - full[done:upto]).max()) < 1e-5, (done, upto)
    # --- running normalizer: after seeing ALL data, matches whole-utterance stats (ddof=1)
    data = rng.standard_normal((300, N_MELS)).astype(np.float32) * 3 + 5
    rn = RunningNorm()
    rn.add(data[:200]); rn.add(data[200:])
    got = rn.normalize(data)
    mean64 = data.astype(np.float64).mean(axis=0)
    var64 = data.astype(np.float64).var(axis=0, ddof=1)
    want = ((data - mean64) / (np.sqrt(var64) + 1e-5)).astype(np.float32)
    assert float(np.abs(got - want).max()) < 1e-4
    # --- running normalizer is running: stats after first add differ from final
    rn2 = RunningNorm(); rn2.add(data[:200])
    assert float(np.abs(rn2.normalize(data[:200]) - rn.normalize(data[:200])).max()) > 1e-6
    # --- RMS gate: drops whole quiet buffers, latches open on first loud one
    g = RmsGate()
    quiet = np.full(800, 0.001, np.float32)
    loud = np.full(800, 0.01, np.float32)
    assert g.push(quiet) is None
    assert g.push(loud) is loud
    assert g.push(quiet) is quiet        # latched: quiet buffers pass afterwards
    print("parakeet_stream selftest OK (dsp)")


def main():
    if "--selftest" in sys.argv:
        return selftest()
    raise SystemExit("not implemented yet")


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Run the selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: FAIL with `NameError: name 'log_mel' is not defined`.

- [ ] **Step 3: Implement `log_mel`, `incremental_mel`, `RunningNorm`, `RmsGate`**

Insert above `selftest()`. Winpepper mel spec (bit-equal batch/streaming there): preemphasis 0.97 applied BEFORE center padding, 256-sample zero pad each side, 400-tap symmetric Hann placed at offset 56 in the 512-sample FFT buffer, power spectrum, Slaney mel bank with Slaney normalization, `ln(mel + 2^-24)` clipped at 1e-30, frames = `len // 160 + 1`:

```python
def _slaney_mel_bank():
    """[N_MELS, N_FFT//2+1] Slaney-scale, Slaney-normalized filterbank (librosa-compatible)."""
    def hz_to_mel(f):
        f = np.asarray(f, dtype=np.float64)
        mel = f / (200.0 / 3.0)
        log_reg = f >= 1000.0
        mel = np.where(log_reg, 15.0 + np.log(np.maximum(f, 1e-10) / 1000.0) / (np.log(6.4) / 27.0), mel)
        return mel
    def mel_to_hz(m):
        m = np.asarray(m, dtype=np.float64)
        f = m * (200.0 / 3.0)
        log_reg = m >= 15.0
        return np.where(log_reg, 1000.0 * np.exp((np.log(6.4) / 27.0) * (m - 15.0)), f)
    n_bins = N_FFT // 2 + 1
    fft_hz = np.linspace(0, SR / 2, n_bins)
    mel_pts = mel_to_hz(np.linspace(hz_to_mel(0.0), hz_to_mel(SR / 2), N_MELS + 2))
    bank = np.zeros((N_MELS, n_bins))
    for m in range(N_MELS):
        lo, ctr, hi = mel_pts[m], mel_pts[m + 1], mel_pts[m + 2]
        up = (fft_hz - lo) / max(ctr - lo, 1e-10)
        down = (hi - fft_hz) / max(hi - ctr, 1e-10)
        bank[m] = np.maximum(0.0, np.minimum(up, down)) * (2.0 / (hi - lo))   # Slaney norm
    return bank.astype(np.float32)


_MEL_BANK = None


def log_mel(samples):
    """Raw (UN-normalized) log-mel features, [T, 128] float32. T = len(samples)//HOP + 1."""
    global _MEL_BANK
    if _MEL_BANK is None:
        _MEL_BANK = _slaney_mel_bank()
    x = np.asarray(samples, dtype=np.float32)
    n_frames = len(x) // HOP + 1
    if len(x):
        x = np.concatenate([x[:1], x[1:] - PREEMPH * x[:-1]])
    x = np.pad(x, (N_FFT // 2, N_FFT // 2))
    win = np.zeros(N_FFT, dtype=np.float32)
    win[56:56 + WIN] = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(WIN) / (WIN - 1))).astype(np.float32)
    idx = np.arange(n_frames)[:, None] * HOP + np.arange(N_FFT)[None, :]
    frames = x[idx] * win
    spec = np.abs(np.fft.rfft(frames, n=N_FFT, axis=1)).astype(np.float32) ** 2
    mel = spec @ _MEL_BANK.T
    return np.log(np.maximum(mel + 2.0 ** -24, 1e-30)).astype(np.float32)


MEL_MARGIN_FRAMES = 4         # left margin so windowed recompute matches full recompute


def incremental_mel(kept, mel_done, n_complete):
    """Frames [mel_done, n_complete) of log_mel(kept), from a trailing window only.

    Replaces O(n^2) full-buffer recompute in the paced loop (benchmarked ~5.2 s/call
    at a 900 s buffer -- blows the 50 ms deadline; this stays ~10-15 ms flat).
    Matches log_mel(kept)[mel_done:n_complete]: the first MEL_MARGIN_FRAMES slice
    frames absorb the preemphasis/zero-pad boundary (window reaches back 256 samples
    = <2 hops; margin 4 is safely past it) and are dropped.
    """
    if n_complete <= mel_done:
        return np.zeros((0, N_MELS), np.float32)
    if mel_done < MEL_MARGIN_FRAMES:
        return log_mel(kept)[mel_done:n_complete]
    start_frame = mel_done - MEL_MARGIN_FRAMES
    lm = log_mel(kept[start_frame * HOP:])
    return lm[MEL_MARGIN_FRAMES:MEL_MARGIN_FRAMES + (n_complete - mel_done)]


class RunningNorm:
    """winpepper RunningMelNormalizer: per-bin one-pass sum/sumSq, ddof=1, eps on STD."""

    def __init__(self, n_mels=N_MELS):
        self.count = 0
        self.sum = np.zeros(n_mels, np.float64)
        self.sumsq = np.zeros(n_mels, np.float64)

    def add(self, frames):
        f = frames.astype(np.float64)
        self.count += f.shape[0]
        self.sum += f.sum(axis=0)
        self.sumsq += (f * f).sum(axis=0)

    def normalize(self, frames):
        mean = self.sum / max(self.count, 1)
        var = np.maximum((self.sumsq - self.count * mean * mean) / max(self.count - 1, 1), 0.0)
        return ((frames - mean) / (np.sqrt(var) + 1e-5)).astype(np.float32)


class RmsGate:
    """Drops entire pushed buffers until the first with RMS >= threshold, then latches open."""

    def __init__(self, threshold=RMS_GATE):
        self.open = False
        self.threshold = threshold

    def push(self, buf):
        if not self.open:
            if buf is None or len(buf) == 0:
                return None
            rms = float(np.sqrt(np.mean(buf.astype(np.float64) ** 2)))
            if rms < self.threshold:
                return None
            self.open = True
        return buf
```

- [ ] **Step 4: Run the selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: `parakeet_stream selftest OK (dsp)`

**If ONLY the mel-parity assert fails** (diff ≥ 0.02): suspect the selftest's reference-CMVN harness FIRST, then the `log_mel` port. onnx-asr is the reference — read the installed source at `/tmp/stt-eval/venv/lib/python*/site-packages/onnx_asr/preprocessors/` (bounded read of the nemo preprocessing implementation only). Check in order: (1) the harness must mirror onnx-asr's masked normalization exactly — CMVN stats over only the first `ref_len` valid frames (`features_lens = len // 160`, one fewer than our `T = len // 160 + 1`) with `ddof=1`, as written in Step 1's selftest; a full-`T`/`ddof=0` harness yields max|diff| ≈ 2.9 on this signal even when `log_mel` is bit-correct, so do NOT "fix" `log_mel` in that state; (2) only if the harness matches the installed reference and the assert still fails, align `log_mel` itself (likely suspects: window placement offset, symmetric-vs-periodic Hann, padding mode, log epsilon) and re-run until it passes. If the `Preprocessor` import path itself differs in onnx-asr 0.12.0, find the correct import (`grep -r "nemo128" .../site-packages/onnx_asr/ -l`) and fix the selftest import line — the comparison itself is non-negotiable.

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/parakeet_stream.py
git commit -m "feat(stt-eval): parakeet streaming DSP (mel port, running norm, RMS gate)

Mel front-end gated against onnx-asr nemo128 preprocessing (the reference).

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: Leg A windowed re-encode + TDT greedy decoder with cross-chunk state

The core winpepper algorithm: encode `[left-context ++ chunk]`, discard the context's encoder frames using exact subsampling math, greedy-TDT-decode the valid frames carrying LSTM state + last token + duration-skip CarryAdvance across chunks, and track blank-collapse honestly. Pure logic is tested with a scripted stub joint — no ONNX in the selftest.

**Files:**
- Modify: `tools/stt-eval/py/parakeet_stream.py`

**Interfaces:**
- Consumes: `log_mel`, `RunningNorm`, `RmsGate` (Task 2).
- Produces (consumed by Task 4, same file): `derive_F(t_in, t_out) -> int`; `expected_enc_frames(t_in, F) -> int`; `discard_frames(ctx_len, F) -> int`; `class TdtState(blank_id)` (fields `h, c, last_token, carry_advance`); `decode_frames(joint, enc, valid_start, valid_len, state, vocab_size, blank_id) -> list[int]` where `joint(enc_frame [1,1024,1], token: int, h, c) -> (logits_1d, h2, c2)`; `class ChunkedTranscriber(encode, joint, vocab, blank_id)` with `.process_mel(frames)`, `.finish()`, and result fields `.tokens`, `.chunk_token_counts`, `.degenerate`, `.F`.

- [ ] **Step 1: Write the failing selftest additions**

Append to the END of `selftest()` in `parakeet_stream.py` (before the `print`), and change the print to `print("parakeet_stream selftest OK")`:

```python
    # --- subsampling math (winpepper EncodeAndDecode)
    assert derive_F(300, 38) == 8            # (300-1)//(38-1) = 8
    assert derive_F(200, 1) == 8             # documented fallback when encFrames <= 1
    assert expected_enc_frames(300, 8) == 38  # floor((T-1)/F)+1
    assert expected_enc_frames(200, 8) == 25
    assert discard_frames(0, 8) == 0
    assert discard_frames(100, 8) == 13      # (100-1)//8 + 1 -- NOT round(100/8)=12
    assert discard_frames(4, 8) == 1
    # --- TDT greedy decode with a scripted stub joint
    V, D = 5, 5                              # 5 tokens (blank=4), durations 0..4
    blank = 4

    def script_joint(script):
        """script: list of (token, duration) returned in order per joint call."""
        calls = {"i": 0}
        def joint(enc_frame, token, h, c):
            tok, dur = script[min(calls["i"], len(script) - 1)]
            calls["i"] += 1
            logits = np.full(V + D, -10.0, np.float32)
            logits[tok] = 10.0
            logits[V + dur] = 10.0
            return logits, h + 1, c + 1
        return joint

    enc = np.zeros((1, 1024, 10), np.float32)
    # a) plain advance: non-blank dur=2, then blanks dur=1 to the end
    st = TdtState(blank)
    toks = decode_frames(script_joint([(1, 2)] + [(blank, 1)] * 20), enc, 0, 10, st, V, blank)
    assert toks == [1] and st.last_token == 1 and st.carry_advance == 0
    assert float(st.h.max()) == 1.0          # state advanced exactly once (on the non-blank)
    # b) blank with dur=0 advances by 1 (blank-or-maxed rule)
    st = TdtState(blank)
    toks = decode_frames(script_joint([(blank, 0)] * 20), enc, 0, 10, st, V, blank)
    assert toks == [] and st.last_token == blank
    # c) non-blank dur=0 re-queries same frame; MAX_TOKENS_PER_STEP forces advance
    st = TdtState(blank)
    toks = decode_frames(script_joint([(2, 0)] * 200), enc, 0, 2, st, V, blank)
    assert len(toks) == 2 * MAX_TOKENS_PER_STEP   # 10 emissions per frame, 2 frames
    # d) duration overshoot -> CarryAdvance into next chunk
    st = TdtState(blank)
    toks = decode_frames(script_joint([(1, 4)] * 20), enc, 0, 2, st, V, blank)
    # t: 0 -> 4 (emit) -> exit; carry = 4 - 2 = 2
    assert toks == [1] and st.carry_advance == 2
    toks2 = decode_frames(script_joint([(blank, 1)] * 20), enc, 0, 10, st, V, blank)
    assert st.carry_advance == 0 and toks2 == []
    # e) ChunkedTranscriber: degenerate flag = any POST-FIRST encode with zero tokens
    def fake_encode(feats):   # [T,128] -> ([1,1024,T'], T') with F=8
        t_out = (feats.shape[0] - 1) // 8 + 1
        return np.zeros((1, 1024, t_out), np.float32), t_out
    # first chunk emits, second chunk all-blank -> degenerate
    emitting = [(1, 1)] * 3 + [(blank, 1)] * 100          # 3 tokens then blanks
    silent = [(blank, 1)] * 200
    ct = ChunkedTranscriber(fake_encode, script_joint(emitting + silent), ["a", "b", "c", "d", "<blk>"], blank)
    ct.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))   # chunk 1
    ct.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))   # chunk 2 (all blank)
    ct.finish()
    assert ct.chunk_token_counts[0] > 0 and ct.chunk_token_counts[1] == 0
    assert ct.degenerate is True and ct.F == 8
    # f) all chunks emitting -> NOT degenerate
    ct2 = ChunkedTranscriber(fake_encode, script_joint([(1, 1)] * 10000), ["a", "b", "c", "d", "<blk>"], blank)
    ct2.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))
    ct2.process_mel(np.zeros((CHUNK_MEL_FRAMES, N_MELS), np.float32))
    ct2.finish()
    assert ct2.degenerate is False
    # g) pending buffering: partial chunks held until 200 frames accumulate; tail any size
    ct3 = ChunkedTranscriber(fake_encode, script_joint([(blank, 1)] * 10000), ["a", "b", "c", "d", "<blk>"], blank)
    ct3.process_mel(np.zeros((150, N_MELS), np.float32))
    assert ct3.chunk_token_counts == []       # not enough frames yet
    ct3.process_mel(np.zeros((60, N_MELS), np.float32))
    assert len(ct3.chunk_token_counts) == 1   # 210 >= 200 -> one chunk decoded, 10 pending
    ct3.finish()                              # 10-frame tail encoded (no minimum size)
    assert len(ct3.chunk_token_counts) == 2
```

- [ ] **Step 2: Run to verify the new asserts fail**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: FAIL with `NameError: name 'derive_F' is not defined`.

- [ ] **Step 3: Implement the windowing math, decoder, and ChunkedTranscriber**

Insert above `selftest()`:

```python
def derive_F(t_in, t_out):
    """Empirical subsampling factor from the FIRST encode (winpepper :198-204)."""
    return (t_in - 1) // (t_out - 1) if t_out > 1 else 8


def expected_enc_frames(t_in, F):
    return (t_in - 1) // F + 1


def discard_frames(ctx_len, F):
    """Encoder frames to discard for a re-encoded left context (exact, not proportional)."""
    return 0 if ctx_len == 0 else (ctx_len - 1) // F + 1


class TdtState:
    def __init__(self, blank_id):
        self.h = np.zeros((2, 1, 640), np.float32)
        self.c = np.zeros((2, 1, 640), np.float32)
        self.last_token = blank_id
        self.carry_advance = 0


def decode_frames(joint, enc, valid_start, valid_len, state, vocab_size, blank_id):
    """TDT greedy decode over enc[:, :, valid_start : valid_start+valid_len).

    Carries LSTM state / last token across calls; duration-head overshoot past the
    valid region is stored in state.carry_advance (winpepper TdtGreedyDecoder).
    """
    tokens = []
    limit = valid_len
    t = state.carry_advance
    state.carry_advance = 0
    emitted = 0
    while t < limit:
        frame = enc[:, :, valid_start + t: valid_start + t + 1]
        logits, h2, c2 = joint(frame, state.last_token, state.h, state.c)
        tok = int(np.argmax(logits[:vocab_size]))
        dur = int(np.argmax(logits[vocab_size:]))
        if tok != blank_id:
            tokens.append(tok)
            state.h, state.c, state.last_token = h2, c2, tok
            emitted += 1
        if dur > 0:
            t += dur
            emitted = 0
        elif tok == blank_id or emitted >= MAX_TOKENS_PER_STEP:
            t += 1
            emitted = 0
        # else: non-blank with dur==0 and emitted < max -> re-query same frame
    state.carry_advance = max(0, t - limit)
    return tokens


class ChunkedTranscriber:
    """winpepper ParakeetStreamingSession: windowed re-encode + carried TDT decode.

    encode: callable([T,128] normalized float32) -> (enc [1,1024,T'], valid_len int)
    joint:  callable(enc_frame [1,1024,1], token, h, c) -> (logits_1d, h2, c2)
    """

    def __init__(self, encode, joint, vocab, blank_id):
        self.encode = encode
        self.joint = joint
        self.vocab = vocab
        self.blank_id = blank_id
        self.norm = RunningNorm()
        self.state = TdtState(blank_id)
        self.pending = np.zeros((0, N_MELS), np.float32)
        self.context = np.zeros((0, N_MELS), np.float32)
        self.tokens = []
        self.chunk_token_counts = []
        self.segments = []           # per-chunk {chunkIdx, nTokens, text}
        self.F = None
        self.finished = False

    def _encode_and_decode(self, chunk):
        self.norm.add(chunk)                                   # running stats see ONLY the new chunk
        with_ctx = np.concatenate([self.context, chunk], axis=0)
        feats = self.norm.normalize(with_ctx)
        enc, valid = self.encode(feats)
        t_in, t_out = with_ctx.shape[0], enc.shape[2]
        if self.F is None:
            self.F = derive_F(t_in, t_out)
        assert expected_enc_frames(t_in, self.F) == t_out, \
            f"subsampling assert failed: T={t_in} F={self.F} enc={t_out}"
        discard = discard_frames(self.context.shape[0], self.F)
        valid_len = min(t_out, valid) - discard
        toks = decode_frames(self.joint, enc, discard, max(valid_len, 0),
                             self.state, len(self.vocab), self.blank_id) if valid_len > 0 else []
        self.tokens.extend(toks)
        self.chunk_token_counts.append(len(toks))
        self.segments.append({"chunkIdx": len(self.chunk_token_counts) - 1,
                              "melFrames": int(chunk.shape[0]), "nTokens": len(toks),
                              "text": detok(toks, self.vocab)})
        # context roll: last 100 mel frames of already-encoded audio
        self.context = np.concatenate([self.context, chunk], axis=0)[-LEFT_CTX_MEL_FRAMES:]

    def process_mel(self, frames):
        self.pending = np.concatenate([self.pending, frames], axis=0)
        while self.pending.shape[0] >= CHUNK_MEL_FRAMES:
            chunk, self.pending = self.pending[:CHUNK_MEL_FRAMES], self.pending[CHUNK_MEL_FRAMES:]
            self._encode_and_decode(chunk)

    def finish(self):
        if self.pending.shape[0] > 0:                          # tail: no minimum size
            self._encode_and_decode(self.pending)
            self.pending = np.zeros((0, N_MELS), np.float32)
        self.finished = True

    @property
    def degenerate(self):
        """winpepper _blankCollapse rule: any POST-FIRST encode emitting zero tokens,
        or a totally empty streamed transcript."""
        post_first = self.chunk_token_counts[1:]
        return (any(c == 0 for c in post_first) or sum(self.chunk_token_counts) == 0)


def detok(ids, vocab):
    return "".join(vocab[i] for i in ids).replace("\u2581", " ").strip()
```

- [ ] **Step 4: Run the selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: `parakeet_stream selftest OK`

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/parakeet_stream.py
git commit -m "feat(stt-eval): parakeet chunked-TDT windowed decoder with cross-chunk state

Exact winpepper replication: 200/100 mel-frame windows, empirical subsampling-F
discard math, LSTM+CarryAdvance state carry, blank-collapse honesty flag.

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Leg A ONNX wiring, CLI, and the eval runs

Wire real ONNX sessions to `ChunkedTranscriber`, add the CLI + artifact writing + $0 ledger entries, then RUN: smoke → accuracy (3 clips, faster-than-realtime — the windowed decode is pace-independent) → latency (clip1, real-time 50 ms pacing).

**Files:**
- Modify: `tools/stt-eval/py/parakeet_stream.py`

**Interfaces:**
- Consumes: everything from Tasks 2–3.
- Produces (consumed by Task 6): `transcripts/parakeet-stream/clip{1,2,3}.{txt,meta.json,segments.jsonl}`, `transcripts/parakeet-stream-latency/clip1.{txt,meta.json}`, `traces/parakeet-stream-latency-clip1.jsonl`, ledger entries `{"leg": "parakeet-stream", "usd": 0}` — meta schema as defined in File Structure.

- [ ] **Step 1: Implement model loading, wav IO, spend, pacing, and the run modes**

Insert above `selftest()`:

```python
def load_sessions():
    """ONNX sessions from the HF cache the batch leg already populated (fp32 files)."""
    import onnxruntime as ort
    from huggingface_hub import snapshot_download
    repo = "istupakov/parakeet-tdt-0.6b-v3-onnx"
    pats = ["encoder-model.onnx", "encoder-model.onnx.data",
            "decoder_joint-model.onnx", "vocab.txt", "config.json"]
    try:
        d = snapshot_download(repo, allow_patterns=pats, local_files_only=True)
    except Exception:
        d = snapshot_download(repo, allow_patterns=pats)   # cache miss -> download
    opts = ort.SessionOptions()
    enc_sess = ort.InferenceSession(os.path.join(d, "encoder-model.onnx"),
                                    opts, providers=["CPUExecutionProvider"])
    dj_sess = ort.InferenceSession(os.path.join(d, "decoder_joint-model.onnx"),
                                   opts, providers=["CPUExecutionProvider"])
    vocab = [ln.rstrip("\n") for ln in open(os.path.join(d, "vocab.txt"), encoding="utf-8")]
    # defensive: "token id" pair format -> strip trailing index column if present
    if all(" " in ln and ln.rsplit(" ", 1)[1].isdigit() for ln in vocab[:5]):
        vocab = [ln.rsplit(" ", 1)[0] for ln in vocab]
    blank_id = len(vocab) - 1                               # blank = last vocab line
    enc_out_names = [o.name for o in enc_sess.get_outputs()]
    dj_out_names = [o.name for o in dj_sess.get_outputs()]

    def encode(feats):                                       # [T,128] -> ([1,1024,T'], valid)
        res = dict(zip(enc_out_names, enc_sess.run(None, {
            "audio_signal": feats.T[None].astype(np.float32),   # feature-major [1,128,T]
            "length": np.array([feats.shape[0]], np.int64)})))
        return res["outputs"], int(res["encoded_lengths"][0])

    def joint(enc_frame, token, h, c):
        res = dict(zip(dj_out_names, dj_sess.run(None, {
            "encoder_outputs": enc_frame.astype(np.float32),
            "targets": np.array([[token]], np.int32),
            "target_length": np.array([1], np.int32),
            "input_states_1": h, "input_states_2": c})))
        return res["outputs"].reshape(-1), res["output_states_1"], res["output_states_2"]

    return encode, joint, vocab, blank_id


def read_wav16k(path):
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
        data = w.readframes(w.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def add_spend_zero(leg, note):
    """$0 ledger entry -- spend-ledger discipline for local legs (schema mirrors adjudicate.py)."""
    p = Path(os.environ.get("STT_EVAL_OUT", "")) / "spend.jsonl" if os.environ.get("STT_EVAL_OUT") \
        else Path.home() / ".local/state/stt-eval/spend.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "leg": leg, "usd": 0.0, "note": note}) + "\n")


def gated_samples(samples):
    """Apply the 50ms-buffer RMS gate to the whole clip (leading-silence drop, then latch)."""
    gate = RmsGate()
    kept = [buf for off in range(0, len(samples), FRAME_SAMPLES)
            if (buf := gate.push(samples[off:off + FRAME_SAMPLES])) is not None]
    return np.concatenate(kept) if kept else np.zeros(0, np.float32)


def write_artifacts(prov, clip_id, ct, meta, out_root=None):
    root = (out_root or OUT) / "transcripts" / prov
    root.mkdir(parents=True, exist_ok=True)
    text = detok(ct.tokens, ct.vocab)
    (root / f"{clip_id}.txt").write_text(text + "\n", encoding="utf-8")
    with open(root / f"{clip_id}.segments.jsonl", "w", encoding="utf-8") as f:
        for seg in ct.segments:
            f.write(json.dumps(seg) + "\n")
    meta = dict(meta, degenerate=ct.degenerate, chunks=len(ct.chunk_token_counts),
                zeroTokenChunksPostFirst=sum(1 for c in ct.chunk_token_counts[1:] if c == 0),
                streamedTokenCount=len(ct.tokens), subsamplingF=ct.F)
    (root / f"{clip_id}.meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return text


def run_accuracy(clip_ids, smoke=False):
    encode, joint, vocab, blank_id = load_sessions()
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = {c["clipId"]: c for c in manifest["clips"]}
    for cid in clip_ids:
        samples = read_wav16k(clips[cid]["wav16k"])
        if smoke:
            samples = samples[: SR * 30]
        audio_s = len(samples) / SR
        t0 = time.monotonic()
        ct = ChunkedTranscriber(encode, joint, vocab, blank_id)
        mel = log_mel(gated_samples(samples))               # pace-independent: full mel upfront
        ct.process_mel(mel)
        ct.finish()
        wall = time.monotonic() - t0
        prov = "parakeet-stream"
        out_root = OUT / "smoke" if smoke else OUT
        text = write_artifacts(prov, cid, ct,
                               {"provider": prov, "clip": cid, "mode": "accuracy",
                                "model": "istupakov/parakeet-tdt-0.6b-v3-onnx (fp32)",
                                "audioSeconds": audio_s, "wallSeconds": round(wall, 2),
                                "rtf": round(wall / audio_s, 4),
                                "notes": "fp32 ONNX (winpepper's collapse finding was on int8)"},
                               out_root=out_root)
        print(f"{cid}: chunks={len(ct.chunk_token_counts)} tokens={len(ct.tokens)} "
              f"degenerate={ct.degenerate} rtf={wall/audio_s:.3f} words={len(text.split())}")
    if not smoke:
        add_spend_zero("parakeet-stream", "local accuracy run, 3 clips")


def run_latency(clip_id="clip1"):
    """Real-time paced run: 50ms frames on an absolute-deadline schedule; incremental mel."""
    encode, joint, vocab, blank_id = load_sessions()
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = {c["clipId"]: c for c in manifest["clips"]}
    samples = read_wav16k(clips[clip_id]["wav16k"])
    audio_s = len(samples) / SR
    ct = ChunkedTranscriber(encode, joint, vocab, blank_id)
    gate = RmsGate()
    trace_path = OUT / "traces" / f"parakeet-stream-latency-{clip_id}.jsonl"
    trace_path.parent.mkdir(parents=True, exist_ok=True)
    trace = open(str(trace_path) + ".partial", "w", encoding="utf-8")
    tr = lambda **o: trace.write(json.dumps({"tWall": time.time(), **o}) + "\n")
    kept = np.zeros(0, np.float32)
    mel_done = 0                       # complete mel frames already processed
    first_interim_t = None
    cpu0, t_start = time.process_time(), time.monotonic()
    tr(ev="feed_start")
    for i, (off, n) in enumerate([(o, min(FRAME_SAMPLES, len(samples) - o))
                                  for o in range(0, len(samples), FRAME_SAMPLES)]):
        deadline = t_start + off / SR
        now = time.monotonic()
        if now < deadline:
            time.sleep(deadline - now)
        buf = gate.push(samples[off:off + n])
        if buf is not None:
            kept = np.concatenate([kept, buf])
        # complete frames: right context of 256 padded samples must have arrived
        n_complete = max(0, (len(kept) - N_FFT // 2) // HOP + 1)
        if n_complete - mel_done >= CHUNK_MEL_FRAMES:
            mel = incremental_mel(kept, mel_done, n_complete)   # windowed: full-buffer log_mel
            mel_done = n_complete                               # measured ~5.2 s/call at 900 s -> would blow 50 ms deadlines
            had = len(ct.tokens)
            ct.process_mel(mel)
            if len(ct.tokens) > had and first_interim_t is None:
                first_interim_t = time.monotonic()
                tr(ev="first_interim", audioMs=int(off / SR * 1000))
    t_last = time.monotonic()
    tr(ev="last_sample", audioMs=int(audio_s * 1000))
    if len(kept):
        mel = incremental_mel(kept, mel_done, len(kept) // HOP + 1)
        ct.process_mel(mel)
    ct.finish()
    t_final = time.monotonic()
    cpu = time.process_time() - cpu0
    tr(ev="final")
    trace.close()
    os.replace(str(trace_path) + ".partial", trace_path)    # commit-on-success
    meta = {"provider": "parakeet-stream-latency", "clip": clip_id, "mode": "latency",
            "model": "istupakov/parakeet-tdt-0.6b-v3-onnx (fp32)",
            "audioSeconds": audio_s, "wallSeconds": round(t_final - t_start, 2),
            "rtf": round((t_final - t_start) / audio_s, 4),
            "ttfiMs": round((first_interim_t - t_start) * 1000, 1) if first_interim_t else None,
            "postStopMs": round((t_final - t_last) * 1000, 1),
            "feedRtfCpu": round(cpu / audio_s, 4),
            "feedRtfWall": round((t_final - t_start) / audio_s, 4),
            "notes": "real-time 50ms-frame pacing; mel computed incrementally on complete frames"}
    write_artifacts("parakeet-stream-latency", clip_id, ct, meta)
    add_spend_zero("parakeet-stream-latency", "local latency run, clip1 real-time")
    print(json.dumps({k: meta[k] for k in ("ttfiMs", "postStopMs", "feedRtfCpu", "rtf")}))
```

Note: `write_artifacts` reads `ct.vocab` — it exists on `ChunkedTranscriber` (set in `__init__`).

Replace `main()`:

```python
def main():
    argv = sys.argv[1:]
    if "--selftest" in argv:
        return selftest()
    if "--smoke" in argv:
        return run_accuracy(["clip1"], smoke=True)
    mode = argv[argv.index("--mode") + 1] if "--mode" in argv else "accuracy"
    clip = argv[argv.index("--clip") + 1] if "--clip" in argv else None
    if mode == "accuracy":
        return run_accuracy([clip] if clip else ["clip1", "clip2", "clip3"])
    if mode == "latency":
        return run_latency(clip or "clip1")
    raise SystemExit(f"unknown --mode {mode}")
```

- [ ] **Step 2: Run selftest (regression) and smoke**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: `parakeet_stream selftest OK`

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --smoke` (timeout 300 s)
Expected: one line like `clip1: chunks=15 tokens=NN degenerate=True|False rtf=0.xxx words=NN`, artifacts under `/tmp/stt-eval/smoke/transcripts/parakeet-stream/`. The FIRST chunk should emit tokens (winpepper: first encode works; collapse starts post-first). If even chunk 1 emits zero tokens on real speech, debug the wiring before proceeding: verify the subsampling assert didn't need the F fallback, print `expected_enc_frames`, verify vocab length vs joint logits length (`len(logits) - len(vocab)` should be a small duration count, expected 5), and verify blank_id really is the highest-logit token on silence.

- [ ] **Step 3: Run accuracy on all 3 clips (pace-independent, ~15–25 min)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --mode accuracy` (timeout 2400 s)
Expected: three summary lines. **EXPECTED OUTCOME per winpepper: degenerate=True on all clips (blank-collapse).** That IS the result — do NOT substitute batch output; the honesty flags and the (possibly nearly-empty) streamed text are the deliverable. If it does NOT collapse (fp32 vs winpepper's int8 is a real difference), that is an even more interesting result — record it faithfully.

Verify artifacts: `ls /tmp/stt-eval/transcripts/parakeet-stream/` → 9 files; `cat /tmp/stt-eval/transcripts/parakeet-stream/clip1.meta.json` → schema fields present.

- [ ] **Step 4: Run latency on clip1 (real-time — takes ~15 min wall time)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --mode latency --clip clip1` (timeout 1200 s)
Expected: a final JSON line with `ttfiMs` (may be null if degenerate), `postStopMs`, `feedRtfCpu`, `rtf ≈ 1.0`. The paced loop must not fall behind — `rtf` staying ≈1.0 is itself a gate (the windowed `incremental_mel` exists precisely because full-buffer recompute measured ~5.2 s/call at a 900 s buffer, ~1.3× real time aggregate). Verify `traces/parakeet-stream-latency-clip1.jsonl` exists (no `.partial` left behind).

- [ ] **Step 5: Commit (code only — never the /tmp outputs)**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/parakeet_stream.py
git commit -m "feat(stt-eval): parakeet-stream leg CLI, ONNX wiring, and run modes

Accuracy (pace-independent) + real-time latency modes with \$0 ledger entries
and the fell-back/degenerate honesty flag.

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: Leg B full runs — fast-fed accuracy, real-time latency, parity decision

Nemotron accuracy fast-fed on all 3 clips (fills the `nemotron` batch row AND serves as the parity baseline), real-time latency on clip1, then the pacing-independence check decides whether `nemotron-stream` clips 2–3 reuse the fast-fed outputs or get real-time reruns.

**Files:**
- Modify: `tools/stt-eval/py/nemotron_stream.py`

**Interfaces:**
- Consumes: Task 1's `ensure_model`, `make_recognizer`, `decode_fast`, `read_wav16k`, `plan_frames`, `latency_from_events`, `parity_decision`.
- Produces (consumed by Task 6): `transcripts/nemotron/clip{1,2,3}.{txt,meta.json}`, `transcripts/nemotron-stream/clip{1,2,3}.{txt,meta.json}`, `transcripts/nemotron-stream-latency/clip1.{txt,meta.json}`, `traces/nemotron-stream-latency-clip1.jsonl`, $0 ledger entries.

- [ ] **Step 1: Implement `add_spend_zero`, artifact writing, and the three run modes**

Add to `nemotron_stream.py`:

```python
def add_spend_zero(leg, note):
    p = Path(os.environ.get("STT_EVAL_OUT", "")) / "spend.jsonl" if os.environ.get("STT_EVAL_OUT") \
        else Path.home() / ".local/state/stt-eval/spend.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "leg": leg, "usd": 0.0, "note": note}) + "\n")


def write_leg(prov, clip_id, text, meta):
    root = OUT / "transcripts" / prov
    root.mkdir(parents=True, exist_ok=True)
    (root / f"{clip_id}.txt").write_text(text + "\n", encoding="utf-8")
    (root / f"{clip_id}.meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")


def clips_by_id():
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    return {c["clipId"]: c for c in manifest["clips"]}


def cmd_accuracy():
    """Fast-fed full-clip decode on 3 clips -> transcripts/nemotron/ (batch analogue)."""
    paths = ensure_model()
    rec = make_recognizer(paths)
    for cid, clip in clips_by_id().items():
        samples = read_wav16k(clip["wav16k"])
        audio_s = len(samples) / SR
        t0 = time.monotonic()
        text = decode_fast(rec, samples)
        wall = time.monotonic() - t0
        write_leg("nemotron", cid, text,
                  {"provider": "nemotron", "clip": cid, "mode": "batch-analogue-fastfed",
                   "model": MODEL_NAME, "audioSeconds": audio_s,
                   "wallSeconds": round(wall, 2), "rtf": round(wall / audio_s, 4),
                   "degenerate": False,
                   "notes": "streaming engine fed full clip fast = nemotron's own offline decode"})
        print(f"{cid}: rtf={wall/audio_s:.3f} words={len(text.split())}")
    add_spend_zero("nemotron", "local fast-fed accuracy run, 3 clips")


def cmd_latency(clip_id="clip1"):
    """Real-time 50ms-frame paced streaming run on one clip; measures TTFI/post-stop/RTF."""
    paths = ensure_model()
    rec = make_recognizer(paths)
    samples = read_wav16k(clips_by_id()[clip_id]["wav16k"])
    audio_s = len(samples) / SR
    stream = rec.create_stream()
    trace_path = OUT / "traces" / f"nemotron-stream-latency-{clip_id}.jsonl"
    trace_path.parent.mkdir(parents=True, exist_ok=True)
    trace = open(str(trace_path) + ".partial", "w", encoding="utf-8")
    tr = lambda **o: trace.write(json.dumps({"tWall": time.time(), **o}) + "\n")
    events = []
    ev = lambda name: events.append({"t": time.monotonic(), "ev": name})
    cpu0, t_start = time.process_time(), time.monotonic()
    ev("feed_start"); tr(ev="feed_start")
    saw_interim = False
    for off, n in plan_frames(len(samples)):
        deadline = t_start + off / SR
        now = time.monotonic()
        if now < deadline:
            time.sleep(deadline - now)
        stream.accept_waveform(SR, samples[off:off + n])
        while rec.is_ready(stream):
            rec.decode_stream(stream)
        if not saw_interim:
            partial = rec.get_result(stream)
            if isinstance(partial, str) and partial.strip():
                saw_interim = True
                ev("first_interim"); tr(ev="first_interim", audioMs=int(off / SR * 1000))
    ev("last_sample"); tr(ev="last_sample", audioMs=int(audio_s * 1000))
    stream.accept_waveform(SR, np.zeros(int(TAIL_PAD_S * SR), dtype=np.float32))
    stream.input_finished()
    while rec.is_ready(stream):
        rec.decode_stream(stream)
    text = rec.get_result(stream).strip()
    ev("final"); tr(ev="final")
    cpu = time.process_time() - cpu0
    trace.close()
    os.replace(str(trace_path) + ".partial", trace_path)
    stats = latency_from_events(events)
    meta = {"provider": "nemotron-stream-latency", "clip": clip_id, "mode": "latency",
            "model": MODEL_NAME, "audioSeconds": audio_s,
            "wallSeconds": round(time.monotonic() - t_start, 2),
            "rtf": round((time.monotonic() - t_start) / audio_s, 4),
            "ttfiMs": round(stats["ttfiMs"], 1) if stats["ttfiMs"] is not None else None,
            "postStopMs": round(stats["postStopMs"], 1),
            "feedRtfCpu": round(cpu / audio_s, 4),
            "feedRtfWall": round((time.monotonic() - t_start) / audio_s, 4),
            "degenerate": False,
            "notes": "real-time 50ms-frame pacing (winpepper bench methodology)"}
    write_leg("nemotron-stream-latency", clip_id, text, meta)
    add_spend_zero("nemotron-stream-latency", "local latency run, clip1 real-time")
    print(json.dumps({k: meta[k] for k in ("ttfiMs", "postStopMs", "feedRtfCpu")}))
    return text


def cmd_stream_realtime(clip_id):
    """Real-time paced streaming decode of one clip -> transcripts/nemotron-stream/<clip>.
    Used only if the parity check shows pacing-DEPENDENCE."""
    text = cmd_latency(clip_id)   # same pacing machinery; then copy artifact over
    meta = json.loads((OUT / "transcripts" / "nemotron-stream-latency" / f"{clip_id}.meta.json").read_text())
    meta.update(provider="nemotron-stream", pacing="realtime")
    write_leg("nemotron-stream", clip_id, text, meta)


def cmd_parity_and_publish():
    """Compare clip1 real-time output vs fast-fed output; publish nemotron-stream/*."""
    import jiwer
    cid = "clip1"  # build filenames from a variable: the privacy-audit grep (Task 7 Step 5)
    # matches literal clipN.txt strings in the committed diff, and must only fire on real
    # transcript content, not on source code that names its own artifact paths.
    fast = (OUT / "transcripts" / "nemotron" / f"{cid}.txt").read_text().strip()
    rt = (OUT / "transcripts" / "nemotron-stream-latency" / f"{cid}.txt").read_text().strip()
    wer = 0.0 if fast == rt else jiwer.wer(fast.lower(), rt.lower())
    independent = parity_decision(wer)
    print(f"parity clip1 (real-time vs fast-fed): WER={wer:.4f} pacing_independent={independent}")
    # clip1 streaming artifact = the ACTUAL real-time output
    meta1 = json.loads((OUT / "transcripts" / "nemotron-stream-latency" / "clip1.meta.json").read_text())
    meta1.update(provider="nemotron-stream", pacing="realtime", parityWerClip1=round(wer, 4))
    write_leg("nemotron-stream", "clip1", rt, meta1)
    if independent:
        for cid in ("clip2", "clip3"):
            text = (OUT / "transcripts" / "nemotron" / f"{cid}.txt").read_text().strip()
            meta = json.loads((OUT / "transcripts" / "nemotron" / f"{cid}.meta.json").read_text())
            meta.update(provider="nemotron-stream", parityWerClip1=round(wer, 4),
                        pacing="fast-fed (pacing-independence verified via clip1 parity)")
            write_leg("nemotron-stream", cid, text, meta)
    else:
        print("PACING-DEPENDENT: rerun clips 2-3 in real time (~30 min):")
        print("  --mode stream-realtime --clip clip2   then   --clip clip3")
```

Extend `main()`:

```python
def main():
    argv = sys.argv[1:]
    if "--selftest" in argv:
        return selftest()
    if "--smoke" in argv:
        return cmd_smoke()
    mode = argv[argv.index("--mode") + 1] if "--mode" in argv else None
    clip = argv[argv.index("--clip") + 1] if "--clip" in argv else "clip1"
    if mode == "accuracy":
        return cmd_accuracy()
    if mode == "latency":
        return cmd_latency(clip)
    if mode == "stream-realtime":
        return cmd_stream_realtime(clip)
    if mode == "parity":
        return cmd_parity_and_publish()
    raise SystemExit("usage: --selftest | --smoke | --mode accuracy|latency|stream-realtime|parity [--clip clipN]")
```

- [ ] **Step 2: Run selftest (regression)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest`
Expected: `nemotron_stream selftest OK`

- [ ] **Step 3: Run fast-fed accuracy (3 clips; expect a few minutes/clip)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --mode accuracy` (timeout 3600 s)
Expected: three lines `clipN: rtf=0.xxx words=NNNN` with word counts in the low thousands (15-min speech; sandbox reference at the 1120ms export: clip1 ≈ 2,800 words, fast-fed wall RTF ≈ 0.15 — expect ~6–12% fewer words than gold via distributed deletions, a model property shared by fast-fed and paced runs, so the parity check is unaffected). Verify: `ls /tmp/stt-eval/transcripts/nemotron/` shows 6 files and the meta no longer has `"na"`.

- [ ] **Step 4: Run real-time latency on clip1 (~15.5 min wall)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --mode latency --clip clip1` (timeout 1200 s)
Expected: final JSON with `ttfiMs` (expect ~1.2–2 s: the 1120ms export decodes ~once per 1.12 s of audio, so the first partial cannot precede the first model chunk; sandbox worst-case single decode call was ~445 ms, p99 ~280 ms — the 50 ms feed loop won't stall pathologically), `postStopMs` (winpepper measured 166 ms on a 5950X with this same R=13 lookahead — expect same order of magnitude), `feedRtfCpu` (winpepper: 0.112, also R=13 — directly comparable).

- [ ] **Step 5: Run the parity check + publish nemotron-stream artifacts**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --mode parity`
Expected: `parity clip1 (real-time vs fast-fed): WER=0.0xxx pacing_independent=True` (cache-aware chunked decode is deterministic on accumulated chunks, so near-zero is expected) and `transcripts/nemotron-stream/` gains 6 files. **If pacing_independent=False:** run `--mode stream-realtime --clip clip2` then `--clip clip3` (each ~15.5 min, timeout 1200 s each; the spec accepts 45 min total wall time for this case), and verify all three `nemotron-stream` artifacts carry `"pacing": "realtime"`.

- [ ] **Step 6: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/nemotron_stream.py
git commit -m "feat(stt-eval): nemotron streaming accuracy/latency/parity run modes

Fast-fed decode doubles as nemotron's own batch analogue; pacing-independence
verified via clip1 real-time-vs-fast parity before reusing fast-fed transcripts.

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: Report integration — provider rows, parity table, local-streaming latency table

Extend `py/make_report.py` so regeneration picks up all new legs. NOTE: the implementer must read `make_report.py` first — line anchors below come from recon and may drift; match by function/variable NAME.

**Files:**
- Modify: `tools/stt-eval/py/make_report.py`

**Interfaces:**
- Consumes: artifact contract from Tasks 4–5 (meta fields `degenerate`, `zeroTokenChunksPostFirst`, `chunks`, `rtf`, `ttfiMs`, `postStopMs`, `feedRtfCpu`, `parityWerClip1`, `pacing`); existing functions `normalize(s)`, `wer_row(gold, hyp)`, `avg_wer(p)`, `proper_nouns(gold_raw)`.
- Produces: regenerated `/tmp/stt-eval/report.md` with new WER rows, proper-noun rows, parity table, local-streaming latency table, cost rows, degenerate notes.

- [ ] **Step 1: Write the failing selftest additions**

In `make_report.py`'s `selftest()`, append (adapt names to the file's actual style after reading it):

```python
    # streamed-vs-own-batch parity (Task 6)
    r = parity_wer("hello world foo", "hello word foo")
    assert abs(r - 1.0 / 3.0) < 1e-9, r
    assert parity_wer("same text", "same text") == 0.0
    # degenerate note rendering
    note = degenerate_note("parakeet-stream", [
        {"clip": "clip1", "meta": {"degenerate": True, "zeroTokenChunksPostFirst": 440, "chunks": 447}},
        {"clip": "clip2", "meta": {"degenerate": False}}])
    assert "clip1" in note and "440/446" in note and "clip2" not in note
    assert degenerate_note("parakeet-stream", [{"clip": "clip1", "meta": {"degenerate": False}}]) == ""
    # local streaming latency row from meta
    row = local_latency_row("X", {"ttfiMs": 500.0, "postStopMs": 166.0, "feedRtfCpu": 0.112})
    assert "500" in row and "166" in row and "0.112" in row
    row2 = local_latency_row("X", {"ttfiMs": None, "postStopMs": 20.0, "feedRtfCpu": 1.0})
    assert "n/a" in row2
```

- [ ] **Step 2: Run to verify the new asserts fail**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: FAIL with `NameError: name 'parity_wer' is not defined`.

- [ ] **Step 3: Implement the report extensions**

(a) Provider registration — extend the two lists near the top (currently `PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron"]`):

```python
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron", "parakeet-stream", "nemotron-stream"]
LABELS = { ...existing...,
    "parakeet-stream": "parakeet-tdt-0.6b-v3 CHUNKED-STREAM (local)",
    "nemotron-stream": "nemotron-speech-streaming-en STREAM (local)",
}
```
Do NOT touch `adjudicate.py`'s `PROVIDERS`. The WER and proper-noun tables pick the new providers up automatically from these lists.

(b) New pure functions (place near `wer_row`; they reuse `normalize` and `jiwer` exactly as `wer_row` does):

```python
STREAM_PAIRS = [("parakeet-stream", "parakeet"), ("nemotron-stream", "nemotron")]


def parity_wer(batch_text, stream_text):
    """WER of streaming output against the SAME model's batch output (normalized)."""
    import jiwer
    return jiwer.process_words(normalize(batch_text), normalize(stream_text)).wer


def degenerate_note(prov, rows):
    """One-line honesty note listing clips whose meta flags blank-collapse."""
    bad = [r for r in rows if r.get("meta", {}).get("degenerate")]
    if not bad:
        return ""
    parts = []
    for r in bad:
        m = r["meta"]
        if "zeroTokenChunksPostFirst" in m and "chunks" in m:
            parts.append(f"{r['clip']} ({m['zeroTokenChunksPostFirst']}/{m['chunks'] - 1} post-first chunks emitted zero tokens)")
        else:
            parts.append(r["clip"])
    return (f"- **{prov} DEGENERATE (blank-collapse)** on: " + "; ".join(parts)
            + " — streamed output reported as-is, never substituted with batch.")


def local_latency_row(label, meta):
    ttfi = f"{meta['ttfiMs']:.0f}" if meta.get("ttfiMs") is not None else "n/a"
    return (f"| {label} | {ttfi} | {meta['postStopMs']:.0f} | {meta['feedRtfCpu']:.3f} |")
```

(c) In `main()`'s report assembly:
- After the existing WER table lines: for each provider in `STREAM_PAIRS`' first elements, call `degenerate_note(prov, wer[prov])` (where `wer[prov]` is the existing per-clip row list that already carries `meta`) and append non-empty notes.
- New section **"Streamed vs own-batch parity (same model, lower is better)"** after the WER section: for each `(stream_p, batch_p)` in `STREAM_PAIRS`, per clip read `transcripts/<p>/<cid>.txt` for both (skip clips where either is missing or the stream meta has `"na"`), compute `parity_wer`, and emit a table `| pair | clip1 | clip2 | clip3 | mean |`.
- New subsection under Latency, **"Local streaming (single-run, real-time paced clip1)"**, header `| Leg | time-to-first-interim (ms) | post-stop latency (ms) | feed RTF (CPU) |`, one `local_latency_row` per existing `transcripts/<prov>-latency/clip1.meta.json` for `prov` in (`parakeet-stream`, `nemotron-stream`); note n=1 and that post-stop latency is winpepper's primary dictation metric.
- Check the local-viability `rtf < 1` gate line and the hardcoded Methodology/Caveats prose: extend to mention the two new legs (parakeet-stream is a deliberate replication of a documented-broken algorithm; nemotron rows come from the sherpa-onnx 1120ms int8 export — att_context_right=13, ~1.04 s lookahead, winpepper's production config).
- The cost table reads the ledger and will show the new $0 legs automatically; verify it does (if it filters to known legs, add the new leg keys).

- [ ] **Step 4: Run selftest, then regenerate the report**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: selftest OK line.

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py`
Then verify (content stays in /tmp): `grep -c "parakeet-stream\|nemotron-stream\|parity\|post-stop" /tmp/stt-eval/report.md` → nonzero; WER table has 6 provider rows (nemotron no longer N/A); parity table present; local streaming latency table present; cost table shows $0 rows for the new legs; degenerate note present if Leg A collapsed.

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git add tools/stt-eval/py/make_report.py
git commit -m "feat(stt-eval): report rows, parity table, and local-streaming latency for new legs

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: Recommendation redo, README, final gates

Rewrite the report's RECOMMENDATION as a full redo of the assessment using the ACTUAL numbers now in the tables, update the README, and run every gate.

**Files:**
- Modify: `tools/stt-eval/py/make_report.py` (Recommendation prose)
- Modify: `tools/stt-eval/README.md`

**Interfaces:**
- Consumes: the regenerated report tables (Task 6) and all meta artifacts.

- [ ] **Step 1: Read the regenerated report's tables and rewrite the Recommendation prose**

Read `/tmp/stt-eval/report.md` (private — quote numbers, not transcript text). Then replace the RECOMMENDATION section prose in `make_report.py` (it is hardcoded prose near the end of report assembly). The rewritten section MUST be a full redo of the assessment and answer, with the real measured numbers inline:

1. **Primary-slot verdict:** does any local streaming option contend vs Deepgram nova-3 (WER 0.179 / 94% PN / TTFI −39 ms / final 605 ms med)? Compare nemotron-stream's measured WER, proper-noun recall, TTFI, post-stop latency, and feed RTF head-to-head; state a clear pick with reasons.
2. **Leg A verdict re winpepper:** state explicitly whether the blank-collapse finding is CONFIRMED or NOT on our fp32 run (winpepper's evidence was int8), citing the degenerate counts (e.g. "N/446 post-first chunks emitted zero tokens across all 3 clips") and the parity row.
3. **Caveats that must be weighed in the verdict:** (a) RTF-on-CPU — winpepper field evidence: low-end laptops run this engine at only 1–2x realtime, so measured RTF on this dev box is optimistic for weaker hardware; (b) diarization — locals have none; nova-3 supports it (production currently defaults diarize OFF, so it is an option, not a live dependency); (c) cost — locals are $0 vs nova-3's metered pricing; (d) local streaming pacing-independence result (parity WER); (e) gold-anchoring asymmetry — the gold judge reconciled grw/deepgram/parakeet outputs and never saw the new legs' outputs; measured gold-proximity spread between deepgram and parakeet is ≤0.011 WER with per-clip sign flips, so treat any nemotron-stream-vs-deepgram WER gap ≲0.01–0.02 as a tie and say so explicitly; (f) scope — the harness feed matches production's canonical STT format (16 kHz mono PCM16, verified in `native-module/src/audio_config.rs` and `electron/audio/DeepgramStreamingSTT.ts`) but not its shape: production is VAD/utterance-segmented with 20–60 ms framing and dual concurrent channels under Electron load, vs our continuous single-stream 900 s file decode — scope the verdict to the eval corpus and note that productionizing Leg B would follow the segmented `LocalWhisperSTT` shape; (g) lookahead — the 1120ms export implies ~1.04 s algorithmic right-lookahead and ~1.12 s partial cadence (winpepper accepted the same in production); if sub-second partials ever become a requirement, the 560ms export (clip1 WER 0.2134 in the sandbox) is the latency-appropriate alternative.
4. Keep the existing caveats that still apply (gold quality, single-domain corpus, etc.).

- [ ] **Step 2: Regenerate and verify the final report**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py`
Then read `/tmp/stt-eval/report.md` fully and verify: WER table rows for `parakeet-stream` and `nemotron-stream` + populated `nemotron` row; proper-noun rows for the new providers; parity table with both pairs; local streaming latency table with both legs (parakeet row may be n/a-heavy if degenerate); cost table with new $0 rows and unchanged TOTAL ≤ $5; Recommendation contains all four elements from Step 1.

- [ ] **Step 3: Update the README**

Add to `tools/stt-eval/README.md` (follow its existing structure/tone): a "Local streaming legs" section documenting: what each leg is (Leg A = deliberate replication of winpepper's documented-broken chunked-TDT attempt with the degenerate honesty flag; Leg B = nemotron true cache-aware streaming via sherpa-onnx 1120ms int8 export (att_context_right=13, winpepper's production lookahead), downloaded to `/tmp/stt-eval/models/`), the commands:

```bash
/tmp/stt-eval/venv/bin/pip install sherpa-onnx
/tmp/stt-eval/venv/bin/python py/parakeet_stream.py --selftest|--smoke|--mode accuracy|--mode latency --clip clip1
/tmp/stt-eval/venv/bin/python py/nemotron_stream.py --selftest|--smoke|--mode accuracy|--mode latency|--mode parity
```

the metrics they add (parity vs own batch, TTFI / post-stop latency / feed RTF at real-time 50 ms pacing), the pacing-independence protocol, and that both legs are $0 (ledger entries recorded). Do not include any transcript-derived content.

- [ ] **Step 4: Run ALL selftest gates**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
```
Expected: all four print their OK line. (No repo TS touched → no tsc/npm-test needed; verify with `git status` that nothing under `electron/` or `src/` changed.)

- [ ] **Step 5: Privacy audit of everything being committed**

```bash
cd /home/dan/code/iago/.worktrees/stt-local-streaming
git log --stat main..HEAD          # only tools/stt-eval/** and docs/plans/** paths
git diff main..HEAD -- tools/stt-eval/ | grep -iE "clip[0-9]\.(txt|gold)|D&D Meet" && echo LEAK || echo clean
```
Expected: `clean`. Manually skim the diff for any transcript text, speaker names, or campaign proper nouns; commit messages likewise.

- [ ] **Step 6: Final commit**

```bash
git add tools/stt-eval/py/make_report.py tools/stt-eval/README.md
git commit -m "docs(stt-eval): redo recommendation with local streaming verdict; README for new legs

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

The final recap to the user must convey the redone verdict with the key numbers: nemotron-stream WER / PN recall / post-stop latency / feed RTF vs Deepgram nova-3 (0.179 / 94% / 605 ms), and the Leg A confirmed/not-confirmed verdict on winpepper's blank-collapse finding.

---

## Self-Review (performed at plan time)

**Spec coverage:** Leg A exact parameters (200/100 frames, floor((T-1)/F)+1 with empirical F, running mean/var, LSTM [2,1,640] + CarryAdvance, RMS gate 0.002, mel matching batch front-end with onnx-asr as reference, fell_back/degenerate flag, no silent batch substitution) → Tasks 2–4. Leg B (sherpa-onnx 1120ms export verified via sandbox load-bearing validation + Task 1 smoke gate; transcribe.cpp fallback ladder; N/A-with-reasons bound) → Tasks 1, 5. Eval protocol (existing clips/gold verified with contingencies + $2 gold cap; WER/parity/proper-noun/latency metrics; real-time 50 ms pacing; one-clip latency; pacing-independence verification before fast-fed accuracy reuse) → Tasks 1, 4, 5, 6. Report update + full RECOMMENDATION redo incl. RTF-on-CPU caveat, diarization, $0 cost, Leg A winpepper verdict → Tasks 6–7. Harness extension not rewrite, $0 spend-ledger entries, --selftest for windowing math/fell-back flag/parity, README, privacy, conventional commits with trailer → throughout. The eval RUN itself is embedded in Tasks 4–5 with expected outputs. No known gaps; no requirements deferred.

**Type consistency notes for reviewers:** `read_wav16k` is deliberately defined in BOTH standalone scripts (harness convention: no shared leg library). `ChunkedTranscriber.vocab` is set in `__init__` and consumed by `write_artifacts`/`detok`. Meta field names (`ttfiMs`, `postStopMs`, `feedRtfCpu`, `degenerate`, `zeroTokenChunksPostFirst`, `chunks`, `parityWerClip1`) are shared verbatim between Tasks 4/5 (producers) and Task 6 (consumer).

**Known plan-time uncertainties (handled in-task, not deferred):** sherpa-onnx `feature_dim` (Task 1 Step 5 verification note + smoke gate — since validated working at 80); onnx-asr `Preprocessor` import path (pre-corrected to `onnx_asr.preprocessors.numpy_preprocessor`; Task 2 Step 4 fix protocol retained); `make_report.py` line anchors may drift (Task 6 instructs matching by name); vocab.txt format (defensive parse + logits-length assert in Task 4).

## Load-bearing validation (2026-07-29, post-plan)

Eleven load-bearing assumptions were surfaced and adjudicated before execution (ledger + evidence: workflow logs `load-bearing-ledger.md`, `reports/V1–V5.md`). **Verified:** sherpa-onnx pip wheel works on this box (1.13.4); the nemotron int8 exports download/load/decode via the exact `from_transducer` call in Task 1; ONE stream handles a full 900 s clip with no endpoint resets or truncation (conditional on endpointing staying disabled — now pinned); production audio-path facts for honest scoping (16 kHz mono PCM16 canonical — matches the harness format); fp32 parakeet emits tokens on short start/mid-utterance windows via onnx-asr (Leg A's first-chunk arbiter is valid); the 1120ms export beats 560ms/160ms on WER, RTF, and word yield on clip1. **Falsified and fixed in this plan:** (1) "160ms export = winpepper's cadence" conflated FEED size with MODEL chunk — winpepper's production ran att_context_right=13 = the 1120ms export; primary export switched, ladder now 1120→560→160, prose/constants corrected; (2) full-buffer mel recompute in Leg A latency mode measured ~5.2 s/call at a 900 s buffer (aggregate ~1.3× real time) — replaced with `incremental_mel` windowed recompute, equality-gated in Task 2's selftest; (3) "populating `transcripts/nemotron/` can't affect adjudication" — adjudicate skips only on an `na` meta KEY and otherwise FATALs on missing `segments.jsonl` (safely, $0, cache intact); new Global Constraints rule pins the contract. **Accepted residual risk:** gold-anchoring asymmetry (judge never saw the new legs' outputs) — proxy-bounded at ≤0.011 WER inter-provider spread; Task 7 caveat (e) now mandates stating it and treating ≲0.01–0.02 WER gaps as ties. **Deferred to in-task gates:** the mel-parity tolerance itself (Task 2 selftest is the arbiter). Edited tasks were re-reviewed for cross-task consistency: `incremental_mel` is produced in Task 2 and consumed in Task 4; meta field names unchanged; all embedded expectations now reference the 1120ms export.
