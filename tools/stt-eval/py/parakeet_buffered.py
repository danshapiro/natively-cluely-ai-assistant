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
