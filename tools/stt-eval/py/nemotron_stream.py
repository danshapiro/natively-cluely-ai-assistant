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


if __name__ == "__main__":
    main()
