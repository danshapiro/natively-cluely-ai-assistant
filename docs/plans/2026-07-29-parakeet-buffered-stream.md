# Parakeet Buffered-Stream Leg Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Make parakeet-tdt-0.6b-v3 benchmarkable as a WORKING streaming provider in the STT eval harness via buffered sliding-window re-decode with stable-prefix commitment, RUN the benchmark on the 3-clip corpus, and REDO the recommendation in `/tmp/stt-eval/report.md` (third revision).

**Architecture:** A new leg `tools/stt-eval/py/parakeet_buffered.py` (leg id `parakeet-buffered-stream`) uses the model exclusively in its proven regime: whole-window batch TDT decode (the same ONNX sessions and mel front-end as the dead `parakeet_stream.py` leg, via its `load_sessions()`/`log_mel()`), re-decoding a rolling 18 s window as audio arrives and committing text by LocalAgreement-2 stable-prefix agreement between consecutive decodes. The window start slides only over committed audio. Adaptive cadence (next decode starts when the previous finishes and ≥ 2 s of new audio exists) with achieved-cadence and decode-lag instrumentation and a hard lag-abort guard. The old cache-carry leg (`parakeet-stream`, DEGENERATE) stays in the harness and report as the negative baseline.

**Tech Stack:** Python 3.12 (`/tmp/stt-eval/venv`), numpy, onnxruntime (CPU EP) via raw sessions, jiwer (report side), stdlib `threading` for the real-time feeder. No new dependencies.

## Global Constraints

- **PRIVACY:** clips/gold/transcripts are private. ALL run outputs go under `/tmp/stt-eval/` (`STT_EVAL_OUT`). Nothing derived from the audio — no transcript text, no speaker names — in committed files, commit messages, or this repo. `report.md` is NEVER committed.
- **Spend:** $0 expected. Every run logs a `$0` ledger entry via `add_spend_zero`. Gold regeneration contingency via OneCLI gateway capped at $2 (only if gold is missing — it exists).
- **No product code changes:** `electron/` and `src/` untouched. Only `tools/stt-eval/` and `docs/plans/` change. `tsc` not required (no repo TS touched). npm-test baseline protocol not required.
- **Worktree:** all work in `/home/dan/code/iago/.worktrees/parakeet-buffered-stream`; run all commands from that repo root.
- **Python:** run scripts with `/tmp/stt-eval/venv/bin/python`. No new pip installs needed (numpy/onnxruntime/onnx-asr/jiwer verified present).
- **Selftests must pass:** `--selftest` in every touched Python script is pure logic — no ONNX sessions, no network, no corpus access (importing `NemoPreprocessorNumpy` for mel parity, as `parakeet_stream.py` already does, is the one allowed exception pattern; the new leg's selftest does not need even that).
- **Commits:** conventional commits, one focused concern each, EVERY commit carries the trailer line exactly:
  `Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>`
- **Model:** HF hub cache `istupakov/parakeet-tdt-0.6b-v3-onnx` (verified present at `~/.cache/huggingface/hub/models--istupakov--parakeet-tdt-0.6b-v3-onnx`, 2.4 GB); `load_sessions()` already resolves it `local_files_only=True` first.
- **The RUN is part of this plan** (Tasks 7–8): execute the benchmark, verify outputs, regenerate the report with the redone recommendation.

## Background facts (verified against the worktree at HEAD `4e51341`)

- `tools/stt-eval/py/parakeet_stream.py` exports the reusable primitives (exact lines): `log_mel(samples) -> np.ndarray [T,128]` raw un-normalized mel, `T = len//160 + 1` (`:57`); `load_sessions() -> (encode, joint, vocab, blank_id)` (`:256`) where `encode(feats[T,128]) -> ([1,1024,T'], valid_len)` and `joint(enc_frame[1,1024,1], token, h, c) -> (logits_8198, h2, c2)`; `read_wav16k(path)` (`:297`); `add_spend_zero(leg, note)` (`:304`); constants `SR=16000`, `HOP=160`, `MAX_TOKENS_PER_STEP=10`.
- vocab has 8193 entries (blank `<blk>` = id 8192 = `len(vocab)-1`); joint logits are `[8193 vocab | 5 duration bins]`; one encoder frame = 0.08 s (10 ms hop × 8 subsampling).
- Batch behavior to replicate per-window: 16 kHz mono float32 (`int16/32768`), no gain normalization, per-utterance masked CMVN with `ddof=1` and `+1e-5` on std over `len//160` frames.
- `make_report.py` integration points: `PROVIDERS` (`:16`), `LABELS` (`:17-20`), `STREAM_PAIRS` (`:21`), local-streaming latency loop (`:259`, hardcoded leg tuple, reads `$OUT/transcripts/<leg>-latency/clip1.meta.json`), cost seed tuple (`:271`), RECOMMENDATION prose block (`:298-369`, includes an unguarded `wer['parakeet'][0]` at `:342`). Line numbers are pre-edit anchors; re-locate by content.
- Existing measured baselines (already in `/tmp/stt-eval/report.md`): deepgram nova-3 WER 0.179 / 94% proper nouns / 605 ms post-stop; parakeet batch 0.185 / 96%, RTF 0.244; nemotron-stream 0.233 / 85% / TTFI 1405 ms / post-stop 178 ms; parakeet-stream 0.902, parity 0.892, DEGENERATE (1157/1349 zero-token post-first chunks).
- CPU feasibility (MEASURED during plan validation, real sessions on clip1, under adverse concurrent load): 8/12/18/30 s windows decode in median 1.13/1.68/2.21/4.80 s (RTF 0.12–0.16; an independent probe saw 3.6–3.7 s at 18 s — the batch figure 0.244 was conservative). Adaptive cadence keeps lag bounded because each decode's window end jumps to the current fed position, so steady-state lag ≈ one window's decode time (~2–5 s), far under `LAG_ABORT_S=20`. Expected achieved cadence ~2–5 s; expected commit lag ≈ agreement wait (one more cadence) + decode + holdback (~5–14 s). The benchmark run still MEASURES all of these; feeder-thread pacing was validated too (50 ms tick deadline slip max 13.6 ms during real decodes — GIL is released by ORT).
- Corpus verified present: 3 clips × 900 s (`/tmp/stt-eval/audio/clipN.16k.wav` + `manifest.json`), gold (`/tmp/stt-eval/gold/clipN.gold.txt`), parakeet batch transcripts (`/tmp/stt-eval/transcripts/parakeet/`), venv working (Python 3.12.3).

### Load-bearing validation record (2026-07-29, Stage 2)

Eleven load-bearing assumptions were independently validated before execution (9 verified, 2 falsified and fixed in this plan). Full ledger with evidence: `/home/dan/code/iago/.worktrees/.the-usual-logs/parakeet-buffered-stream/load-bearing-ledger.md`. Facts an implementer should trust without re-deriving:

- **Decode loop semantics (verified)**: the pinned `decode_window` in Task 1 was differentially tested against both `parakeet_stream.decode_frames` and the onnx-asr 0.12.0 reference (5000 random scripted trials + edge cases, 0 mismatches). Logits split [8193|5], blank 8192, h/c `(2,1,640)` zero-init, non-blank-only state update, cap-then-advance duration semantics all confirmed against the real ONNX model. `MAX_TOKENS_PER_STEP=10` is valid because this snapshot's config.json lacks `max_tokens_per_step`.
- **Timing (measured)**: see the CPU-feasibility bullet above; feeder-thread 50 ms pacing holds during real decodes (max slip 13.6 ms).
- **Token time stability (measured)**: matched-word |Δend| across overlapping re-decodes: p50 0.00 s, p99 0.24 s, max 0.34 s — `SKIP_TOL_S=0.25` holds with a thin margin (0.72% of words exceed it; 0 duplicate-leak events in 42 decodes). Keep 0.25; rare single-word dup/drop near the boundary is possible and `segments.jsonl` is the debug surface.
- **LocalAgreement-2 convergence (measured)**: commitment progressed in all probed regions (no stall > 4 decodes, 0 forced commits in ~14-step sequences), but one window grew to 28.5 s of the 30 s cap — the force valve WILL matter over 45 min.
- **Holdback (falsified as originally framed)**: holdback contains window-edge *excess* instability (33% disagreement inside the last 1.5 s vs ~10% outside), but words are NOT "essentially stable" outside it — ~8–10% single-decode flicker persists everywhere. Commit safety therefore rests on LA-2 double-agreement, and force-committed words (which bypass it) inherit that flicker.
- **Lag-abort predicate (falsified, fixed)**: under overload, the `WINDOW_MAX_S` cap makes lag PLATEAU above the limit instead of growing monotonically; the original "monotonically-growing" predicate never fires (simulation over measured decode times: one seed missed an entire 900 s overloaded run). The predicate in Task 3 is now "`LAG_ABORT_WINDOW` consecutive over-limit lags", which fires promptly with zero false fires up to 4× overload. Note the residual grey zone: a run can plateau just below 20 s lag and count as "viable" — the reported `commitLagMedianMs/P90/maxLagS` numbers carry that truth into the recommendation.
- **Vocab convention (verified)**: 8193 entries, `<blk>`=8192 last, 4172 `▁`-pieces / 4021 continuations, 15 standalone punctuation pieces that append per the Task 2 merging rules; 0 byte-fallback pieces.
- **Environment (verified)**: HF cache (2.4 GB), venv imports, corpus/gold/batch transcripts, and both sibling selftests (sherpa_onnx 1.13.4 present) all confirmed; Task 7 Step 1 re-checks at run time because `/tmp` is volatile.
- **Window-size transfer (measured)**: 30 s-vs-N tiling divergence: 18 s 0.025, 12 s 0.037, 8 s 0.067 — WINDOW_S=18 is sound; the 8 s sweep rung costs real accuracy.

## Parameters (single source of truth: constants in `parakeet_buffered.py`)

| Constant | Start value | Meaning |
|---|---|---|
| `WINDOW_S` | 18.0 | target decode window length (s) |
| `WINDOW_MAX_S` | 30.0 | hard window cap (= batch leg's proven chunk size); force-commit beyond |
| `EMIT_S` | 2.0 | minimum new audio between decode launches (s) |
| `TAIL_KEEP_S` | 1.5 | committed audio kept in-window for decode context |
| `HOLDBACK_S` | 1.5 | never commit words ending within this of the window end |
| `SKIP_TOL_S` | 0.25 | tolerance when skipping already-committed words in a re-decode |
| `LAG_ABORT_S` | 20.0 | decode-lag hard limit |
| `LAG_ABORT_WINDOW` | 4 | consecutive over-limit lags → abort (no monotonicity requirement — see validation note) |
| `FEED_CHUNK` | 800 | 50 ms feed granularity at 16 kHz (matches other legs) |
| `FRAME_S` | 0.08 | seconds per encoder output frame |

Fallback sweep if the leg lag-aborts (Task 7 Step 6): `(WINDOW_S=12.0, EMIT_S=3.0)`, then `(WINDOW_S=8.0, EMIT_S=4.0)`. If all three settings abort, the leg is non-viable on this CPU — that IS a valid result; report it (Task 8 handles that branch). Validation note: tiling-parity probes showed divergence from the proven 30 s regime grows as windows shrink (word-level divergence vs 30 s tiling: 18 s ≈ 0.025, 12 s ≈ 0.037, 8 s ≈ 0.067), so the 8 s rung trades real accuracy for feasibility — expect visibly worse WER there and say so in the report if it is used.

## File Structure

- Create: `tools/stt-eval/py/parakeet_buffered.py` — the entire new leg: window decode, commitment, window bookkeeping, orchestrator, paced/fast feeds, CLI, selftest. One file mirrors the established one-file-per-leg pattern (`parakeet_stream.py`, `nemotron_stream.py`).
- Modify: `tools/stt-eval/py/make_report.py` — provider/label/parity/latency/cost wiring + extended local-latency table + RECOMMENDATION third revision + selftest additions.
- Modify: `tools/stt-eval/README.md` — Leg C section, commands, tests list.
- Runtime outputs (NOT committed): `/tmp/stt-eval/transcripts/parakeet-buffered-stream{,-latency}/`, `/tmp/stt-eval/traces/parakeet-buffered-stream-latency-clip1.jsonl`, `/tmp/stt-eval/report.md`.

---

### Task 1: Window decode primitive with token time indices

**Files:**
- Create: `tools/stt-eval/py/parakeet_buffered.py`
- Test: same file, `selftest()` (run via `--selftest`)

**Interfaces:**
- Consumes: `parakeet_stream.log_mel`, `parakeet_stream.load_sessions` closures' shapes (encode: `[T,128] -> ([1,1024,T'], int)`; joint: `(enc_frame[1,1024,1], token:int, h, c) -> (logits_1d[8198], h2, c2)`), `parakeet_stream.MAX_TOKENS_PER_STEP`.
- Produces (used by Tasks 2–5):
  - `window_normalize(feats: np.ndarray) -> np.ndarray` — per-mel-bin CMVN, ddof=1, +1e-5 on std, float32, shape-preserving.
  - `decode_window(encode, joint, feats, vocab_size: int, blank_id: int) -> list[tuple[int, int]]` — fresh-state greedy TDT over one window; returns `(token_id, enc_frame_idx)` pairs in emission order.
  - Test stubs `_fake_encode(n_frames)` and `_scripted_joint(script, vocab_size, blank_id)` (reused by later selftest sections).
  - All constants from the Parameters table above.

- [ ] **Step 1: Write the scaffold with failing selftest**

Create `tools/stt-eval/py/parakeet_buffered.py`:

```python
"""Leg C: parakeet-buffered-stream - buffered sliding-window re-decode with
stable-prefix commitment (LocalAgreement-2), for parakeet-tdt-0.6b-v3.

The cache-carry leg (parakeet_stream.py) blank-collapses at the model level;
this leg only ever uses the model in its proven regime: whole-window batch
decode with per-window CMVN. See docs/plans/2026-07-29-parakeet-buffered-stream.md.

PRIVACY: all outputs under $STT_EVAL_OUT (default /tmp/stt-eval). Never commit
anything derived from the audio.
"""

import json
import os
import sys
import threading
import time
from pathlib import Path

import numpy as np

from parakeet_stream import (
    MAX_TOKENS_PER_STEP,
    SR,
    add_spend_zero,
    load_sessions,
    log_mel,
    read_wav16k,
)

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
MODEL = "istupakov/parakeet-tdt-0.6b-v3-onnx"

FRAME_S = 0.08          # one encoder frame: 10 ms hop x 8 subsampling
WINDOW_S = 18.0         # target decode window
WINDOW_MAX_S = 30.0     # hard cap (= batch leg's proven 30 s chunk); force-commit beyond
EMIT_S = 2.0            # min new audio between decode launches
TAIL_KEEP_S = 1.5       # committed audio kept in-window for context
HOLDBACK_S = 1.5        # never commit words ending within this of window end
SKIP_TOL_S = 0.25       # tolerance skipping already-committed words on re-decode
LAG_ABORT_S = 20.0      # decode-lag hard limit
LAG_ABORT_WINDOW = 4    # consecutive over-limit lags -> abort
FEED_CHUNK = 800        # 50 ms at 16 kHz


def window_normalize(feats):
    """Whole-window CMVN, mirroring onnx-asr's masked per-utterance stats:
    per-mel-bin mean/std over all frames, ddof=1, +1e-5 on std."""
    raise NotImplementedError


def decode_window(encode, joint, feats, vocab_size, blank_id):
    """Fresh-state greedy TDT decode of one normalized window [T,128].
    Returns [(token_id, enc_frame_idx)] in emission order."""
    raise NotImplementedError


def selftest():
    # --- window_normalize ---
    rng = np.random.default_rng(0)
    x = rng.normal(3.0, 2.0, size=(50, 4)).astype(np.float32)
    y = window_normalize(x)
    assert y.shape == x.shape and y.dtype == np.float32
    ref = (x - x.mean(axis=0)) / (x.std(axis=0, ddof=1) + 1e-5)
    assert np.abs(y - ref).max() < 1e-5
    flat = np.ones((10, 4), np.float32)
    assert np.isfinite(window_normalize(flat)).all()  # zero-variance guarded

    # --- decode_window against a scripted joint ---
    VS, BLK = 8, 7
    # (a) simple emissions with duration skips
    enc_a = _fake_encode(4)
    j_a = _scripted_joint({0: [(1, 2)], 2: [(2, 1)]}, VS, BLK)
    assert decode_window(enc_a, j_a, None, VS, BLK) == [(1, 0), (2, 2)]
    # (b) multiple dur-0 emissions on one frame
    j_b = _scripted_joint({0: [(1, 0), (2, 0), (3, 1)]}, VS, BLK)
    assert decode_window(_fake_encode(2), j_b, None, VS, BLK) == [
        (1, 0), (2, 0), (3, 0)]
    # (c) blank with dur 0 advances by 1 (terminates)
    j_c = _scripted_joint({0: [(BLK, 0)]}, VS, BLK)
    assert decode_window(_fake_encode(2), j_c, None, VS, BLK) == []
    # (d) MAX_TOKENS_PER_STEP caps a runaway frame
    j_d = _scripted_joint({0: [(1, 0)] * 15}, VS, BLK)
    got = decode_window(_fake_encode(2), j_d, None, VS, BLK)
    assert len([p for p in got if p[1] == 0]) == MAX_TOKENS_PER_STEP

    print("parakeet_buffered selftest OK")


def _fake_encode(n_frames):
    """Encoder stub: enc[0,0,t] = t so the scripted joint can read the frame."""
    enc = np.zeros((1, 4, n_frames), np.float32)
    enc[0, 0, :] = np.arange(n_frames)
    return lambda feats: (enc, n_frames)


def _scripted_joint(script, vocab_size, blank_id):
    """script: {frame: [(tok, dur), ...]} consumed per visit; default blank/1."""
    state = {k: list(v) for k, v in script.items()}

    def joint(enc_frame, token, h, c):
        fr = int(enc_frame[0, 0, 0])
        q = state.get(fr)
        tok, dur = q.pop(0) if q else (blank_id, 1)
        logits = np.full(vocab_size + 5, -10.0, np.float32)
        logits[tok] = 10.0
        logits[vocab_size + dur] = 10.0
        return logits, h, c

    return joint


def main(argv):
    if "--selftest" in argv:
        selftest()
        return
    raise SystemExit("usage: parakeet_buffered.py --selftest")


if __name__ == "__main__":
    main(sys.argv[1:])
```

Note `decode_window`'s stub-friendly design: `_fake_encode` ignores `feats`, so selftests pass `feats=None`.

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: FAIL with `NotImplementedError` (from `window_normalize`).

- [ ] **Step 3: Implement `window_normalize` and `decode_window`**

Replace the two stubs:

```python
def window_normalize(feats):
    """Whole-window CMVN, mirroring onnx-asr's masked per-utterance stats:
    per-mel-bin mean/std over all frames, ddof=1, +1e-5 on std."""
    mu = feats.mean(axis=0)
    sd = feats.std(axis=0, ddof=1) + 1e-5
    return ((feats - mu) / sd).astype(np.float32)


def decode_window(encode, joint, feats, vocab_size, blank_id):
    """Fresh-state greedy TDT decode of one normalized window [T,128].
    Returns [(token_id, enc_frame_idx)] in emission order.

    TDT semantics (mirrors parakeet_stream.decode_frames, minus cross-chunk
    carry state, plus per-token frame indices): joint logits are
    [vocab | 5 duration bins]; non-blank with dur 0 stays on the frame
    (bounded by MAX_TOKENS_PER_STEP); otherwise advance by max(dur, 1)."""
    enc, valid = encode(feats)
    h = np.zeros((2, 1, 640), np.float32)
    c = np.zeros((2, 1, 640), np.float32)
    last = blank_id
    pairs = []
    t = 0
    emitted_here = 0
    while t < valid:
        logits, h2, c2 = joint(enc[:, :, t:t + 1], last, h, c)
        tok = int(np.argmax(logits[:vocab_size]))
        dur = int(np.argmax(logits[vocab_size:]))
        if tok != blank_id:
            pairs.append((tok, t))
            last, h, c = tok, h2, c2
            emitted_here += 1
            if dur == 0 and emitted_here < MAX_TOKENS_PER_STEP:
                continue
        t += max(dur, 1)
        emitted_here = 0
    return pairs
```

- [ ] **Step 4: Run selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: `parakeet_buffered selftest OK`

Also confirm the sibling selftest still passes (shared imports untouched):
`/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest`
Expected: `parakeet_stream selftest OK` (exact wording per that file; any `... OK` line).

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "feat(stt-eval): buffered-window TDT decode with token time indices" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: Word assembly and stable-prefix commitment (LocalAgreement-2)

**Files:**
- Modify: `tools/stt-eval/py/parakeet_buffered.py`
- Test: same file, `selftest()` additions

**Interfaces:**
- Consumes: `decode_window` output shape `list[tuple[int, int]]`; `FRAME_S`, `HOLDBACK_S`, `SKIP_TOL_S`.
- Produces (used by Tasks 4–5):
  - `words_with_times(pairs, vocab, window_start_s: float) -> list[tuple[str, float, float]]` — `(word, start_s, end_s)` in absolute clip time.
  - `agree_prefix(prev: list, cur: list) -> int` — length of the agreeing word-text prefix.
  - `class CommitState` with: `committed: list[tuple[str, float, float]]` (append-only), `committed_upto_s: float`, `interim: list`, `update(words, window_end_s) -> list` (newly committed), `force_commit_until(cutoff_s) -> list`, `finalize(words) -> list`, `text() -> str`.

- [ ] **Step 1: Write the failing selftest additions**

Append inside `selftest()` (before the final `print`):

```python
    # --- words_with_times: SentencePiece piece merging + frame->time ---
    vocab = ["\u2581hi", "\u2581there", ",", "\u2581friend"]
    pairs = [(0, 0), (1, 5), (2, 6), (3, 10)]
    ws = words_with_times(pairs, vocab, window_start_s=10.0)
    assert ws == [("hi", 10.0, 10.0), ("there,", 10.4, 10.48),
                  ("friend", 10.8, 10.8)]

    # --- agree_prefix ---
    a = [("x", 0, 1), ("y", 1, 2), ("z", 2, 3)]
    b = [("x", 0, 1), ("y", 1, 2), ("w", 2, 3)]
    assert agree_prefix(a, b) == 2
    assert agree_prefix([], b) == 0

    def w(*names, t0=0.0, dt=1.0):
        return [(n, t0 + i * dt, t0 + i * dt + 0.5) for i, n in enumerate(names)]

    # --- CommitState: LocalAgreement-2 ---
    cs = CommitState()
    # first decode: nothing can commit (no previous decode to agree with)
    assert cs.update(w("a", "b", "c"), window_end_s=10.0) == []
    assert cs.interim == w("a", "b", "c")
    # second decode agrees on a,b but corrects c->d in the tail
    got = cs.update(w("a", "b", "d"), window_end_s=10.0)
    assert [x[0] for x in got] == ["a", "b"]
    assert [x[0] for x in cs.committed] == ["a", "b"]
    assert cs.committed_upto_s == 1.5
    assert [x[0] for x in cs.interim] == ["d"]
    # third decode agrees on d -> corrected word commits; "c" never committed
    got = cs.update(w("a", "b", "d"), window_end_s=10.0)
    assert [x[0] for x in got] == ["d"]
    assert [x[0] for x in cs.committed] == ["a", "b", "d"]

    # --- holdback: agreed words ending within HOLDBACK_S of window end wait ---
    cs2 = CommitState()
    cs2.update(w("p", "q"), window_end_s=2.0)
    got = cs2.update(w("p", "q"), window_end_s=2.0)  # q ends at 1.5 > 2.0-1.5
    assert [x[0] for x in got] == ["p"]
    assert [x[0] for x in cs2.interim] == ["q"]

    # --- skip filter: already-committed audio region is dropped on re-decode ---
    fresh = cs2._fresh(w("P", "q"))  # "P" ends 0.5 <= committed_upto+tol
    assert [x[0] for x in fresh] == ["q"]

    # --- immutability: committed is append-only across updates ---
    snap = list(cs.committed)
    cs.update(w("a", "b", "d", "e"), window_end_s=10.0)
    assert cs.committed[: len(snap)] == snap

    # --- force_commit_until: single-decode commit up to cutoff only ---
    cs3 = CommitState()
    cs3.update(w("m", "n", "o"), window_end_s=30.0)
    took = cs3.force_commit_until(1.6)  # m ends .5, n ends 1.5, o ends 2.5
    assert [x[0] for x in took] == ["m", "n"]
    assert [x[0] for x in cs3.interim] == ["o"]
    assert cs3.committed_upto_s == 1.5

    # --- finalize: end-of-clip flush commits the whole remaining tail ---
    got = cs3.finalize(w("m", "n", "o", "p"))
    assert [x[0] for x in got] == ["o", "p"]
    assert cs3.text() == "m n o p"
    assert cs3.interim == []
```

Note on the `words_with_times` expectation: token frame 5 at `FRAME_S=0.08` from window start 10.0 → 10.4; the trailing punctuation piece `","` (no `\u2581` prefix) merges into `there` and extends its end to frame 6 → 10.48.

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: FAIL with `NameError: name 'words_with_times' is not defined`.

- [ ] **Step 3: Implement the commitment layer**

Add above `selftest()`:

```python
def words_with_times(pairs, vocab, window_start_s):
    """Merge SentencePiece pieces into words with absolute clip times.
    A piece starting with '\u2581' begins a new word; others append to the
    previous word. Word start = first token's frame time, end = last's.
    Times are approximate: TDT frame indices, 0.08 s granularity, and the
    model may emit a token 1-2 frames after its acoustics."""
    words = []
    for tok, fr in pairs:
        piece = vocab[tok]
        t = round(window_start_s + fr * FRAME_S, 4)
        if piece.startswith("\u2581") or not words:
            words.append([piece.lstrip("\u2581"), t, t])
        else:
            words[-1][0] += piece
            words[-1][2] = t
    return [(wd, s, e) for wd, s, e in words if wd]


def agree_prefix(prev, cur):
    """Length of the common word-text prefix of two word lists."""
    n = 0
    for a, b in zip(prev, cur):
        if a[0] != b[0]:
            break
        n += 1
    return n


class CommitState:
    """LocalAgreement-2 stable-prefix commitment over consecutive decodes.

    Committed text is immutable. A word commits once two successive window
    decodes agree on the word-text prefix up to and including it, unless it
    ends within HOLDBACK_S of the current window end (unstable tail)."""

    def __init__(self):
        self.committed = []        # [(word, start_s, end_s)] append-only
        self.committed_upto_s = 0.0
        self.prev_tail = None      # previous decode's uncommitted words
        self.interim = []          # current uncommitted tail

    def _fresh(self, words):
        """Drop words already covered by committed audio (with tolerance)."""
        return [w for w in words
                if w[2] > self.committed_upto_s + SKIP_TOL_S]

    def update(self, words, window_end_s):
        """words: full decode of the current window (absolute times).
        Returns the newly committed words."""
        fresh = self._fresh(words)
        newly = []
        if self.prev_tail is not None:
            n = agree_prefix(self.prev_tail, fresh)
            for w in fresh[:n]:
                if w[2] > window_end_s - HOLDBACK_S:
                    break
                newly.append(w)
        self.committed.extend(newly)
        if newly:
            self.committed_upto_s = newly[-1][2]
        self.interim = fresh[len(newly):]
        # prev_tail must be the remaining UNCOMMITTED words: the next decode's
        # _fresh() drops committed audio, so keeping committed words here would
        # break prefix agreement forever after the first commit.
        self.prev_tail = list(self.interim)
        return newly

    def force_commit_until(self, cutoff_s):
        """Window-cap safety valve: single-decode commit of interim words
        ending at or before cutoff_s. Counted by the caller as forcedCommits.
        These words bypass LocalAgreement-2, so they carry single-decode
        quality (~8-10% word flicker measured in plan validation):
        forcedCommits is a QUALITY signal, not just a stall signal."""
        take = [w for w in self.interim if w[2] <= cutoff_s]
        self.committed.extend(take)
        if take:
            self.committed_upto_s = take[-1][2]
            self.interim = self.interim[len(take):]
        self.prev_tail = list(self.interim)
        return take

    def finalize(self, words):
        """End-of-clip flush: the final decode wins for the whole tail."""
        take = self._fresh(words)
        self.committed.extend(take)
        if take:
            self.committed_upto_s = take[-1][2]
        self.interim = []
        self.prev_tail = None
        return take

    def text(self):
        return " ".join(w for w, _, _ in self.committed)
```

- [ ] **Step 4: Run selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: `parakeet_buffered selftest OK`

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "feat(stt-eval): stable-prefix commitment for buffered streaming" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: Window-slide bookkeeping and lag-abort guard

**Files:**
- Modify: `tools/stt-eval/py/parakeet_buffered.py`
- Test: same file, `selftest()` additions

**Interfaces:**
- Consumes: constants `WINDOW_S`, `WINDOW_MAX_S`, `TAIL_KEEP_S`, `LAG_ABORT_S`, `LAG_ABORT_WINDOW`.
- Produces (used by Tasks 4–5):
  - `window_bounds(fed_s: float, committed_upto_s: float) -> tuple[float, float]`
  - `needs_force_commit(fed_s: float, committed_upto_s: float) -> bool`
  - `force_commit_cutoff(fed_s: float) -> float`
  - `lag_abort(lags: list[float], limit_s=LAG_ABORT_S, window=LAG_ABORT_WINDOW) -> bool`

- [ ] **Step 1: Write the failing selftest additions**

Append inside `selftest()`:

```python
    # --- window bounds: slides only over committed audio ---
    assert window_bounds(10.0, 0.0) == (0.0, 10.0)          # shorter than window
    assert window_bounds(40.0, 30.0) == (22.0, 40.0)        # normal slide
    # commit point limits the slide (never drop uncommitted audio):
    assert window_bounds(40.0, 5.0) == (3.5, 40.0)          # 5.0 - TAIL_KEEP_S
    assert window_bounds(40.0, 0.0) == (0.0, 40.0)          # nothing committed
    # --- force-commit trigger + cutoff ---
    assert not needs_force_commit(40.0, 30.0)               # 18 s window
    assert needs_force_commit(40.0, 5.0)                    # 36.5 s > 30 s cap
    assert force_commit_cutoff(40.0) == 40.0 - WINDOW_MAX_S + TAIL_KEEP_S
    # after force-committing to the cutoff, the window fits the cap again:
    s, e = window_bounds(40.0, force_commit_cutoff(40.0))
    assert e - s <= WINDOW_MAX_S
    # --- lag abort guard ---
    assert not lag_abort([25.0, 26.0, 27.0])                # too few samples
    assert not lag_abort([1.0, 2.0, 3.0, 4.0])              # under the limit
    assert not lag_abort([25.0, 25.0, 19.0, 25.0])          # dip under limit resets the streak
    assert lag_abort([25.0, 24.0, 25.0, 24.5])              # sustained plateau over limit aborts
    assert lag_abort([19.0, 21.0, 23.0, 25.0, 26.0])        # monotone growth over limit aborts
```

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: FAIL with `NameError: name 'window_bounds' is not defined`.

- [ ] **Step 3: Implement**

Add above `selftest()`:

```python
def window_bounds(fed_s, committed_upto_s):
    """Decode window [start, end] over fed audio. The start slides forward
    ONLY across already-committed audio, keeping TAIL_KEEP_S of committed
    tail in-window for context. Uncommitted audio is never dropped."""
    start = max(0.0, fed_s - WINDOW_S)
    start = min(start, max(0.0, committed_upto_s - TAIL_KEEP_S))
    return round(start, 4), fed_s


def needs_force_commit(fed_s, committed_upto_s):
    start, end = window_bounds(fed_s, committed_upto_s)
    return (end - start) > WINDOW_MAX_S


def force_commit_cutoff(fed_s):
    return fed_s - WINDOW_MAX_S + TAIL_KEEP_S


def lag_abort(lags, limit_s=LAG_ABORT_S, window=LAG_ABORT_WINDOW):
    """True when decode lag stayed over limit_s for the last `window`
    consecutive decodes (fallen behind real time, unrecoverably).

    Deliberately NOT requiring monotone growth: under CPU overload the
    WINDOW_MAX_S cap makes decode time - and hence lag - PLATEAU above
    the limit rather than keep growing (validated by simulation against
    measured decode times), so a monotonicity requirement never fires."""
    if len(lags) < window:
        return False
    return all(x > limit_s for x in lags[-window:])
```

- [ ] **Step 4: Run selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: `parakeet_buffered selftest OK`

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "feat(stt-eval): window slide bookkeeping and lag-abort guard" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Orchestrator, artifacts, and smoke CLI (first ONNX end-to-end)

**Files:**
- Modify: `tools/stt-eval/py/parakeet_buffered.py`

**Interfaces:**
- Consumes: everything from Tasks 1–3; `load_sessions()`, `log_mel()`, `read_wav16k()`, `add_spend_zero()` from `parakeet_stream`; `$OUT/audio/manifest.json` (`clips[].clipId`, `clips[].wav16k`).
- Produces (used by Tasks 5, 7):
  - `class BufferedTranscriber(encode, joint, vocab, blank_id, capacity_samples: int)` with: `feed(buf: np.ndarray) -> None`, `fed_s: float` (property), `decode_due() -> bool`, `decode_once() -> tuple[dict, list]` (per-decode record, newly committed words), `decode_final() -> tuple[dict, list]`, fields `cs: CommitState`, `decodes: list[dict]`, `forced_commits: int`, `last_window_end_s: float`.
  - Per-decode record keys: `windowStartS, windowEndS, decodeWallS, nTokens, nCommitted, lagS` (`lagS` filled by the paced runner in Task 5, else `None`).
  - `run_fast(ct, samples) -> None` — fast-fed drive loop (debug/smoke only; published accuracy runs are real-time paced per Task 5).
  - `write_artifacts(prov, clip_id, ct, meta, out_root=None) -> str` — writes `<clip>.txt`, `<clip>.segments.jsonl`, `<clip>.meta.json`; returns transcript text.
  - `clips_by_id() -> dict[str, dict]` — manifest lookup.
  - CLI: `--smoke` (clip1 first 60 s, fast-fed, writes to `$OUT/smoke/`).

- [ ] **Step 1: Write the failing selftest additions (pure-logic orchestration)**

Append inside `selftest()` — drives `BufferedTranscriber` with the Task 1 stubs (no ONNX):

```python
    # --- BufferedTranscriber with stubbed encode/joint (no ONNX) ---
    VS2, BLK2 = 4, 3
    vocab2 = ["\u2581aa", "\u2581bb", "\u2581cc", "<blk>"]

    def stub_encode(feats):
        # ~12.5 frames/s like the real encoder: T' = T//8 for [T,128] input
        n = max(1, feats.shape[0] // 8)
        enc = np.zeros((1, 4, n), np.float32)
        enc[0, 0, :] = np.arange(n)
        return enc, n

    def stub_joint(enc_frame, token, h, c):
        fr = int(enc_frame[0, 0, 0])
        tok = fr % VS2 if fr % 2 == 0 and fr % VS2 != BLK2 else BLK2
        logits = np.full(VS2 + 5, -10.0, np.float32)
        logits[tok] = 10.0
        logits[VS2 + 1] = 10.0  # always dur 1
        return logits, h, c

    ct = BufferedTranscriber(stub_encode, stub_joint, vocab2, BLK2,
                             capacity_samples=SR * 10)
    ct.feed(np.zeros(SR * 2, np.float32))
    assert abs(ct.fed_s - 2.0) < 1e-9
    assert ct.decode_due()
    rec, newly = ct.decode_once()
    assert rec["windowStartS"] == 0.0 and rec["windowEndS"] == 2.0
    assert rec["nTokens"] > 0 and newly == []      # first decode: no agreement yet
    assert not ct.decode_due()                     # no new audio since decode
    ct.feed(np.zeros(SR * 2, np.float32))
    rec2, newly2 = ct.decode_once()
    assert len(newly2) > 0                         # deterministic stub agrees
    assert ct.cs.committed_upto_s <= rec2["windowEndS"] - HOLDBACK_S
    ct.feed(np.zeros(SR * 1, np.float32))
    rec3, final_words = ct.decode_final()
    assert ct.cs.interim == []                     # flush committed everything
    assert len(ct.decodes) == 3
    assert ct.cs.text()                            # non-empty transcript
```

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: FAIL with `NameError: name 'BufferedTranscriber' is not defined`.

- [ ] **Step 3: Implement orchestrator + artifacts + smoke**

Add above `selftest()`:

```python
class BufferedTranscriber:
    """Rolling-buffer orchestrator: feed audio, re-decode a sliding window,
    commit by stable-prefix agreement. Preallocated buffer (O(1) feed)."""

    def __init__(self, encode, joint, vocab, blank_id, capacity_samples):
        self.encode, self.joint = encode, joint
        self.vocab, self.blank_id = vocab, blank_id
        self.vocab_size = len(vocab)
        self.cs = CommitState()
        self.samples = np.zeros(capacity_samples, np.float32)
        self.n = 0
        self.decodes = []
        self.forced_commits = 0
        self.last_window_end_s = 0.0

    def feed(self, buf):
        self.samples[self.n:self.n + len(buf)] = buf
        self.n += len(buf)

    @property
    def fed_s(self):
        return self.n / SR

    def decode_due(self):
        return self.fed_s - self.last_window_end_s >= EMIT_S

    def _decode(self, final):
        fed_s = self.fed_s
        if needs_force_commit(fed_s, self.cs.committed_upto_s):
            took = self.cs.force_commit_until(force_commit_cutoff(fed_s))
            self.forced_commits += len(took)
        start_s, end_s = window_bounds(fed_s, self.cs.committed_upto_s)
        wav = self.samples[int(start_s * SR):int(end_s * SR)]
        feats = log_mel(wav)
        n_valid = len(wav) // 160
        feats = window_normalize(feats[:n_valid])
        t0 = time.monotonic()
        pairs = decode_window(self.encode, self.joint, feats,
                              self.vocab_size, self.blank_id)
        decode_wall = time.monotonic() - t0
        words = words_with_times(pairs, self.vocab, start_s)
        if final:
            newly = self.cs.finalize(words)
        else:
            newly = self.cs.update(words, end_s)
        rec = {"windowStartS": round(start_s, 2), "windowEndS": round(end_s, 2),
               "decodeWallS": round(decode_wall, 3), "nTokens": len(pairs),
               "nCommitted": len(newly), "lagS": None}
        self.decodes.append(rec)
        self.last_window_end_s = end_s
        return rec, newly

    def decode_once(self):
        return self._decode(final=False)

    def decode_final(self):
        """End-of-clip flush: decode the remaining uncommitted tail once more
        and commit all of it (final decode wins)."""
        return self._decode(final=True)


def run_fast(ct, samples):
    """Fast-fed drive loop (no pacing). Debug/smoke only - published accuracy
    runs are real-time paced (pacing affects what gets committed)."""
    step = int(EMIT_S * SR)
    for off in range(0, len(samples), step):
        ct.feed(samples[off:off + step])
        ct.decode_once()
    ct.decode_final()


def write_artifacts(prov, clip_id, ct, meta, out_root=None):
    d = (out_root or OUT) / "transcripts" / prov
    d.mkdir(parents=True, exist_ok=True)
    text = ct.cs.text()
    (d / f"{clip_id}.txt").write_text(text + "\n")
    with open(d / f"{clip_id}.segments.jsonl", "w") as f:
        for rec in ct.decodes:
            f.write(json.dumps(rec) + "\n")
    full = dict(meta)
    decode_walls = [r["decodeWallS"] for r in ct.decodes]
    full.update({
        "degenerate": len(ct.cs.committed) == 0,
        "decodes": len(ct.decodes),
        "committedWords": len(ct.cs.committed),
        "forcedCommits": ct.forced_commits,
        "decodeWallMedianS": round(_med(decode_walls), 3) if decode_walls else None,
        "windowS": WINDOW_S, "emitS": EMIT_S, "holdbackS": HOLDBACK_S,
        "windowMaxS": WINDOW_MAX_S, "tailKeepS": TAIL_KEEP_S,
    })
    (d / f"{clip_id}.meta.json").write_text(json.dumps(full, indent=2) + "\n")
    return text


def _med(xs):
    ys = sorted(xs)
    return ys[len(ys) // 2] if ys else 0.0


def clips_by_id():
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    return {c["clipId"]: c for c in manifest["clips"]}


def cmd_smoke():
    encode, joint, vocab, blank_id = load_sessions()
    clip = clips_by_id()["clip1"]
    samples = read_wav16k(clip["wav16k"])[: SR * 60]
    ct = BufferedTranscriber(encode, joint, vocab, blank_id,
                             capacity_samples=len(samples))
    t0 = time.monotonic()
    run_fast(ct, samples)
    wall = time.monotonic() - t0
    meta = {"provider": "parakeet-buffered-stream", "clip": "clip1",
            "mode": "smoke", "model": MODEL, "pacing": "fast-fed (smoke)",
            "audioSeconds": len(samples) / SR, "wallSeconds": round(wall, 2),
            "rtf": round(wall / (len(samples) / SR), 3), "lagAborted": False,
            "notes": "first 60 s of clip1, fast-fed"}
    write_artifacts("parakeet-buffered-stream", "clip1", ct, meta,
                    out_root=OUT / "smoke")
    add_spend_zero("parakeet-buffered-stream-clip1-smoke", "local smoke run")
    print(json.dumps({k: meta[k] for k in ("rtf", "wallSeconds")}
                     | {"decodes": len(ct.decodes),
                        "committedWords": len(ct.cs.committed),
                        "degenerate": len(ct.cs.committed) == 0}))
```

Replace `main` with:

```python
def main(argv):
    if "--selftest" in argv:
        selftest()
        return
    if "--smoke" in argv:
        cmd_smoke()
        return
    raise SystemExit("usage: parakeet_buffered.py --selftest | --smoke")
```

Note: `write_artifacts` uses `_med`, defined here and reused by Task 5's stats.

- [ ] **Step 4: Run selftest, then the real-model smoke**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: `parakeet_buffered selftest OK`

Run (loads 2.4 GB ONNX; ~2–5 min):
```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
timeout 600 /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --smoke
```
Expected: one JSON line, e.g. `{"rtf": 0.3-1.5, "wallSeconds": ..., "decodes": ~30, "committedWords": >50, "degenerate": false}`. **Gate: `degenerate` must be `false` and `committedWords > 50`** (60 s of dense speech). Sanity-read `/tmp/stt-eval/smoke/transcripts/parakeet-buffered-stream/clip1.txt` locally to confirm coherent English (do NOT copy its content anywhere).

If degenerate here, the window decode itself is broken (not a pacing issue) — debug `decode_window` against `parakeet_stream.decode_frames` on the same window before proceeding.

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "feat(stt-eval): parakeet-buffered-stream orchestrator, artifacts, smoke CLI" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: Real-time paced modes with commit-lag instrumentation

**Files:**
- Modify: `tools/stt-eval/py/parakeet_buffered.py`

**Interfaces:**
- Consumes: Tasks 1–4 symbols; `lag_abort`; the nemotron event-name convention (`feed_start`, `first_interim`, `last_sample`, `final`).
- Produces (used by Tasks 6–7):
  - `latency_from_events(events: list[dict]) -> dict` — `{"ttfiMs": float|None, "postStopMs": float}` (same semantics as `nemotron_stream.latency_from_events`: first occurrence wins).
  - `commit_lag_stats(commit_events, feed_start_t) -> dict` — `{"commitLagMedianMs", "commitLagP90Ms", "nCommitLagWords"}` where `commit_events` is `list[tuple[wall_t: float, words: list]]`.
  - `_p90(xs: list[float]) -> float`.
  - `run_paced_clip(clip_id: str, provider: str, write_trace: bool) -> dict` — full paced run; returns meta.
  - CLI: `--mode accuracy [--clip clipN]` (default: real-time paced, all 3 clips, provider `parakeet-buffered-stream`), `--mode latency [--clip clipN]` (default clip1, provider `parakeet-buffered-stream-latency`, writes trace).
  - Meta keys (accuracy): `provider, clip, mode, model, pacing, audioSeconds, wallSeconds, rtf, feedRtfCpu, feedRtfWall, ttfiMs, postStopMs, commitLagMedianMs, commitLagP90Ms, nCommitLagWords, cadenceMedianS, cadenceP90S, maxLagS, lagAborted, commitLagApprox, notes` + the `write_artifacts` additions from Task 4. Latency meta: same keys with `mode: "latency"`.
  - Trace: `$OUT/traces/parakeet-buffered-stream-latency-<clip>.jsonl` written as `.partial` then `os.replace`; lines `{"tWall": ..., "ev": "feed_start"|"first_interim"|"commit"|"last_sample"|"final", ...}` — commit lines carry counts (`nWords`, `uptoS`), never text.

- [ ] **Step 1: Write the failing selftest additions (pure logic)**

Append inside `selftest()`:

```python
    # --- latency_from_events (nemotron-compatible semantics) ---
    evs = [{"ev": "feed_start", "t": 10.0}, {"ev": "first_interim", "t": 14.2},
           {"ev": "first_interim", "t": 15.0},  # first occurrence wins
           {"ev": "last_sample", "t": 20.0}, {"ev": "final", "t": 21.5}]
    lat = latency_from_events(evs)
    # float tolerance, not equality: (14.2 - 10.0) * 1000 == 4199.999999999999
    # in IEEE doubles (same reason nemotron_stream.py:121 uses abs(...) < 1e-6)
    assert abs(lat["ttfiMs"] - 4200.0) < 1e-6
    assert abs(lat["postStopMs"] - 1500.0) < 1e-6
    assert latency_from_events(
        [{"ev": "feed_start", "t": 0.0}, {"ev": "last_sample", "t": 9.0},
         {"ev": "final", "t": 9.5}])["ttfiMs"] is None

    # --- commit lag: wall(word audio pos) = feed_start + end_s under pacing ---
    commits = [(105.0, [("a", 0.0, 1.0), ("b", 1.0, 2.0)]),
               (109.0, [("c", 2.0, 3.0)])]
    st = commit_lag_stats(commits, feed_start_t=100.0)
    # lags: a: 105-(100+1)=4s, b: 105-102=3s, c: 109-103=6s
    assert st["nCommitLagWords"] == 3
    assert st["commitLagMedianMs"] == 4000.0
    assert st["commitLagP90Ms"] == 6000.0

    # --- _p90 ---
    assert _p90([float(i) for i in range(1, 11)]) == 9.0
```

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: FAIL with `NameError: name 'latency_from_events' is not defined`.

- [ ] **Step 3: Implement paced runner + stats + CLI dispatch**

Add above `selftest()`:

```python
def latency_from_events(events):
    by = {}
    for e in events:
        by.setdefault(e["ev"], e["t"])
    ttfi = ((by["first_interim"] - by["feed_start"]) * 1000
            if "first_interim" in by else None)
    return {"ttfiMs": ttfi,
            "postStopMs": (by["final"] - by["last_sample"]) * 1000}


def commit_lag_stats(commit_events, feed_start_t):
    """Commit lag per word: commit wall time minus the wall time the word's
    audio END position was fed. APPROXIMATION: word end time comes from the
    TDT token frame index (0.08 s frames, tokens may trail their acoustics),
    and wall(t_audio) = feed_start_t + t_audio, exact under absolute-deadline
    pacing. No per-word forced alignment."""
    lags = []
    for wall_t, words in commit_events:
        for _, _, end_s in words:
            lags.append((wall_t - (feed_start_t + end_s)) * 1000.0)
    if not lags:
        return {"commitLagMedianMs": None, "commitLagP90Ms": None,
                "nCommitLagWords": 0}
    return {"commitLagMedianMs": round(_med(lags), 1),
            "commitLagP90Ms": round(_p90(lags), 1),
            "nCommitLagWords": len(lags)}


def _p90(xs):
    ys = sorted(xs)
    return ys[max(0, int(round(0.9 * len(ys))) - 1)] if ys else 0.0


def run_paced_clip(clip_id, provider, write_trace):
    """Real-time paced run of one clip. Feeder thread paces 50 ms buffers on
    an absolute-deadline schedule; the main thread decodes adaptively
    (whenever >= EMIT_S new audio exists and the previous decode finished)."""
    encode, joint, vocab, blank_id = load_sessions()
    clip = clips_by_id()[clip_id]
    samples = read_wav16k(clip["wav16k"])
    audio_s = len(samples) / SR
    ct = BufferedTranscriber(encode, joint, vocab, blank_id,
                             capacity_samples=len(samples))

    events = []
    ev = lambda name: events.append({"ev": name, "t": time.monotonic()})
    trace_path = OUT / "traces" / f"{provider}-{clip_id}.jsonl"
    trace = open(f"{trace_path}.partial", "w") if write_trace else None
    tr = (lambda **o: (trace.write(json.dumps({"tWall": time.time(), **o}) + "\n"),
                       trace.flush())) if trace else (lambda **o: None)

    done = threading.Event()

    def feeder():
        t_start = time.monotonic()
        for off in range(0, len(samples), FEED_CHUNK):
            deadline = t_start + off / SR
            now = time.monotonic()
            if now < deadline:
                time.sleep(deadline - now)
            ct.feed(samples[off:off + FEED_CHUNK])
        ev("last_sample"); tr(ev="last_sample")
        done.set()

    cpu0, wall0 = time.process_time(), time.monotonic()
    ev("feed_start"); tr(ev="feed_start")
    feed_start_t = events[0]["t"]
    th = threading.Thread(target=feeder, daemon=True)
    th.start()

    lags, decode_ends, commit_events = [], [], []
    saw_interim = False
    aborted = False
    while True:
        if done.is_set() and ct.fed_s - ct.last_window_end_s < 0.05:
            break
        if not ct.decode_due() and not done.is_set():
            time.sleep(0.05)
            continue
        rec, newly = ct.decode_once()
        now = time.monotonic()
        rec["lagS"] = round(ct.fed_s - rec["windowEndS"], 2)
        lags.append(rec["lagS"])
        decode_ends.append(now)
        if not saw_interim and (newly or ct.cs.interim):
            saw_interim = True
            ev("first_interim"); tr(ev="first_interim")
        if newly:
            commit_events.append((now, newly))
            tr(ev="commit", nWords=len(newly),
               uptoS=round(ct.cs.committed_upto_s, 2))
        if lag_abort(lags):
            aborted = True
            tr(ev="lag_abort", lags=lags[-LAG_ABORT_WINDOW:])
            break
    if not aborted:
        th.join()
        rec, newly = ct.decode_final()
        now = time.monotonic()
        if newly:
            commit_events.append((now, newly))
            tr(ev="commit", nWords=len(newly),
               uptoS=round(ct.cs.committed_upto_s, 2))
        if not saw_interim and ct.cs.committed:
            ev("first_interim"); tr(ev="first_interim")
    ev("final"); tr(ev="final")

    wall = time.monotonic() - wall0
    cadences = [b - a for a, b in zip(decode_ends, decode_ends[1:])]
    lat = latency_from_events(events) if done.is_set() else \
        {"ttfiMs": None, "postStopMs": None}
    meta = {"provider": provider, "clip": clip_id,
            "mode": "latency" if write_trace else "accuracy",
            "model": MODEL, "pacing": "real-time (absolute-deadline, 50 ms)",
            "audioSeconds": audio_s, "wallSeconds": round(wall, 2),
            "rtf": round(wall / audio_s, 3),
            "feedRtfCpu": round((time.process_time() - cpu0) / audio_s, 3),
            "feedRtfWall": round(wall / audio_s, 3),
            **lat,
            **commit_lag_stats(commit_events, feed_start_t),
            "cadenceMedianS": round(_med(cadences), 2) if cadences else None,
            "cadenceP90S": round(_p90(cadences), 2) if cadences else None,
            "maxLagS": max(lags) if lags else None,
            "lagAborted": aborted,
            "commitLagApprox": "word end = TDT token frame index (0.08 s); "
                               "wall(t_audio) = feed_start + t_audio under pacing",
            "notes": "buffered sliding-window re-decode, LocalAgreement-2"}
    if trace:
        trace.close()
        os.replace(f"{trace_path}.partial", trace_path)
    write_artifacts(provider, clip_id, ct, meta)
    print(json.dumps({k: meta[k] for k in
                      ("clip", "rtf", "ttfiMs", "postStopMs",
                       "commitLagMedianMs", "cadenceMedianS", "maxLagS",
                       "lagAborted")}))
    return meta


def cmd_accuracy(clip_ids):
    for cid in clip_ids:
        run_paced_clip(cid, "parakeet-buffered-stream", write_trace=False)
    add_spend_zero("parakeet-buffered-stream",
                   f"local accuracy run, {len(clip_ids)} clips, real-time paced")


def cmd_latency(clip_id="clip1"):
    run_paced_clip(clip_id, "parakeet-buffered-stream-latency", write_trace=True)
    add_spend_zero("parakeet-buffered-stream-latency",
                   "local latency run, clip1 real-time")
```

Replace `main` with (mirrors `parakeet_stream.main`'s precedence: `--selftest` > `--smoke` > `--mode`):

```python
def main(argv):
    if "--selftest" in argv:
        selftest()
        return
    if "--smoke" in argv:
        cmd_smoke()
        return
    mode = "accuracy"
    clip = None
    for i, a in enumerate(argv):
        if a == "--mode":
            mode = argv[i + 1]
        if a == "--clip":
            clip = argv[i + 1]
    if mode == "accuracy":
        cmd_accuracy([clip] if clip else ["clip1", "clip2", "clip3"])
    elif mode == "latency":
        cmd_latency(clip or "clip1")
    else:
        raise SystemExit(f"unknown --mode {mode}")
```

Thread-safety note (document in a comment): `feed()` writes into a preallocated array then bumps `self.n`; the decoder reads `self.n` once per use. CPython's GIL makes the int publish atomic; the decoder may see slightly stale `n`, which only delays a decode by one poll.

- [ ] **Step 4: Run selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`
Expected: `parakeet_buffered selftest OK`

Quick paced sanity run is deliberately NOT done here (a full clip is 15 min); Task 7 does the real runs. The smoke from Task 4 still passes if rerun.

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "feat(stt-eval): real-time paced modes with commit-lag instrumentation" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: Report integration for the new leg

**Files:**
- Modify: `tools/stt-eval/py/make_report.py`

**Interfaces:**
- Consumes: artifacts written by Tasks 4–5 (`$OUT/transcripts/parakeet-buffered-stream/<clip>.{txt,meta.json}`, `.../parakeet-buffered-stream-latency/clip1.meta.json`); meta keys `ttfiMs, postStopMs, feedRtfCpu, commitLagMedianMs, commitLagP90Ms, cadenceMedianS, maxLagS, lagAborted, forcedCommits, degenerate`.
- Produces: report rows for the new leg in the WER, parity, proper-noun, and local-streaming-latency tables; cost seeding; extended `local_latency_row(label, meta) -> str` with 4 new columns (`commitLagMedianMs`, `commitLagP90Ms`, `cadenceMedianS`, flags).

Line numbers below are anchors at HEAD `4e51341`; re-locate by content if drifted.

- [ ] **Step 1: Write the failing selftest additions**

In `make_report.py`'s `selftest()` (at `:376`), add at the end (before its final `print`):

```python
    # new leg is wired everywhere it must be
    assert "parakeet-buffered-stream" in PROVIDERS
    assert "parakeet-buffered-stream" in LABELS
    assert ("parakeet-buffered-stream", "parakeet") in STREAM_PAIRS
    # extended local-latency row renders new columns and tolerates absences
    row = local_latency_row("x", {"ttfiMs": 4200.0, "postStopMs": 900.0,
                                  "feedRtfCpu": 0.31,
                                  "commitLagMedianMs": 8100.0,
                                  "commitLagP90Ms": 12000.0,
                                  "cadenceMedianS": 4.6,
                                  "lagAborted": False, "forcedCommits": 0})
    assert "8100" in row and "4.6" in row and "aborted" not in row
    row2 = local_latency_row("y", {"ttfiMs": None, "postStopMs": 178.0,
                                   "feedRtfCpu": 0.9})
    assert "n/a" in row2  # legacy legs lack commit-lag keys
    row3 = local_latency_row("z", {"ttfiMs": 1.0, "postStopMs": 1.0,
                                   "feedRtfCpu": 0.1, "lagAborted": True})
    assert "LAG-ABORTED" in row3
```

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: FAIL with `AssertionError` (first new assert).

- [ ] **Step 3: Implement the wiring**

Edits to `make_report.py`:

1. `PROVIDERS` (`:16`): append `"parakeet-buffered-stream"`.
2. `LABELS` (`:17-20`): add `"parakeet-buffered-stream": "parakeet buffered-stream (local)"` (match the existing dict's label style exactly — read it first).
3. `STREAM_PAIRS` (`:21`): append `("parakeet-buffered-stream", "parakeet")`.
4. Local-streaming latency loop (`:259`): change the hardcoded tuple `("parakeet-stream", "nemotron-stream")` to `("parakeet-stream", "nemotron-stream", "parakeet-buffered-stream")` (it reads `$OUT/transcripts/<leg>-latency/clip1.meta.json`).
5. Replace `local_latency_row` (`:71-73`) with:

```python
def local_latency_row(label, meta):
    def ms(k):
        v = meta.get(k)
        return f"{v:.0f}" if isinstance(v, (int, float)) else "n/a"
    def sec(k):
        v = meta.get(k)
        return f"{v:.1f}" if isinstance(v, (int, float)) else "n/a"
    flags = []
    if meta.get("lagAborted"):
        flags.append("LAG-ABORTED")
    if meta.get("forcedCommits"):
        flags.append(f"forced-commits={meta['forcedCommits']}")
    return (f"| {label} | {ms('ttfiMs')} | {ms('postStopMs')} "
            f"| {meta.get('feedRtfCpu', 'n/a')} | {ms('commitLagMedianMs')} "
            f"| {ms('commitLagP90Ms')} | {sec('cadenceMedianS')} "
            f"| {' '.join(flags) or '-'} |")
```

6. Update the local-streaming table header where `local_latency_row` rows are emitted (near `:260-265`) to match the new column set:
   `| leg | TTFI ms | post-stop ms | feed RTF (cpu) | commit lag med ms | commit lag p90 ms | cadence med s | flags |`
   (plus its `|---|` separator row, 8 columns).
7. Cost seed tuple (`:271`): add `"parakeet-buffered-stream"` and `"parakeet-buffered-stream-latency"` to the force-seeded `$0.000` legs.
8. Existing `local_latency_row` selftest cases in `selftest()` that assert the OLD 4-column shape: update them to the new 8-column shape (keep their intent; adjust expected strings).
9. Missing-artifacts guard in the per-provider loading loop (`:156-169`): the new provider is in `PROVIDERS` before Task 7 produces its artifacts, and the loop unconditionally `read_text()`s each clip's transcript (`:164`), so regeneration would crash with `FileNotFoundError`. Route missing artifacts through the existing `na` mechanism: inside the inner clip loop, immediately before the transcript `read_text()`, add

```python
            txt_p = OUT / "transcripts" / prov / f"{cid}.txt"
            if not txt_p.exists():
                na[prov] = "not run yet"
                break
            hyp = txt_p.read_text()
```

   (replacing the inline path in the existing `read_text()` call). This reuses the exact route the loop already takes for metas carrying an `"na"` key (`:161-163`): the provider lands in `na`, the render loop's `if prov in na:` branch (`:214-216`) emits N/A cells, and `avg_wer` is never called for it. Do NOT instead skip the provider entirely (leaves it out of both `wer` and `na` → `KeyError` at `rows = wer[prov]`, `:217`) and do NOT skip only the missing clip (leaves `wer[prov]` empty → `avg_wer` divides by zero, `:192`). Providers whose transcripts exist are unaffected.

Do NOT touch the RECOMMENDATION block yet (Task 8 — it needs the measured numbers).

- [ ] **Step 4: Run selftest to verify it passes**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: `make_report selftest OK` (that file's existing OK line).

Also regenerate the report once now to prove the wiring is non-fatal while the new leg's artifacts don't exist yet:
Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py`
Expected: `report written: /tmp/stt-eval/report.md ...` with the new leg shown as N/A rows (no crash). This works ONLY because of Step 3 item 9's missing-artifacts guard — without it the loop `FileNotFoundError`s on the missing transcript. If this step crashes, the guard from item 9 is missing or wrong; do not invent a different guard (see item 9 for why skip-the-provider and skip-the-clip both crash later).

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/make_report.py
git commit -m "feat(stt-eval): report integration for parakeet-buffered-stream" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: RUN the benchmark (paced accuracy x3, latency x1, regenerate report)

**Files:**
- No repo files change unless the parameter fallback triggers (then: `tools/stt-eval/py/parakeet_buffered.py` constants).
- Runtime outputs under `/tmp/stt-eval/` only.

**Interfaces:**
- Consumes: the complete leg CLI (Task 5), report wiring (Task 6), corpus at `/tmp/stt-eval/`.
- Produces: `$OUT/transcripts/parakeet-buffered-stream/clip{1,2,3}.*`, `$OUT/transcripts/parakeet-buffered-stream-latency/clip1.*`, `$OUT/traces/parakeet-buffered-stream-latency-clip1.jsonl`, regenerated `$OUT/report.md`; the measured numbers Task 8 interpolates.

- [ ] **Step 1: Preflight the corpus and environment**

```bash
ls /tmp/stt-eval/audio/manifest.json /tmp/stt-eval/audio/clip1.16k.wav \
   /tmp/stt-eval/gold/clip1.gold.txt /tmp/stt-eval/transcripts/parakeet/clip1.txt
/tmp/stt-eval/venv/bin/python -c "import numpy, onnxruntime, jiwer; print('deps ok')"
```
Expected: all four paths listed; `deps ok`.

Contingency (only if clips/gold are missing — they were verified present): re-extract clips per `tools/stt-eval/README.md` run order (`node tools/stt-eval/extract-clips.mjs` with `STT_EVAL_AUDIO_DIR` defaulting to `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`), and regenerate gold via `py/adjudicate.py` through the OneCLI gateway ONLY under its $2 cap.

- [ ] **Step 2: Run paced accuracy on all 3 clips (~47 min, unattended)**

Pacing decision (per spec, pick one): this plan runs accuracy REAL-TIME PACED on all 3 clips — decode contention and adaptive cadence affect what gets committed, so paced is the honest measurement; 45 min unattended is acceptable.

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
nohup /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py \
  --mode accuracy > /tmp/stt-eval/buffered-accuracy.log 2>&1 &
```
Poll `tail /tmp/stt-eval/buffered-accuracy.log` every few minutes (total wall ≈ 3 × 900 s + decode tails ≈ 47 min; give up at 75 min).
Expected: three JSON summary lines, one per clip, each with `"lagAborted": false` and plausible `cadenceMedianS` (~2–5, per the measured 18 s decode time of ~2.2–3.7 s) and `commitLagMedianMs` (~5000–14000).

- [ ] **Step 3: Run the latency leg on clip1 (~15.5 min)**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
timeout 1800 /tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py \
  --mode latency
```
Expected: one JSON line with numeric `ttfiMs` (~2500–8000 expected: first decode launches at EMIT_S=2 s of audio and short windows decode fast), numeric `postStopMs` (one final window decode: ~2000–8000 per the measured 18 s decode time), `lagAborted: false`; trace file exists at `/tmp/stt-eval/traces/parakeet-buffered-stream-latency-clip1.jsonl` with `feed_start`/`first_interim`/`commit.../last_sample`/`final` lines.

- [ ] **Step 4: Regenerate and verify the report**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py
grep -c "buffered-stream" /tmp/stt-eval/report.md
```
Expected: `report written: /tmp/stt-eval/report.md`; grep count ≥ 6 (WER row, parity row, proper-noun row, latency row, two cost rows). Note the grep string is the substring `buffered-stream`, NOT the full leg id: the WER/proper-noun/latency rows render the Task 6 label `parakeet buffered-stream (local)` (space, not hyphen, between "parakeet" and "buffered"), while the parity and cost rows carry the raw leg id `parakeet-buffered-stream` — the substring matches both. Read `/tmp/stt-eval/report.md` locally and record (for Task 8 and the recap): per-clip + mean WER, parity vs `parakeet` batch, proper-noun recall %, TTFI, post-stop, commit lag med/p90, cadence, feed RTF cpu.

- [ ] **Step 5: Sanity gates on the results**

All informational, judged honestly — do not massage:
- `degenerate: false` and `lagAborted: false` in all four meta files (`jq . /tmp/stt-eval/transcripts/parakeet-buffered-stream/clip1.meta.json` etc.).
- Mean WER meaningfully better than the dead leg's 0.902 and in the neighborhood of parakeet batch 0.185 (parity vs own batch expected < ~0.15; validation measured 18 s-vs-30 s tiling divergence ≈ 0.025, so most of the parity budget is stitching/commitment, not the window size). If WER > 0.5: treat as an implementation bug (most likely in `_fresh` skip logic or window normalization), debug via `segments.jsonl` (`nCommitted` distribution, `forcedCommits`) before accepting. Debug levers from validation: punctuation flicker (a trailing `,`/`.` present in one decode, absent in the next) was the main observed stall driver for `agree_prefix` (max stall streak 4 decodes) — punctuation-normalized agreement is a legitimate fix if commitment stalls; also note ~20 special-token vocab pieces would silently merge into the previous word if ever emitted (greedy decode of real audio effectively never emits them — check `segments.jsonl` before suspecting this).
- `forcedCommits` low (≪ committedWords). Validation saw a window peak at 28.5 s of the 30 s cap under an idealized 2 s cadence, so occasional forced commits over a 45-min clip are plausible; each force-committed word bypasses LA-2 and carries single-decode quality (~8–10% word flicker measured), so treat nonzero `forcedCommits` as a quality caveat to surface in the report, not only a stall symptom. High values still mean commitment stalls.

- [ ] **Step 6: Parameter fallback (ONLY if a clip lag-aborted)**

If `lagAborted: true` at the defaults: edit the constants in `parakeet_buffered.py` to the next sweep setting (`WINDOW_S=12.0, EMIT_S=3.0`; then `WINDOW_S=8.0, EMIT_S=4.0`), rerun Steps 2–4 per setting, and record each setting's `maxLagS`/`cadenceMedianS`. Commit each constant change:

```bash
git add tools/stt-eval/py/parakeet_buffered.py
git commit -m "chore(stt-eval): tune buffered-stream window parameters from CPU measurements" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```
If ALL settings abort, the leg is non-viable on this CPU — keep the last setting's artifacts (with `lagAborted: true`) and proceed to Task 8, which reports that verdict with the measured sweep. That IS a valid result.

Nothing to commit in this task otherwise (all outputs are under `/tmp/stt-eval/`; spend ledger lives in `~/.local/state/stt-eval/`).

---

### Task 8: RECOMMENDATION third revision (redo the verdict with measured numbers)

**Files:**
- Modify: `tools/stt-eval/py/make_report.py` (the prose block at `:298-369` and the short `verdict` helper at `:190-206`)

**Interfaces:**
- Consumes: measured dicts already computed in `main()` — `wer` (per-provider rows), `parity_mean`, proper-noun tallies, `stream_lat[leg]` metas (now including `parakeet-buffered-stream`), plus the Task 7 numbers.
- Produces: regenerated `/tmp/stt-eval/report.md` whose RECOMMENDATION section (third revision) answers the standing question with the new leg included.

- [ ] **Step 1: Write the failing selftest addition**

In `make_report.py` `selftest()`, add:

```python
    # recommendation block must not blow up when a provider has no rows
    txt = recommendation_block({}, {}, {}, {}, {})
    assert "RECOMMENDATION" in txt
```

This forces the currently-inline prose to be extracted into a pure function `recommendation_block(wer, parity_mean, pn, lat, stream_lat) -> str` that guards every lookup. The `lat` parameter is the Deepgram measured-latency dict the existing block already interpolates (nova-3 `ttfiMedianMs`/`finalLagMedianMs` at `:307,320,326,328`) — it must be a parameter, not hand-typed numbers, for the block to satisfy the "numbers interpolated, never hand-typed" requirement below.

- [ ] **Step 2: Run selftest to verify it fails**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: FAIL with `NameError: name 'recommendation_block' is not defined`.

- [ ] **Step 3: Implement the third-revision block**

Extract lines `:298-369` into `recommendation_block(wer, parity_mean, pn, lat, stream_lat)` returning a string appended to `L` in `main()` (pass the exact structures `main()` already holds, including the Deepgram measured-latency dict `lat` the block interpolates at `:307,320,326,328`; adjust argument names to what exists — read `main()` first). Requirements for the new prose (data-driven, numbers interpolated, never hand-typed):

- Guard every lookup: `wer.get(p)` / `stream_lat.get(leg, {})`; render `n/a` when absent (fixes the unguarded `wer['parakeet'][0]`).
- Keep the history: Leg A `parakeet-stream` stays documented as the DEGENERATE negative baseline (chunked cache-carry blank-collapse, streamed 0.902 vs own batch 0.185); do not delete that narrative.
- The standing question, third revision: does a $0 local streaming provider now contend for Iago's primary STT slot vs Deepgram nova-3 (0.179 WER, 94% proper nouns, 605 ms time-to-final) and vs nemotron-stream (0.233, 85%, 178 ms post-stop, ~1.4 s TTFI)? parakeet batch was 0.185 / 96%.
- Verdict logic (implement as code so it is honest for whatever Task 7 produced):

```python
def _verdict3(bws_wer, dg_wer, aborted):
    if aborted or bws_wer is None:
        return ("parakeet-buffered-stream is NOT viable on this CPU: it fell "
                "behind real time at every parameter setting tried. Parakeet "
                "streaming needs hardware headroom Iago cannot assume.")
    if bws_wer <= dg_wer + 0.02:
        return ("parakeet-buffered-stream is accuracy-competitive with "
                "Deepgram nova-3; the decision now rests on commit lag vs "
                "nova-3's time-to-final and on operational simplicity.")
    return ("parakeet-buffered-stream preserves most of parakeet's batch "
            "accuracy but does not close the gap to nova-3; it displaces "
            "nemotron-stream as the $0 fallback if its accuracy beats "
            "nemotron-stream's, at the cost of much higher commit lag.")
```

- The prose must characterize WHERE on the latency-for-accuracy curve the leg lands: by construction it trades latency for accuracy (LocalAgreement-2 double-confirmation + holdback); state measured commit lag med/p90 and TTFI next to nova-3's 605 ms time-to-final and nemotron-stream's 178 ms post-stop, and assess the fit for a live meeting assistant (Iago consumes FINALS for intelligence triggers — commit lag delays triggers by that amount; INTERIMS for display — interim quality/latency is TTFI + cadence).
- Compare the three-way fallback ordering explicitly (nova-3 primary? buffered-stream vs nemotron-stream for the $0 slot) using the measured mean WER, proper-noun recall, and latency columns; state the tie band (±0.01–0.02 WER) as before.
- If `lagAborted`, include the measured parameter sweep table (`WINDOW_S/EMIT_S` → `maxLagS`, `cadenceMedianS`) from Task 7 Step 6 notes.

- [ ] **Step 4: Run selftest, regenerate, verify**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py
grep -A6 "RECOMMENDATION" /tmp/stt-eval/report.md | head -30
```
Expected: selftest OK; report regenerated; RECOMMENDATION section mentions `parakeet-buffered-stream` with the measured numbers and one of the three verdict branches. Read the full section locally and confirm it is faithful to the measurements (no transcript content, numbers match the tables).

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git add tools/stt-eval/py/make_report.py
git commit -m "docs(stt-eval): redo recommendation with buffered streaming verdict" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 9: README, full selftest sweep, cleanliness

**Files:**
- Modify: `tools/stt-eval/README.md`

**Interfaces:**
- Consumes: the final CLI surface (`--selftest | --smoke | --mode accuracy [--clip clipN] | --mode latency [--clip clipN]`).
- Produces: documented Leg C; complete green test sweep; a clean worktree.

- [ ] **Step 1: Update README**

In `tools/stt-eval/README.md`:
- `## Local streaming legs` section: add a Leg C subsection after Leg B, matching the existing legs' format:

```markdown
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
```

- `## Tests` section: add the selftest line alongside the existing five:
  `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest`

- [ ] **Step 2: Full test sweep**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
node --test "tools/stt-eval/__tests__/*.test.mjs"
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_stream.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/nemotron_stream.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/parakeet_buffered.py --selftest
```
Expected: all pass (node: 0 failures; each python: its `... OK` line).

- [ ] **Step 3: Cleanliness gates**

```bash
cd /home/dan/code/iago/.worktrees/parakeet-buffered-stream
git status --porcelain            # only README.md staged/modified at this point
git diff --stat main...HEAD       # only tools/stt-eval/* and docs/plans/*
git log --format=%B main..HEAD | grep -c "Co-Authored-By: Amplifier"  # == commit count
```
Verify: no `electron/` or `src/` changes; no file under version control contains transcript text or speaker names (spot-check `git diff main...HEAD` output); `report.md` not committed.

- [ ] **Step 4: Commit**

```bash
git add tools/stt-eval/README.md
git commit -m "docs(stt-eval): README for parakeet-buffered-stream leg" \
  -m "Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

## Recap requirements (for the workflow's final summary)

The recap must carry the redone verdict with key numbers: parakeet-buffered-stream mean WER (vs gold), parity vs own batch, proper-noun recall, TTFI, post-stop latency, commit lag median/p90, achieved cadence, feed RTF cpu — set against nova-3 (0.179 / 94% / 605 ms) and nemotron-stream (0.233 / 85% / 178 ms post-stop) — plus the third-revision recommendation sentence (or, on the non-viable branch, the parameter sweep and the "needs hardware headroom" verdict).

## Self-Review (performed against the spec)

**1. Spec coverage:**
- Buffered sliding-window re-decode reusing the proven batch regime (same ONNX sessions, mel front-end, whole-window normalization) → Tasks 1, 4.
- LocalAgreement-2 stable-prefix commitment, immutable committed text, interim = disagreeing tail, correction-in-tail → Task 2 (selftest pins all three named cases: agreement, disagreement, correction-in-tail).
- Window slide only over committed audio, 1.5 s committed tail kept, never drop uncommitted audio (+ bounded-cost force-commit safety at the 30 s cap, instrumented as `forcedCommits`) → Task 3.
- CPU feasibility as core constraint: adaptive cadence (decode when previous finished and ≥ EMIT_S new audio), achieved-cadence + decode-lag instrumentation, hard lag-abort → Tasks 3, 5; parameter sweep fallback (shorter windows, longer cadence) → Task 7 Step 6; non-viable-is-a-valid-result branch → Tasks 7–8.
- Honesty instrumentation: degenerate flag, lag-abort flag, end-of-clip flush (`decode_final`), no silent batch substitution → Tasks 4–5.
- New leg id `parakeet-buffered-stream`; dead leg + DEGENERATE result preserved → Tasks 6, 8 keep `parakeet-stream` rows/narrative.
- Accuracy real-time paced on all 3 clips (spec's option A; chosen over pacing-independence proof, decision recorded in Task 7 Step 2) → Task 7.
- Metrics: WER per clip + mean (same normalization/jiwer/gold), streamed-vs-own-batch parity, proper-noun recall, TTFI, commit lag med/p90 (with the documented approximation), post-stop latency, achieved cadence, feed RTF cpu → Tasks 5–7.
- Selftests: pure-logic stable-prefix merge, window-slide bookkeeping (uncommitted audio never dropped), lag-abort guard; no ONNX/network → Tasks 1–5 (all stub-driven).
- Report update: rows in all tables + RECOMMENDATION third revision answering the standing question with the latency-for-accuracy framing and Iago finals/interims fit → Tasks 6, 8.
- Privacy, $0 spend + ledger entries, corpus fallback + $2 gold contingency, venv, no product code, tsc n/a, conventional commits with Amplifier trailer on EVERY commit, run-is-part-of-task, recap numbers → Global Constraints + Tasks 4–9.

**1b. No silent deferrals:** all stubs (`_fake_encode`, `_scripted_joint`, `stub_encode/stub_joint`) exist only inside `selftest()`; production behavior is proven by the real-model smoke (Task 4 Step 4 gate: non-degenerate, >50 words) and the full paced benchmark run (Task 7) whose observable outcome is the populated report tables. No requirement was moved to known-limitations/future-work. No UNRESOLVED COVERAGE GAPs.

**2. Placeholder scan:** no TBD/TODO/"similar to Task N"/"add error handling" steps; every code step shows the code; commands carry expected output. Two intentional read-first instructions remain (LABELS dict style in Task 6, `main()` argument names in Task 8) — those direct the implementer to match existing code verbatim, not to invent content.

**2b. Load-bearing validation (Stage 2, 2026-07-29):** 11 assumptions validated (ledger: `/home/dan/code/iago/.worktrees/.the-usual-logs/parakeet-buffered-stream/load-bearing-ledger.md`); 2 falsified findings folded back in: `lag_abort` predicate rewritten (consecutive over-limit, monotonicity dropped — selftest cases updated in Task 3 to match, incl. plateau-aborts and dip-resets), and force-commit/holdback framing corrected (forcedCommits is a quality signal; docstring + Task 7 Step 5 gates updated). Background feasibility numbers replaced with measurements; Task 7 expected ranges re-centered. Edited steps re-checked: all code shown in full, no new stubs or deferrals, expected outputs still stated per command.

**3. Type consistency:** `decode_window` returns `list[(int token, int frame)]` consumed by `words_with_times(pairs, vocab, window_start_s)`; word tuples are `(str, float, float)` throughout `CommitState`, `commit_lag_stats`, `write_artifacts`; `window_bounds` returns `(float, float)` used by `_decode`; `latency_from_events` matches the nemotron event dicts `{"ev", "t"}`; `local_latency_row(label, meta)` keeps its name/signature from `make_report.py` with extended rendering; `run_paced_clip(clip_id, provider, write_trace)` is invoked with exactly those arguments by `cmd_accuracy`/`cmd_latency`; `_med`/`_p90` defined once in `parakeet_buffered.py` (Task 4/5) and used by both `write_artifacts` and the stats. Verified consistent.
