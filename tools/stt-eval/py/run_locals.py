#!/usr/bin/env python3
"""Local ONNX STT models (parakeet, nemotron) over the eval clips.

Free/local — no budget interaction. 30s chunking (onnx-asr docs cap most models at
~20-30s per utterance; longer inputs need VAD). RTF = processing_time / audio_duration.
"""
import argparse
import json
import os
import sys
import time
import wave
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
CHUNK_S = 30  # onnx-asr models are validated to ~20-30s per utterance; 180s windows divide evenly
# First loadable candidate wins; all failures are recorded for the N/A report.
CANDIDATES = {
    "parakeet": ["nemo-parakeet-tdt-0.6b-v3", "istupakov/parakeet-tdt-0.6b-v3-onnx"],
    "nemotron": [
        "nemo-nemotron-speech-streaming-en",
        "istupakov/nemotron-speech-streaming-en-onnx",
        "nemotron-speech-streaming-en",
    ],
}


def load_model(model_key):
    import onnx_asr
    errors = []
    for name in CANDIDATES[model_key]:
        try:
            return onnx_asr.load_model(name), None
        except Exception as e:  # noqa: BLE001 — collecting reasons for the N/A report
            errors.append(f"{name}: {type(e).__name__}: {e}")
    return None, " | ".join(errors)


def chunk_wav(wav_path, tmp_dir):
    """Yield (start_s, end_s, chunk_path) of CHUNK_S-second mono PCM16 chunks."""
    with wave.open(str(wav_path), "rb") as w:
        rate, n = w.getframerate(), w.getnframes()
        per = rate * CHUNK_S
        i = 0
        while i * per < n:
            w.setpos(i * per)
            frames = w.readframes(min(per, n - i * per))
            p = Path(tmp_dir) / f"chunk{i:03d}.wav"
            with wave.open(str(p), "wb") as o:
                o.setnchannels(1)
                o.setsampwidth(2)
                o.setframerate(rate)
                o.writeframes(frames)
            yield i * CHUNK_S, min((i + 1) * CHUNK_S, n / rate), p
            i += 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, choices=list(CANDIDATES))
    ap.add_argument("--smoke", action="store_true", help="first two 30s chunks of clip1 only, to $OUT/smoke")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    root = OUT / "smoke" if args.smoke else OUT
    out_dir = root / "transcripts" / args.model
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = manifest["clips"][:1] if args.smoke else manifest["clips"]

    model, err = load_model(args.model)
    if model is None:
        for clip in clips:
            (out_dir / f"{clip['clipId']}.meta.json").write_text(json.dumps({"na": err}, indent=2))
        print(f"{args.model}: N/A — could not load any candidate: {err}")
        return  # exit 0: documented-N/A is a valid outcome per the approved design

    tmp_dir = OUT / "tmp" / args.model
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for clip in clips:
        seg_path = out_dir / f"{clip['clipId']}.segments.jsonl"
        if seg_path.exists() and not args.force:
            print(f"{args.model} {clip['clipId']}: output exists, skipping")
            continue
        segments = []
        t0 = time.monotonic()
        audio_s = 0.0
        for start_s, end_s, chunk_path in chunk_wav(clip["wav16k"], tmp_dir):
            r = model.recognize(str(chunk_path))
            text = r if isinstance(r, str) else getattr(r, "text", str(r))
            segments.append({"startS": start_s, "endS": end_s, "text": text.strip()})
            audio_s = end_s
            if args.smoke and len(segments) >= 2:
                break  # smoke = first TWO 30s chunks (matches --smoke help + smoke Expected)
        proc_s = time.monotonic() - t0
        seg_path.write_text("".join(json.dumps(s) + "\n" for s in segments))
        (out_dir / f"{clip['clipId']}.txt").write_text("\n".join(s["text"] for s in segments) + "\n")
        (out_dir / f"{clip['clipId']}.meta.json").write_text(json.dumps({
            "audioSeconds": audio_s, "wallSeconds": round(proc_s, 2),
            "rtf": round(proc_s / audio_s, 3) if audio_s else None,
        }, indent=2))
        words = sum(len(s["text"].split()) for s in segments)
        print(f"{args.model} {clip['clipId']}: {len(segments)} chunks, {words} words, RTF {proc_s / audio_s:.2f}")


if __name__ == "__main__":
    main()
