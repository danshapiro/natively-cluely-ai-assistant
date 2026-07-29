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
