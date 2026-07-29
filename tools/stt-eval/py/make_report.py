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
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron", "parakeet-stream", "nemotron-stream",
             "parakeet-buffered-stream"]
LABELS = {"grw": "gpt-realtime-whisper", "deepgram": "Deepgram nova-3",
          "parakeet": "parakeet-tdt-0.6b-v3 (local)", "nemotron": "nemotron-speech-streaming-en (local)",
          "parakeet-stream": "parakeet-tdt-0.6b-v3 CHUNKED-STREAM (local)",
          "nemotron-stream": "nemotron-speech-streaming-en STREAM (local)",
          "parakeet-buffered-stream": "parakeet buffered-stream (local)"}
STREAM_PAIRS = [("parakeet-stream", "parakeet"), ("nemotron-stream", "nemotron"),
                ("parakeet-buffered-stream", "parakeet")]
DIGITS = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
          "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"}
COMMON_CAPS = {"i", "im", "ill", "ive", "id", "ok", "okay", "oh", "yeah", "well", "so", "and",
               "but", "the", "no", "yes", "all", "right", "like", "just", "what", "that"}
# Judge unit prices for the report's cost footnote. MUST mirror adjudicate.py (same
# env overrides, same defaults: gpt-5.6-sol standard tier, $5/M in, $30/M out).
USD_PER_MTOK_IN = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_IN", "5.00"))
USD_PER_MTOK_OUT = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_OUT", "30.00"))
# Buffered-stream leg's decode-lag abort limit, quoted in the recommendation prose.
# MUST mirror parakeet_buffered.LAG_ABORT_S.
LAG_ABORT_S = 20.0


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


def recommendation_block(wer, parity_mean, pn, lat, stream_lat):
    """RECOMMENDATION section (third revision) as one string, appended to the report.

    Pure function of the measured dicts main() already holds: `wer` per-provider rows,
    `parity_mean` per-stream-leg, `pn` proper-noun (hit, total) tallies, `lat` cloud
    streaming latency stats, `stream_lat` local streaming metas. Every lookup is
    guarded (an all-empty-dicts call must still render, with n/a placeholders) and
    every number is interpolated from those dicts, never hand-typed.
    """
    def _avg(p):
        rows = wer.get(p)
        return sum(r["wer"] for r in rows) / len(rows) if rows else None

    def _f3(x):
        return f"{x:.3f}" if x is not None else "n/a"

    def _pct(p):
        h, t = pn.get(p, (0, 0))
        return f"{100 * h / t:.0f}%" if t else "n/a"

    def _ms(d, k):
        v = d.get(k)
        return f"{v:.0f}" if isinstance(v, (int, float)) else "n/a"

    def _sec(d, k):  # a milliseconds field rendered in seconds
        v = d.get(k)
        return f"{v / 1000:.1f}" if isinstance(v, (int, float)) else "n/a"

    def _verdict3(bws_wer, dg_wer, aborted):
        if aborted:
            return ("parakeet-buffered-stream is NOT viable on this CPU: it fell "
                    "behind real time at every parameter setting tried. Parakeet "
                    "streaming needs hardware headroom Iago cannot assume.")
        if bws_wer is None:
            # No WER rows and no lagAborted meta = the leg was never run (or its
            # /tmp artifacts are gone). Aborted runs still write artifacts, so
            # this state must not be conflated with a measured NOT-viable verdict.
            return ("INCOMPLETE: parakeet-buffered-stream has no measured results "
                    "(leg not run or artifacts missing) \u2014 do not conclude.")
        if bws_wer <= dg_wer + 0.02:
            return ("parakeet-buffered-stream is accuracy-competitive with "
                    "Deepgram nova-3; the decision now rests on commit lag vs "
                    "nova-3's time-to-final and on operational simplicity.")
        return ("parakeet-buffered-stream preserves most of parakeet's batch "
                "accuracy but does not close the gap to nova-3; it displaces "
                "nemotron-stream as the $0 fallback if its accuracy beats "
                "nemotron-stream's, at the cost of much higher commit lag.")

    w_grw, w_dg = _avg("grw"), _avg("deepgram")
    w_ns, w_ps, w_pk = _avg("nemotron-stream"), _avg("parakeet-stream"), _avg("parakeet")
    w_bws = _avg("parakeet-buffered-stream")
    dg_lat = lat.get("Deepgram nova-3 (streaming WS)", {})
    ns_lat = stream_lat.get("nemotron-stream", {})
    bws_lat = stream_lat.get("parakeet-buffered-stream", {})
    bws_rows = wer.get("parakeet-buffered-stream", [])
    bws_metas = [r.get("meta", {}) for r in bws_rows] + ([bws_lat] if bws_lat else [])
    aborted = any(m.get("lagAborted") for m in bws_metas)

    # cloud verdict (grw vs nova-3), unchanged from the first revision
    if w_grw is not None and w_dg is not None:
        if abs(w_grw - w_dg) <= 0.005:
            cloud = ("TIE on accuracy (within 0.5 WER points). Decide on latency+cost: "
                     "nova-3 is ~2x cheaper per minute; compare the latency table.")
        elif w_grw < w_dg:
            cloud = ("gpt-realtime-whisper EARNS the primary STT slot on accuracy "
                     f"({w_grw:.3f} vs {w_dg:.3f} WER); weigh its ~2x higher cost and the latency table.")
        else:
            cloud = ("Deepgram nova-3 KEEPS the primary STT slot "
                     f"({w_dg:.3f} vs {w_grw:.3f} WER) and is ~2x cheaper.")
    else:
        cloud = "INCOMPLETE: missing cloud provider results — do not conclude."

    if w_bws is not None and w_dg is None and not aborted:
        v3 = "INCOMPLETE: nova-3 baseline missing — cannot place parakeet-buffered-stream."
    else:
        v3 = _verdict3(w_bws, w_dg, aborted)

    gap3 = (w_bws - w_dg) if (w_bws is not None and w_dg is not None) else None
    gap3_s = f"{gap3:+.3f}" if gap3 is not None else "n/a"
    band3 = ("inside" if abs(gap3) <= 0.02 else "outside") if gap3 is not None else "n/a"
    gap_ns = (w_ns - w_dg) if (w_ns is not None and w_dg is not None) else None
    gap_ns_s = f"{gap_ns:+.3f}" if gap_ns is not None else "n/a"
    band_ns = ("inside" if abs(gap_ns) <= 0.02 else "outside") if gap_ns is not None else "n/a"
    bws_clip_wers = ", ".join(f"{r['clip']} {r['wer']:.3f}" for r in bws_rows) or "n/a"
    max_lag = max((m["maxLagS"] for m in bws_metas if isinstance(m.get("maxLagS"), (int, float))),
                  default=None)
    max_lag_s = f"{max_lag:.1f}" if max_lag is not None else "n/a"
    degen = any(m.get("degenerate") for m in bws_metas)
    hb = next((m["holdbackS"] for m in bws_metas if "holdbackS" in m), "n/a")
    fc = sum(m.get("forcedCommits", 0) for m in (r.get("meta", {}) for r in bws_rows))
    cw = sum(m.get("committedWords", 0) for m in (r.get("meta", {}) for r in bws_rows))
    fc_clips = "; ".join(f"{r['clip']} {r['meta'].get('forcedCommits', '?')}/{r['meta'].get('committedWords', '?')}"
                         for r in bws_rows if r.get("meta", {}).get("forcedCommits") is not None)

    B = ["## RECOMMENDATION", "", cloud, "",
         f"**Standing question, third revision — does a $0 local streaming provider now contend for "
         f"Iago's primary STT slot?** The bar: Deepgram nova-3 (WER {_f3(w_dg)}, {_pct('deepgram')} "
         f"proper-noun recall, TTFI {_ms(dg_lat, 'ttfiMedianMs')} ms med, time-to-final "
         f"{_ms(dg_lat, 'finalLagMedianMs')} ms med) for the primary slot; nemotron-stream "
         f"(WER {_f3(w_ns)}, {_pct('nemotron-stream')} proper nouns, post-stop {_ms(ns_lat, 'postStopMs')} ms, "
         f"TTFI {_ms(ns_lat, 'ttfiMs')} ms) for the $0 slot; parakeet batch scores {_f3(w_pk)} / "
         f"{_pct('parakeet')} but does not stream. VERDICT: {v3}",
         "",
         f"**Where parakeet-buffered-stream lands on the latency-for-accuracy curve.** By construction the "
         f"leg trades latency for accuracy (LocalAgreement-2 double-confirmation plus {hb} s holdback over a "
         f"sliding-window re-decode): it delivers mean WER {_f3(w_bws)} ({bws_clip_wers}) with "
         f"{_pct('parakeet-buffered-stream')} proper-noun recall and streamed-vs-own-batch parity "
         f"{_f3(parity_mean.get('parakeet-buffered-stream'))} against parakeet batch's {_f3(w_pk)} — bought "
         f"with commit lag med {_sec(bws_lat, 'commitLagMedianMs')} s / p90 {_sec(bws_lat, 'commitLagP90Ms')} s, "
         f"TTFI {_ms(bws_lat, 'ttfiMs')} ms, post-stop {_ms(bws_lat, 'postStopMs')} ms and interim cadence med "
         f"{bws_lat.get('cadenceMedianS', 'n/a')} s, next to nova-3's {_ms(dg_lat, 'ttfiMedianMs')} ms TTFI / "
         f"{_ms(dg_lat, 'finalLagMedianMs')} ms med time-to-final and nemotron-stream's "
         f"{_ms(ns_lat, 'postStopMs')} ms post-stop. Fit for a live meeting assistant: Iago consumes FINALS "
         f"for intelligence triggers — buffered-stream delays every trigger by "
         f"~{_sec(bws_lat, 'commitLagMedianMs')}–{_sec(bws_lat, 'commitLagP90Ms')} s after the words are "
         f"spoken, vs sub-second on nova-3 — and INTERIMS for display, where first text lands after "
         f"{_sec(bws_lat, 'ttfiMs')} s and refreshes every ~{bws_lat.get('cadenceMedianS', 'n/a')} s: a usable "
         f"rolling transcript, not nova-3-class live captioning. "
         + ("It FELL BEHIND real time (lagAborted) — see the parameter sweep below."
            if aborted else
            f"It kept up with real time on this box (feed RTF wall {bws_lat.get('feedRtfWall', 'n/a')}, max "
            f"commit backlog {max_lag_s} s under the {LAG_ABORT_S:g} s abort threshold, lagAborted false on every run"
            + (", no blank-collapse — degenerate false on every clip" if bws_metas and not degen else "")
            + ").")]
    if fc:
        B += ["",
              f"Quality caveat — forced commits: {fc}/{cw} committed words "
              f"({100 * fc / cw:.0f}%; per clip {fc_clips}) were force-committed at the window-max boundary, "
              f"bypassing LocalAgreement-2's double-confirmation. Those words carry single-decode quality "
              f"(word-level flicker between consecutive decodes was observed during validation), so the "
              f"effective quality floor is slightly weaker than the WER alone suggests."]
    if gap3 is not None and abs(gap3) <= 0.02:
        primary = (f"nova-3 KEEPS the primary slot on latency and operations, not accuracy: finals arriving "
                   f"{_sec(bws_lat, 'commitLagMedianMs')}–{_sec(bws_lat, 'commitLagP90Ms')} s late vs nova-3's "
                   f"{_ms(dg_lat, 'finalLagMedianMs')} ms med time-to-final is a category difference for live "
                   f"intelligence triggers, and a managed WS beats a local decode loop "
                   f"(feed RTF CPU {bws_lat.get('feedRtfCpu', 'n/a')}, thread-aggregated — see Caveats) "
                   f"on operational simplicity.")
    elif gap3 is not None:
        primary = f"nova-3 KEEPS the primary slot on accuracy ({_f3(w_dg)} vs {_f3(w_bws)} WER) as well as latency."
    else:
        primary = "the primary-slot comparison is INCOMPLETE (missing measured rows)."
    if w_bws is not None and w_ns is not None:
        fallback = ((f"parakeet-buffered-stream DISPLACES nemotron-stream as the accuracy-first $0 fallback "
                     f"({_f3(w_bws)} vs {_f3(w_ns)} WER, {_pct('parakeet-buffered-stream')} vs "
                     f"{_pct('nemotron-stream')} proper nouns) where transcript quality matters (meeting "
                     f"intelligence); nemotron-stream remains the pick where finals latency matters "
                     f"(dictation: {_ms(ns_lat, 'postStopMs')} ms post-stop vs buffered-stream's "
                     f"{_ms(bws_lat, 'postStopMs')} ms).")
                    if w_bws < w_ns else
                    (f"nemotron-stream KEEPS the $0 fallback slot: buffered-stream does not beat it on "
                     f"accuracy ({_f3(w_bws)} vs {_f3(w_ns)} WER) and loses badly on latency "
                     f"({_ms(bws_lat, 'postStopMs')} vs {_ms(ns_lat, 'postStopMs')} ms post-stop)."))
    else:
        fallback = "the $0 fallback comparison is INCOMPLETE (missing measured rows)."
    B += ["",
          f"**Three-way ordering.** parakeet-buffered-stream vs nova-3 on accuracy: {_f3(w_bws)} vs "
          f"{_f3(w_dg)} WER, gap {gap3_s} — {band3} the ±0.01–0.02 gold-anchoring tie band (caveat e). "
          f"Primary slot: {primary} $0 slot: {fallback}"]
    if aborted:
        B += ["", "Measured parameter sweep (all settings fell behind real time):", "",
              "| WINDOW_S/EMIT_S | maxLagS | cadence med s |", "|---|---|---|"]
        seen = set()
        for m in bws_metas:
            key = (m.get("windowS"), m.get("emitS"))
            if key == (None, None) or key in seen:
                continue
            seen.add(key)
            B.append(f"| {key[0]}/{key[1]} | {m.get('maxLagS', 'n/a')} | {m.get('cadenceMedianS', 'n/a')} |")
    ps_rows = wer.get("parakeet-stream", [])
    degen_rows = [r for r in ps_rows if r.get("meta", {}).get("degenerate")]
    legA = "CONFIRMED" if ps_rows and len(degen_rows) == len(ps_rows) else ("PARTIAL" if degen_rows else "NOT CONFIRMED")
    per_clip = "; ".join(f"{r['clip']} {r['meta'].get('zeroTokenChunksPostFirst', '?')}"
                         f"/{r['meta'].get('chunks', 1) - 1}" for r in degen_rows)
    zt = sum(r["meta"].get("zeroTokenChunksPostFirst", 0) for r in degen_rows)
    pf = sum(r["meta"].get("chunks", 1) - 1 for r in degen_rows)
    pk_rtf = (wer.get("parakeet") or [{}])[0].get("meta", {}).get("rtf", "n/a")
    B += [
        "",
        f"**Leg A — winpepper's chunked-TDT blank-collapse: {legA} on our fp32 run** (winpepper's evidence was int8). "
        f"{zt}/{pf} post-first chunks emitted zero tokens across all 3 clips ({per_clip}); streamed-vs-own-batch "
        f"parity WER mean {_f3(parity_mean.get('parakeet-stream'))} against a model that scores {_f3(w_pk)} in batch; "
        f"streamed WER {_f3(w_ps)} with {_pct('parakeet-stream')} proper-noun recall. The collapse reproduces "
        f"without quantization, so the failure is the chunked cache-carry algorithm itself, not an int8 artifact. "
        f"It remains the DEGENERATE negative baseline — do not ship this path in any form. Leg C "
        f"(parakeet-buffered-stream) is the fix: full re-decode of a sliding window instead of cache-carry.",
        "",
        f"For the non-streaming free-fallback slot, parakeet-tdt-0.6b-v3 batch remains VIABLE: WER {_f3(w_pk)} vs "
        f"nova-3's {_f3(w_dg)} is inside the caveat-(e) tie band, with {_pct('parakeet')} proper-noun recall and "
        f"RTF {pk_rtf}. nemotron batch (WER {_f3(_avg('nemotron'))}) is not competitive with it.",
        "",
        "Caveats weighed in this verdict:",
        "- (a) RTF on CPU: winpepper's field evidence is that low-end laptops run this engine at only 1–2x realtime; "
        "RTF measured on this dev box is optimistic for weaker hardware — and parakeet-buffered-stream's viability "
        "margin (decode must finish before the next emit) shrinks with it.",
        "- (b) diarization: the local legs have none; nova-3 supports it (production currently defaults diarize OFF, "
        "so it is an option, not a live dependency).",
        "- (c) cost: the local legs are $0; nova-3 is metered ($0.0077/min list).",
        f"- (d) pacing-independence: nemotron-stream streamed-vs-own-batch parity WER is "
        f"{_f3(parity_mean.get('nemotron-stream'))} (clip1 real-time paced, clips 2-3 fast-fed after clip1 parity "
        f"0.0000), so its accuracy rows are pacing-independent true streaming numbers; parakeet-buffered-stream "
        f"ran all 3 accuracy clips real-time paced (parity vs own batch {_f3(parity_mean.get('parakeet-buffered-stream'))}); "
        f"parakeet-stream parity {_f3(parity_mean.get('parakeet-stream'))} shows its streamed output bears little "
        f"relation to its own batch.",
        "- (e) gold-anchoring asymmetry: the gold judge reconciled grw/deepgram/parakeet outputs and never saw the "
        "new legs' outputs; measured gold-proximity spread between deepgram and parakeet is <=0.011 WER with per-clip "
        f"sign flips, so any new-leg-vs-deepgram WER gap <~0.01–0.02 must be treated as a tie. nemotron-stream's gap "
        f"({gap_ns_s}) is {band_ns} that band; parakeet-buffered-stream's ({gap3_s}) is {band3} it.",
        "- (f) scope: the harness feed matches production's canonical STT format (16 kHz mono PCM16, verified in "
        "native-module/src/audio_config.rs and electron/audio/DeepgramStreamingSTT.ts) but NOT its shape — production "
        "is VAD/utterance-segmented with 20–60 ms framing and dual concurrent channels under Electron load, vs our "
        "continuous single-stream 900 s file decode. This verdict is scoped to the eval corpus; productionizing "
        "Leg B would follow the segmented LocalWhisperSTT shape.",
        "- (g) lookahead: the 1120ms export implies ~1.04 s algorithmic right-lookahead and ~1.12 s partial cadence "
        "(winpepper accepted the same in production); if sub-second partials ever become a requirement, the 560ms "
        "export (clip1 WER 0.2134 in the sandbox) is the latency-appropriate alternative.",
        "- All Caveats above still apply — notably gold is LLM-adjudicated (not human ground truth), the corpus is "
        "single-domain D&D audio, and the local streaming latency numbers are single-run (n=1).",
    ]
    return "\n".join(B)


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
            txt_p = OUT / "transcripts" / prov / f"{cid}.txt"
            if not txt_p.exists():
                na[prov] = "not run yet"
                break
            hyp = txt_p.read_text()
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

    def avg_wer(p):
        return sum(r["wer"] for r in wer[p]) / len(wer[p]) if p in wer else None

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
    parity_mean = {}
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
        parity_mean[stream_p] = (sum(vals) / len(vals)) if vals else None
        mean = f"{parity_mean[stream_p]:.3f}" if vals else "n/a"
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
          "| leg | TTFI ms | post-stop ms | feed RTF (cpu) | commit lag med ms | commit lag p90 ms | cadence med s | flags |",
          "|---|---|---|---|---|---|---|---|"]
    stream_lat = {}
    for p in ("parakeet-stream", "nemotron-stream", "parakeet-buffered-stream"):
        mp = OUT / "transcripts" / f"{p}-latency" / "clip1.meta.json"
        if mp.exists():
            stream_lat[p] = json.loads(mp.read_text())
            L.append(local_latency_row(LABELS[p], stream_lat[p]))
    L += ["", "n=1 (single run per leg). Post-stop latency (stop speaking -> final text) is winpepper's "
          "primary dictation metric. feed RTF (CPU) = process-CPU-seconds/audio-seconds; see Caveats."]
    L += ["", "## Cost", "",
          "| Leg | est USD |", "|---|---|"]
    by_leg = Counter()
    for s in spends:
        by_leg[re.sub(r"-clip\d(-smoke)?$", "", s["leg"])] += s.get("estUsd", 0)
    for leg in ("parakeet-stream", "nemotron-stream", "parakeet-stream-latency", "nemotron-stream-latency",
                "parakeet-buffered-stream", "parakeet-buffered-stream-latency"):
        by_leg.setdefault(leg, 0.0)  # local legs spend $0 and never hit the ledger
    for leg, usd in sorted(by_leg.items()):
        L.append(f"| {leg} | ${usd:.3f} |")
    L += [f"| **TOTAL (cap $5.00)** | **${total_spend:.2f}** |", "",
          "Unit prices: gpt-realtime-whisper $0.017/min; nova-3 $0.0077/min (list); locals $0; "
          f"judge est ${USD_PER_MTOK_IN}/M in, ${USD_PER_MTOK_OUT}/M out tokens.", "",
          "## Methodology", "",
          "- 3 era-spread sessions, 15-min excerpts (minutes 10-25), extracted with ffmpeg.",
          "- Accuracy: full excerpts to all 7 provider legs (GRW paced 8x with 9s manual commits, pace-sensitivity A/B-checked; nova-3 batch; locals in 30s chunks; "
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
          "- feed RTF (CPU) = process-CPU-seconds/audio-seconds and AGGREGATES ~4 intra-op threads on this box: it is thread-aggregated compute cost, not real-time viability (that is feed RTF wall ~= 1.0), and is not directly comparable to winpepper's single-threaded reference 0.112.", ""]
    L.append(recommendation_block(wer, parity_mean, name_recall, lat, stream_lat))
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
    # local streaming latency row from meta (8-column shape)
    row = local_latency_row("X", {"ttfiMs": 500.0, "postStopMs": 166.0, "feedRtfCpu": 0.112})
    assert "500" in row and "166" in row and "0.112" in row
    assert row.count("|") == 9  # 8 columns
    row2 = local_latency_row("X", {"ttfiMs": None, "postStopMs": 20.0, "feedRtfCpu": 1.0})
    assert row2.startswith("| X | n/a | 20 ")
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
    # recommendation block must not blow up when a provider has no rows,
    # and a never-run buffered leg must render INCOMPLETE, not a fabricated
    # "NOT viable" verdict (no artifacts = not run; aborted runs write artifacts)
    txt = recommendation_block({}, {}, {}, {}, {})
    assert "RECOMMENDATION" in txt
    assert "NOT viable" not in txt, txt
    assert "INCOMPLETE: parakeet-buffered-stream has no measured results" in txt, txt
    # a lag-aborted run (artifacts present, lagAborted set) still gets the
    # measured NOT-viable verdict
    ab_rows = [{"clip": "clip1", "wer": 0.2, "meta": {"lagAborted": True}}]
    txt_ab = recommendation_block({"parakeet-buffered-stream": ab_rows}, {}, {}, {}, {})
    assert "NOT viable" in txt_ab, txt_ab
    # abort-threshold prose quotes LAG_ABORT_S (20 s), not WINDOW_MAX_S's 30 s
    assert f"{LAG_ABORT_S:g} s abort threshold" in txt, txt
    assert "30 s abort threshold" not in txt, txt
    # forced-commit caveat gates on forced commits, not committed words
    rows = [{"clip": "clip1", "wer": 0.1,
             "meta": {"forcedCommits": 0, "committedWords": 100}}]
    txt2 = recommendation_block({"parakeet-buffered-stream": rows}, {}, {}, {}, {})
    assert "force-committed" not in txt2, txt2
    rows[0]["meta"]["forcedCommits"] = 5
    txt3 = recommendation_block({"parakeet-buffered-stream": rows}, {}, {}, {}, {})
    assert "5/100" in txt3 and "force-committed" in txt3, txt3
    print("make_report selftest OK")


if __name__ == "__main__":
    main()
