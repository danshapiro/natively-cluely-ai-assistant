# Kata: Silence-visibility instrumentation

**Filed**: 2026-07-20
**Severity**: LOW

## Context

Root-causing the 2026-07-20 3-minute transcript gap (interviewer channel,
08:35:04.963 -> 08:38:21.716, 196.7s) required inference from chunk counts rather
than direct evidence, because per-channel audio amplitude is not logged mid-session
and the near-silence detector self-disarms after first sound (by design). The gap
turned out to be genuine meeting silence, not a pipeline bug: the Rust loopback
capture never stalled (chunk #500 at 08:35:20, #1000 at 08:36:31), audio-sent
counters climbed monotonically (514 -> 1147), the Deepgram socket never dropped
(`closes=0`), and Deepgram returned a continuous stream of `length: 0` finals
through the gap before producing real text 1ms after speech resumed. Confidence in
that verdict was ~90%: the residual 10% is that "silent room" vs "inaudibly quiet
route" can't be fully distinguished without per-chunk amplitude data.

## Work (logging only — no behavior change)

The existing proven/warning semantics of the near-silence detector are deliberate
design decisions and are out of scope here.

1. Add per-channel RMS / peak-to-peak to the existing 30s STT summary log lines.
2. Emit a log-once INFO for sustained empty-finals streaks, e.g.:
   `system: 40 consecutive empty finals over 180s while audio flowing`
   so silence stretches are explicit in the log instead of requiring manual
   chunk-count archaeology to reconstruct after the fact.

## References

- `main-2026-07-20.log` — gap window 08:35:04.963 to 08:38:21.716, interviewer channel
- Chunk/counter evidence: chunk #500 @ 08:35:20, #1000 @ 08:36:31, audio-sent
  514 -> 1147, Deepgram `closes=0` throughout
