#!/usr/bin/env python3
"""Build LLM-adjudicated gold transcripts from all provider outputs + the Google
reference slice. Judge: gpt-5.6-sol via the OneCLI gateway (Chat Completions,
reasoning_effort=medium). Never invents text absent from all inputs (prompt rule).

PRIVACY: everything this reads/writes stays under $STT_EVAL_OUT (/tmp/stt-eval).
Never print aoc_ tokens.
"""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
DASHBOARD = os.environ.get("STT_EVAL_GATEWAY_URL", "http://127.0.0.1:10254")
PROXY_PORT = os.environ.get("STT_EVAL_GATEWAY_PROXY_PORT", "10255")
JUDGE_MODEL = "gpt-5.6-sol"
WINDOW_S = 180
BUDGET_USD = 5.0
# gpt-5.6-sol standard tier (platform.openai.com/docs/pricing, 2026-07-28): $5/M in, $30/M out.
# Reasoning tokens are billed as OUTPUT tokens and are included in usage.completion_tokens.
USD_PER_MTOK_IN = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_IN", "5.00"))
USD_PER_MTOK_OUT = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_OUT", "30.00"))
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron"]

HEADER_RE = re.compile(r"^(.+?)\s+\((\d+)s\s*[-\u2013\u2014]\s*(\d+)s\):\s*$")


def parse_reference(text):
    """Parse 'Speaker A (48s - 49s):\\ntext' blocks -> [{speaker,startS,endS,text}]."""
    segments, current = [], None
    for line in text.replace("\r\n", "\n").split("\n"):
        m = HEADER_RE.match(line)
        if m:
            if current and current["text"]:
                segments.append(current)
            current = {"speaker": m.group(1), "startS": int(m.group(2)),
                       "endS": int(m.group(3)), "text": ""}
        elif current is not None and line.strip():
            current["text"] = (current["text"] + " " + line.strip()).strip()
        elif current is not None and not line.strip() and current["text"]:
            segments.append(current)
            current = None
    if current and current["text"]:
        segments.append(current)
    return segments


def window_segments(segments, start_s, end_s):
    """Text of segments whose startS falls in [start_s, end_s). Speaker labels stripped."""
    return " ".join(s["text"] for s in segments if start_s <= s["startS"] < end_s).strip()


def build_prompt(window_inputs, start_s, end_s):
    """window_inputs: list of transcript strings (provider order shuffled out — the
    judge sees neutral 'Transcript N' labels, no provider names, to avoid brand bias)."""
    numbered = "\n\n".join(
        f"Transcript {i + 1}:\n{t if t else '(empty)'}" for i, t in enumerate(window_inputs))
    system = (
        "You are reconciling multiple imperfect speech-to-text transcripts of the SAME "
        "segment of a tabletop-gaming voice meeting. Produce the single most accurate "
        "transcript of what was actually said. Rules: "
        "(1) Prefer wording supported by multiple transcripts. "
        "(2) NEVER invent words that appear in none of the transcripts. "
        "(3) Output ONLY the reconciled transcript text - no speaker labels, no timestamps, "
        "no commentary, no markdown. "
        "(4) Keep hesitations/disfluencies only when most transcripts include them.")
    user = f"Audio segment {start_s}-{end_s}s of a game session.\n\n{numbered}"
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


# --- gateway plumbing --------------------------------------------------------

def gateway_ctx():
    import requests
    try:
        agents = requests.get(f"{DASHBOARD}/v1/agents", timeout=10).json()
    except Exception as e:  # noqa: BLE001
        sys.exit(f"FATAL: OneCLI gateway unreachable at {DASHBOARD} (is OneCLI running?): {type(e).__name__}")
    agent = next((a for a in agents if a.get("isDefault")), agents[0] if agents else None)
    token = (agent or {}).get("accessToken", "")
    if not token.startswith("aoc_"):
        sys.exit("FATAL: gateway /v1/agents returned no usable accessToken")
    cfg = requests.get(f"{DASHBOARD}/v1/container-config", timeout=10).json()
    ca_path = OUT / "gateway-ca.pem"
    ca_path.write_text(cfg["caCertificate"])
    proxies = {"https": f"http://x:{token}@127.0.0.1:{PROXY_PORT}"}
    return proxies, str(ca_path)


def spend_path():
    """Durable ledger rule (mirrors lib/spend.mjs): the $5-cap ledger lives OFF /tmp so a
    /tmp wipe can never reset the cap; STT_EVAL_OUT (tests) sandboxes it."""
    if os.environ.get("STT_EVAL_OUT"):
        return Path(os.environ["STT_EVAL_OUT"]) / "spend.jsonl"
    return Path.home() / ".local" / "state" / "stt-eval" / "spend.jsonl"


def spend_total():
    p = spend_path()
    if not p.exists():
        return 0.0
    return sum(json.loads(l).get("estUsd", 0) for l in p.read_text().splitlines() if l.strip())


def add_spend(entry):
    import time as _t
    p = spend_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a") as f:
        f.write(json.dumps({"tWall": int(_t.time() * 1000), **entry}) + "\n")


def judge_call(messages, proxies, ca_path):
    import requests
    cache_key = hashlib.sha256(json.dumps([JUDGE_MODEL, messages]).encode()).hexdigest()
    cache_file = OUT / "gold" / "cache" / f"{cache_key}.json"
    if cache_file.exists():
        return json.loads(cache_file.read_text()), True
    est_next = 0.05  # conservative per-call ceiling for the preflight check
    if spend_total() + est_next > BUDGET_USD:
        sys.exit(f"BUDGET STOP: judge call would exceed ${BUDGET_USD} cap "
                 f"(spent ${spend_total():.2f}). Stopping adjudication.")
    resp = requests.post(
        "https://api.openai.com/v1/chat/completions",
        json={"model": JUDGE_MODEL, "reasoning_effort": "medium", "messages": messages},
        headers={"Authorization": "Bearer onecli-managed"},
        proxies=proxies, verify=ca_path, timeout=300)
    if resp.status_code != 200:
        sys.exit(f"FATAL: judge HTTP {resp.status_code}: {resp.text[:300]}")
    # Ledger truthfulness: a 200 means money was spent, so record spend BEFORE
    # extracting choices/content or writing the cache — either can fail/abort, and
    # the $5-cap ledger must still reflect the paid call (same rule as run-*.mjs).
    j = {}
    try:
        j = resp.json()
        u = j["usage"]
        spend = {"leg": "judge", "tokensIn": int(u["prompt_tokens"]),
                 "tokensOut": int(u["completion_tokens"])}
        spend["estUsd"] = round(spend["tokensIn"] / 1e6 * USD_PER_MTOK_IN
                                + spend["tokensOut"] / 1e6 * USD_PER_MTOK_OUT, 5)
    except Exception:  # noqa: BLE001 - body/usage malformed: charge the preflight estimate
        spend = {"leg": "judge", "tokensIn": 0, "tokensOut": 0, "estUsd": est_next, "failed": True}
    add_spend(spend)
    out = {"text": j["choices"][0]["message"]["content"].strip(),
           "promptTokens": spend["tokensIn"],
           "completionTokens": spend["tokensOut"]}
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text(json.dumps(out, indent=2))
    return out, False


# --- main --------------------------------------------------------------------

def provider_windows(clip_id, duration_s):
    """{providerName: [windowText,...]} for available (non-N/A) providers."""
    n_windows = duration_s // WINDOW_S
    result = {}
    for prov in PROVIDERS:
        d = OUT / "transcripts" / prov
        meta = d / f"{clip_id}.meta.json"
        segf = d / f"{clip_id}.segments.jsonl"
        if not segf.exists():
            if meta.exists() and "na" in json.loads(meta.read_text()):
                continue  # documented N/A
            sys.exit(f"FATAL: missing {segf} and no N/A meta — run provider '{prov}' first")
        segs = [json.loads(l) for l in segf.read_text().splitlines() if l.strip()]
        result[prov] = [window_segments(segs, k * WINDOW_S, (k + 1) * WINDOW_S)
                        for k in range(n_windows)]
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--only", help="clipId:windowIndex, e.g. clip1:0 (smoke)")
    args = ap.parse_args()
    if args.selftest:
        return selftest()

    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    proxies, ca_path = gateway_ctx()
    for clip in manifest["clips"]:
        cid, dur, src_off = clip["clipId"], clip["durationS"], clip["sourceOffsetS"]
        if args.only and not args.only.startswith(cid + ":"):
            continue
        ref_all = parse_reference(Path(clip["referenceTxt"]).read_text(errors="replace"))
        # shift reference to clip-local time
        ref = [{**s, "startS": s["startS"] - src_off, "endS": s["endS"] - src_off}
               for s in ref_all if src_off <= s["startS"] < src_off + dur]
        provs = provider_windows(cid, dur)
        n_windows = dur // WINDOW_S
        windows = []
        for k in range(n_windows):
            if args.only and args.only != f"{cid}:{k}":
                continue
            lo, hi = k * WINDOW_S, (k + 1) * WINDOW_S
            inputs = [provs[p][k] for p in sorted(provs)] + [window_segments(ref, lo, hi)]
            out, cached = judge_call(build_prompt(inputs, lo, hi), proxies, ca_path)
            windows.append({"window": k, "startS": lo, "endS": hi, "text": out["text"]})
            print(f"{cid} window {k}: {'cache' if cached else 'judged'}, {len(out['text'].split())} words")
        if not args.only:
            gold_dir = OUT / "gold"
            (gold_dir / f"{cid}.windows.jsonl").write_text(
                "".join(json.dumps(w) + "\n" for w in windows))
            (gold_dir / f"{cid}.gold.txt").write_text("\n".join(w["text"] for w in windows) + "\n")
            print(f"{cid}: gold written ({n_windows} windows)")


def selftest():
    segs = parse_reference("Alice (0s - 5s):\r\nhello there\r\n\r\nBob (6s - 9s):\nroll for\ninitiative\n")
    assert len(segs) == 2, segs
    assert segs[0] == {"speaker": "Alice", "startS": 0, "endS": 5, "text": "hello there"}, segs[0]
    assert segs[1]["text"] == "roll for initiative", segs[1]
    assert window_segments(segs, 0, 6) == "hello there"
    assert window_segments(segs, 0, 10) == "hello there roll for initiative"
    msgs = build_prompt(["hello there", "yellow hair", ""], 0, 180)
    assert msgs[0]["role"] == "system" and "NEVER invent" in msgs[0]["content"]
    assert "Transcript 1:\nhello there" in msgs[1]["content"]
    assert "Transcript 3:\n(empty)" in msgs[1]["content"]
    assert "0-180s" in msgs[1]["content"]
    print("adjudicate selftest OK")


if __name__ == "__main__":
    main()
