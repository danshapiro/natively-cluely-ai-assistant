#!/usr/bin/env python3
"""Compute WER/latency/cost metrics and write $OUT/report.md.

PRIVACY: report.md lives in /tmp and may contain transcript-derived content
(e.g. proper-noun examples). It must NEVER be committed to the repo.
"""
import argparse
import json
import os
import re
import statistics
from collections import Counter
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron", "parakeet-stream", "nemotron-stream"]
LABELS = {"grw": "gpt-realtime-whisper", "deepgram": "Deepgram nova-3",
          "parakeet": "parakeet-tdt-0.6b-v3 (local)", "nemotron": "nemotron-speech-streaming-en (local)",
          "parakeet-stream": "parakeet-tdt-0.6b-v3 CHUNKED-STREAM (local)",
          "nemotron-stream": "nemotron-speech-streaming-en STREAM (local)"}
STREAM_PAIRS = [("parakeet-stream", "parakeet"), ("nemotron-stream", "nemotron")]
DIGITS = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
          "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"}
COMMON_CAPS = {"i", "im", "ill", "ive", "id", "ok", "okay", "oh", "yeah", "well", "so", "and",
               "but", "the", "no", "yes", "all", "right", "like", "just", "what", "that"}
# Judge unit prices for the report's cost footnote. MUST mirror adjudicate.py (same
# env overrides, same defaults: gpt-5.6-sol standard tier, $5/M in, $30/M out).
USD_PER_MTOK_IN = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_IN", "5.00"))
USD_PER_MTOK_OUT = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_OUT", "30.00"))


def normalize(s):
    """Standard WER normalization: lowercase, dashes->space, strip non [a-z0-9' ],
    collapse whitespace, spell out standalone single digits."""
    s = s.lower()
    s = re.sub(r"[-\u2013\u2014]", " ", s)
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    words = [DIGITS.get(w, w) if (len(w) == 1 and w.isdigit()) else w for w in s.split()]
    return " ".join(w.strip("'") for w in words if w.strip("'"))


def wer_row(gold, hyp):
    import jiwer
    m = jiwer.process_words(gold, hyp)
    return {"wer": m.wer, "sub": m.substitutions, "del": m.deletions,
            "ins": m.insertions, "refWords": m.substitutions + m.deletions + m.hits}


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


def latency_stats(trace_lines):
    """GRW traces: per-commit finalization lag (completed.tWall - commit.tWall, paired
    strictly by itemId) + time-to-first-delta after each commit. DG traces: per-final
    lag (result.tWall - send.tWall of the audio the final covers)."""
    events = [json.loads(l) for l in trace_lines if l.strip()]
    sends = [e for e in events if e["type"] == "send"]
    commits = [e for e in events if e["type"] == "commit"]
    if commits:  # GRW trace
        # `committed` acks arrive in commit order (run-grw.mjs pendingCommits FIFO), so
        # zipping acked commits with `committed` events yields each commit's itemId.
        # `completed` events arrive OUT of order across items (live-verified, see
        # run-grw.mjs) -> match them strictly by itemId, NEVER by arrival order.
        # Commits rejected by the server (`nack`, keyed by audioMs) get no ack; commits
        # whose item never completed are skipped, not mis-paired.
        nack_ms = {e["audioMs"] for e in events if e["type"] == "nack"}
        acked = [c for c in commits if c["audioMs"] not in nack_ms]
        committed = [e for e in events if e["type"] == "committed"]
        completed_at = {e["itemId"]: e["tWall"] for e in events if e["type"] == "completed"}
        lags = [completed_at[ack["itemId"]] - c["tWall"]
                for c, ack in zip(acked, committed) if ack["itemId"] in completed_at]
        deltas = [e for e in events if e["type"] == "delta"]
        ttfi = []
        prev_commit_t = 0
        for c in commits:
            d = next((e["tWall"] for e in deltas if prev_commit_t < e["tWall"] <= c["tWall"] + 60000), None)
            first_send = next((e["tWall"] for e in sends if e["tWall"] > prev_commit_t), None)
            if d is not None and first_send is not None and d >= first_send:
                ttfi.append(d - first_send)
            prev_commit_t = c["tWall"]
        return {"n": len(lags), "finalLagMedianMs": _med(lags), "finalLagP90Ms": _p90(lags),
                "ttfiMedianMs": _med(ttfi), "ttfiP90Ms": _p90(ttfi)}
    # Deepgram trace
    finals = [e for e in events if e["type"] == "result" and e.get("isFinal") and e.get("words", 0) > 0]
    interims = [e for e in events if e["type"] == "result" and not e.get("isFinal") and e.get("words", 0) > 0]

    def lag(msg):
        audio_end_ms = (msg["startS"] + msg["durS"]) * 1000
        sent = next((s["tWall"] for s in sends if s["audioMs"] >= audio_end_ms), None)
        return msg["tWall"] - sent if sent is not None else None

    flags = [x for x in (lag(m) for m in finals) if x is not None]
    ilags = [x for x in (lag(m) for m in interims) if x is not None]
    return {"n": len(flags), "finalLagMedianMs": _med(flags), "finalLagP90Ms": _p90(flags),
            "ttfiMedianMs": _med(ilags), "ttfiP90Ms": _p90(ilags)}


def _med(xs):
    return round(statistics.median(xs)) if xs else None


def _p90(xs):
    return round(sorted(xs)[max(0, int(len(xs) * 0.9) - 1)]) if xs else None


def proper_nouns(gold_raw):
    """Capitalized mid-sentence tokens that never appear lowercased = name candidates."""
    caps = re.findall(r"\b[A-Z][a-z]{2,}\b", gold_raw)
    lower = set(re.findall(r"\b[a-z]+\b", gold_raw))
    return Counter(w for w in caps if w.lower() not in lower and w.lower() not in COMMON_CAPS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return selftest()

    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clip_ids = [c["clipId"] for c in manifest["clips"]]

    # --- WER + proper nouns ---
    wer, na, name_recall, name_misses = {}, {}, {}, {}
    gold_raw_all = ""
    gold_norm = {}
    for cid in clip_ids:
        g = (OUT / "gold" / f"{cid}.gold.txt").read_text()
        gold_raw_all += g + "\n"
        gold_norm[cid] = normalize(g)
    names = proper_nouns(gold_raw_all)
    for prov in PROVIDERS:
        rows, texts = [], ""
        for cid in clip_ids:
            meta_p = OUT / "transcripts" / prov / f"{cid}.meta.json"
            meta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
            if "na" in meta:
                na[prov] = meta["na"]
                break
            hyp = (OUT / "transcripts" / prov / f"{cid}.txt").read_text()
            texts += hyp.lower() + "\n"
            rows.append({"clip": cid, **wer_row(gold_norm[cid], normalize(hyp)), "meta": meta})
        if prov in na:
            continue
        wer[prov] = rows
        total = sum(names.values())
        hit = sum(cnt for nm, cnt in names.items() if nm.lower() in texts)
        name_recall[prov] = (hit, total)
        name_misses[prov] = [nm for nm in names if nm.lower() not in texts][:10]

    # --- latency ---
    lat = {}
    for label, fname in [("gpt-realtime-whisper (streaming WS)", "grw-latency-clip1.jsonl"),
                         ("Deepgram nova-3 (streaming WS)", "deepgram-stream-clip1.jsonl")]:
        p = OUT / "traces" / fname
        if p.exists():
            lat[label] = latency_stats(p.read_text().splitlines())

    # --- spend ---
    # Durable-ledger rule (mirrors lib/spend.mjs): off /tmp unless STT_EVAL_OUT is set.
    sp = Path(os.environ["STT_EVAL_OUT"]) / "spend.jsonl" if os.environ.get("STT_EVAL_OUT") \
        else Path.home() / ".local" / "state" / "stt-eval" / "spend.jsonl"
    spends = [json.loads(l) for l in sp.read_text().splitlines() if l.strip()] if sp.exists() else []
    total_spend = sum(s.get("estUsd", 0) for s in spends)

    # --- verdict ---
    def avg_wer(p):
        return sum(r["wer"] for r in wer[p]) / len(wer[p]) if p in wer else None

    w_grw, w_dg = avg_wer("grw"), avg_wer("deepgram")
    if w_grw is not None and w_dg is not None:
        if abs(w_grw - w_dg) <= 0.005:
            verdict = ("TIE on accuracy (within 0.5 WER points). Decide on latency+cost: "
                       "nova-3 is ~2x cheaper per minute; compare the latency table.")
        elif w_grw < w_dg:
            verdict = ("gpt-realtime-whisper EARNS the primary STT slot on accuracy "
                       f"({w_grw:.3f} vs {w_dg:.3f} WER); weigh its ~2x higher cost and the latency table.")
        else:
            verdict = ("Deepgram nova-3 KEEPS the primary STT slot "
                       f"({w_dg:.3f} vs {w_grw:.3f} WER) and is ~2x cheaper.")
    else:
        verdict = "INCOMPLETE: missing cloud provider results — do not conclude."
    local_verdicts = []
    for p in ("parakeet", "nemotron"):
        if p in na:
            local_verdicts.append(f"{LABELS[p]}: N/A ({na[p][:200]})")
        elif p in wer:
            w = avg_wer(p)
            rtf = wer[p][0]["meta"].get("rtf")
            best_cloud = min(x for x in (w_grw, w_dg) if x is not None)
            ok = w is not None and best_cloud is not None and (w - best_cloud) <= 0.05 and (rtf or 9) < 1
            local_verdicts.append(f"{LABELS[p]}: {'VIABLE' if ok else 'NOT viable'} as free fallback "
                                  f"(WER {w:.3f} vs best cloud {best_cloud:.3f}, RTF {rtf})")
    for p in ("parakeet-stream", "nemotron-stream"):
        if p in na:
            local_verdicts.append(f"{LABELS[p]}: N/A ({na[p][:200]})")
        elif p in wer:
            w = avg_wer(p)
            m0 = wer[p][0]["meta"]
            # Real-time-paced streaming legs: the viability gate is keeping up with the
            # wall clock (feed RTF wall ~= 1), not batch rtf < 1; degenerate output disqualifies.
            wall = m0.get("feedRtfWall", m0.get("rtf"))
            degen = any(r["meta"].get("degenerate") for r in wer[p])
            best_cloud = min(x for x in (w_grw, w_dg) if x is not None)
            ok = (not degen and w is not None and best_cloud is not None
                  and (w - best_cloud) <= 0.05 and (wall or 9) <= 1.05)
            local_verdicts.append(f"{LABELS[p]}: {'VIABLE' if ok else 'NOT viable'} as free streaming fallback "
                                  f"(WER {w:.3f} vs best cloud {best_cloud:.3f}, feed RTF wall {wall}"
                                  + (", DEGENERATE blank-collapse" if degen else "") + ")")

    # --- render ---
    L = ["# STT Provider Evaluation Report", "",
         f"Corpus: 3 x 15-min excerpts of private meeting audio (minutes 10-25). Gold = LLM-adjudicated ({len(names)} distinct proper-noun candidates tracked).", "",
         "## WER vs adjudicated gold (lower is better)", "",
         "| Provider | " + " | ".join(clip_ids) + " | mean | sub/del/ins (total) |", "|---|" + "---|" * (len(clip_ids) + 2)]
    for prov in PROVIDERS:
        if prov in na:
            L.append(f"| {LABELS[prov]} | " + " N/A |" * len(clip_ids) + " N/A | N/A |")
            continue
        rows = wer[prov]
        cells = " | ".join(f"{r['wer']:.3f}" for r in rows)
        tot = (sum(r['sub'] for r in rows), sum(r['del'] for r in rows), sum(r['ins'] for r in rows))
        L.append(f"| {LABELS[prov]} | {cells} | {avg_wer(prov):.3f} | {tot[0]}/{tot[1]}/{tot[2]} |")
    for stream_p, _ in STREAM_PAIRS:
        note = degenerate_note(stream_p, wer.get(stream_p, []))
        if note:
            L += ["", note]
    L += ["", "## Streamed vs own-batch parity (same model, lower is better)", "",
          "| Pair | " + " | ".join(clip_ids) + " | mean |", "|---|" + "---|" * (len(clip_ids) + 1)]
    for stream_p, batch_p in STREAM_PAIRS:
        cells, vals = [], []
        for cid in clip_ids:
            s_txt = OUT / "transcripts" / stream_p / f"{cid}.txt"
            b_txt = OUT / "transcripts" / batch_p / f"{cid}.txt"
            s_meta_p = OUT / "transcripts" / stream_p / f"{cid}.meta.json"
            s_meta = json.loads(s_meta_p.read_text()) if s_meta_p.exists() else {}
            if not s_txt.exists() or not b_txt.exists() or "na" in s_meta:
                cells.append("n/a")
                continue
            v = parity_wer(b_txt.read_text(), s_txt.read_text())
            vals.append(v)
            cells.append(f"{v:.3f}")
        mean = f"{sum(vals) / len(vals):.3f}" if vals else "n/a"
        L.append(f"| {stream_p} vs {batch_p} | " + " | ".join(cells) + f" | {mean} |")
    L += ["", "## Proper-noun (fantasy vocab) recall vs gold", ""]
    for prov, (hit, total) in name_recall.items():
        pct = 100 * hit / total if total else 0
        L.append(f"- {LABELS[prov]}: {hit}/{total} name occurrences ({pct:.0f}%) — sample misses: {', '.join(name_misses[prov]) or 'none'}")
    L += ["", "## Latency (clip1, real-time streaming)", "",
          "| Provider | n | time-to-first-interim med/p90 (ms) | time-to-final med/p90 (ms) |", "|---|---|---|---|"]
    for label, s in lat.items():
        L.append(f"| {label} | {s['n']} | {s['ttfiMedianMs']}/{s['ttfiP90Ms']} | {s['finalLagMedianMs']}/{s['finalLagP90Ms']} |")
    L += ["", "Local models (batch RTF = processing/audio; not streaming):"]
    for p in ("parakeet", "nemotron"):
        if p in wer:
            L.append(f"- {LABELS[p]}: RTF {wer[p][0]['meta'].get('rtf')}")
    L += ["", "### Local streaming (single-run, real-time paced clip1)", "",
          "| Leg | time-to-first-interim (ms) | post-stop latency (ms) | feed RTF (CPU) |", "|---|---|---|---|"]
    for p in ("parakeet-stream", "nemotron-stream"):
        mp = OUT / "transcripts" / f"{p}-latency" / "clip1.meta.json"
        if mp.exists():
            L.append(local_latency_row(LABELS[p], json.loads(mp.read_text())))
    L += ["", "n=1 (single run per leg). Post-stop latency (stop speaking -> final text) is winpepper's "
          "primary dictation metric. feed RTF (CPU) = process-CPU-seconds/audio-seconds; see Caveats."]
    L += ["", "## Cost", "",
          "| Leg | est USD |", "|---|---|"]
    by_leg = Counter()
    for s in spends:
        by_leg[re.sub(r"-clip\d(-smoke)?$", "", s["leg"])] += s.get("estUsd", 0)
    for leg in ("parakeet-stream", "nemotron-stream", "parakeet-stream-latency", "nemotron-stream-latency"):
        by_leg.setdefault(leg, 0.0)  # local legs spend $0 and never hit the ledger
    for leg, usd in sorted(by_leg.items()):
        L.append(f"| {leg} | ${usd:.3f} |")
    L += [f"| **TOTAL (cap $5.00)** | **${total_spend:.2f}** |", "",
          "Unit prices: gpt-realtime-whisper $0.017/min; nova-3 $0.0077/min (list); locals $0; "
          f"judge est ${USD_PER_MTOK_IN}/M in, ${USD_PER_MTOK_OUT}/M out tokens.", "",
          "## Methodology", "",
          "- 3 era-spread sessions, 15-min excerpts (minutes 10-25), extracted with ffmpeg.",
          "- Accuracy: full excerpts to all 6 provider legs (GRW paced 8x with 9s manual commits, pace-sensitivity A/B-checked; nova-3 batch; locals in 30s chunks; "
          "parakeet-stream in 2s cache-aware chunks — a deliberate replication of winpepper's documented-broken streaming algorithm; "
          "nemotron-stream via sherpa-onnx streaming, clip1 real-time paced, clips 2-3 fast-fed after clip1 streamed-vs-batch parity).",
          "- Gold: per 180s window, all provider outputs + the time-matched Google-Meet reference slice were reconciled by gpt-5.6-sol (reasoning_effort=medium, no-invention rule, cached).",
          "- WER: jiwer on identically normalized text (lowercase, punctuation stripped, whitespace collapsed, standalone digits spelled out).",
          "- Latency: one excerpt streamed in real time to both cloud providers; lags measured from wall-clock event traces. "
          "Local streaming legs measured on clip1 with real-time 50ms-frame paced feeds (n=1).", "",
          "## Caveats", "",
          "- Gold is LLM-adjudicated, not human ground truth - and the judge saw each provider's output, so gold is not independent of the systems under test.",
          "- Single domain: D&D session audio; heavy fantasy proper nouns punish providers without vocab steering (gpt-realtime-whisper has NO prompt steering).",
          "- The Google reference is machine ASR (one adjudication voice, not truth).",
          "- Local models transcribed in 30s chunks (words at boundaries may split); GRW accuracy leg ran at 8x pace.",
          "- Reference segments straddling 180s window edges are assigned by segment start.",
          "- parakeet-stream deliberately replicates a documented-broken streaming algorithm (fp32 here; winpepper's collapse finding was on int8); its blank-collapsed output is reported as-is, never substituted with batch.",
          "- nemotron and nemotron-stream rows use the sherpa-onnx 1120ms int8 export (att_context_right=13, ~1.04 s lookahead) — winpepper's production config.",
          "- feed RTF (CPU) = process-CPU-seconds/audio-seconds and AGGREGATES ~4 intra-op threads on this box: it is thread-aggregated compute cost, not real-time viability (that is feed RTF wall ~= 1.0), and is not directly comparable to winpepper's single-threaded reference 0.112.", "",
          "## RECOMMENDATION", "", verdict, ""]
    L += [f"- {v}" for v in local_verdicts]
    (OUT / "report.md").write_text("\n".join(L) + "\n")
    print(f"report written: {OUT / 'report.md'} (total spend ${total_spend:.2f})")
    if total_spend > 5.0:
        print("WARNING: spend exceeded the $5 cap!")


def selftest():
    assert normalize("Hello,  World! It's 5 o'clock - okay?") == "hello world it's five o'clock okay"
    assert normalize("Room 42 has 7 chairs") == "room 42 has seven chairs"  # multi-digit stays
    assert normalize("re-roll the D20") == "re roll the d20"
    trace = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 1100, "type": "send", "audioMs": 100},
        {"tWall": 1150, "type": "delta", "itemId": "a"},
        {"tWall": 10000, "type": "commit", "audioMs": 9000},
        {"tWall": 10400, "type": "committed", "itemId": "a"},
        {"tWall": 10800, "type": "completed", "itemId": "a"},
    ]]
    s = latency_stats(trace)
    assert s["n"] == 1 and s["finalLagMedianMs"] == 800, s
    assert s["ttfiMedianMs"] == 150, s
    # Out-of-order completions MUST pair by itemId, never arrival order: true lags are
    # {a: 12000, b: 800} (arrival-order zip would mis-report {9800, 3000}); commit "c"
    # has no completion and is skipped, not mis-paired.
    ooo = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 10000, "type": "commit", "audioMs": 9000},
        {"tWall": 10050, "type": "committed", "itemId": "a"},
        {"tWall": 19000, "type": "commit", "audioMs": 18000},
        {"tWall": 19050, "type": "committed", "itemId": "b"},
        {"tWall": 19800, "type": "completed", "itemId": "b"},  # b completes FIRST
        {"tWall": 22000, "type": "completed", "itemId": "a"},  # a's long tail lands LAST
        {"tWall": 28000, "type": "commit", "audioMs": 27000},
        {"tWall": 28050, "type": "committed", "itemId": "c"},  # never completes
    ]]
    s3 = latency_stats(ooo)
    assert s3["n"] == 2 and s3["finalLagMedianMs"] == 6400, s3  # median of {12000, 800}
    assert s3["finalLagP90Ms"] == 800, s3  # _p90 of 2 samples picks index 0 of sorted
    dg = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 2000, "type": "send", "audioMs": 1000},
        {"tWall": 2500, "type": "result", "startS": 0, "durS": 1.0, "isFinal": True, "speechFinal": True, "words": 3},
    ]]
    s2 = latency_stats(dg)
    assert s2["n"] == 1 and s2["finalLagMedianMs"] == 500, s2
    import jiwer  # venv sanity
    assert abs(jiwer.wer("a b c", "a x c") - 1 / 3) < 1e-9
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
    print("make_report selftest OK")


if __name__ == "__main__":
    main()
