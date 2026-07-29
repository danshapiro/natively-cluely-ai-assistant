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
