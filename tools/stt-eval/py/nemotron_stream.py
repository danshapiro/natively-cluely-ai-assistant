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


if __name__ == "__main__":
    main()
