# Kata: Verify Deepgram burst-then-live STT seam

**Filed**: 2026-07-20
**Severity**: MEDIUM/HIGH — Gate 2 residual risk on the production STT backend

## Context

The audio auto-selection feature's pre-roll handoff
(`docs/designs/audio-device-auto-selection.md` Section 3) is proven end-to-end only
on local whisper (fixture-smoke `discovery` scenario). The 2026-07-20 log sweep
confirmed real meetings run on **Deepgram streaming** — the one backend Gate 2
couldn't test, because no `DEEPGRAM_API_KEY` was present in the harness env (the
app itself has a working key in its own settings).

## Work

1. Provide a `DEEPGRAM_API_KEY` to the harness env.
2. Run `tools/poc/gate2-stt-burst-then-live/run.mjs --backend=deepgram` per its
   README.
3. Verify burst-then-live word ordering with no duplication or word loss at the
   seam (the same guarantee already proven for whisper).
4. Record the result in the design doc's Open Questions (Gate 2 closure entry,
   ~2026-07-19).

## Until done

Auto-discovery's no-lost-words guarantee is unverified in the production STT
configuration (Deepgram) — only verified on the fixture/whisper path.

## References

- `docs/designs/audio-device-auto-selection.md` Section 3, Open Questions
  (Gate 2 closure entry, ~2026-07-19)
- `tools/poc/gate2-stt-burst-then-live/run.mjs` and its README
- 2026-07-20 log sweep confirming production meetings use Deepgram streaming
