# Kata: Local STT provider(s) for Iago (nemotron streaming / parakeet buffered)

**Filed**: 2026-07-29
**Severity**: FEATURE — $0 offline/private STT, eval-backed

## Evidence (tools/stt-eval/, 3x 15-min real-meeting excerpts, LLM-adjudicated gold)

| Provider | WER | Proper nouns | Latency profile | Cost |
|---|---|---|---|---|
| Deepgram nova-3 (current primary) | 0.179 | 94% | time-to-final ~605ms med | $0.0077/min |
| parakeet-tdt-0.6b-v3 batch | 0.185 | 96% | batch only, RTF 0.244 | $0 |
| parakeet buffered-stream | 0.187 | 95% | commit lag 15.3s med / 30.4s p90; TTFI 4.5s; interim cadence ~2.9s | $0 |
| nemotron-speech-streaming-en (sherpa-onnx, 1120ms export) | 0.233 | 85% | post-stop 178ms; TTFI ~1.4s | $0 |
| gpt-realtime-whisper | 0.303 | 82% | time-to-final ~578ms med | $0.017/min |

Verdicts (report revision 3, /tmp/stt-eval/report.md — regenerate via harness if lost):
- nova-3 keeps the primary slot: accuracy is now a TIE with parakeet variants, but
  local finality lag (15-30s buffered) or accuracy (nemotron) disqualifies each for
  Iago's live intelligence triggers.
- Chunked cache-carry parakeet streaming is architecturally dead (blank-collapse
  confirmed fp32 + int8) — never ship it.

## Work

Add local STT provider(s) to Iago, following the existing LocalWhisperSTT segmented
shape (src/config/stt.constants.ts + electron/audio/ provider class):

- **nemotron-stream** (low-latency option): sherpa-onnx streaming, 1120ms export —
  the eval harness's tools/stt-eval/py/nemotron_stream.py is the reference
  implementation. Best for: live display, fast finals, privacy mode.
- **parakeet-buffered** (accuracy option): buffered sliding-window re-decode with
  LocalAgreement-2 (tools/stt-eval/py/parakeet_buffered.py is the reference).
  Best for: transcript quality; NOT for live triggers (15-30s commit lag).
- Consider a combined mode: nemotron interims for display + parakeet-buffered
  finals for the transcript record.

## Caveats to design for

- CPU headroom: dev-box numbers; winpepper field evidence says low-end laptops run
  streaming engines at only 1-2x realtime. Needs a runtime viability check or
  clear settings guidance.
- No diarization on any local leg (nova-3 has it; production defaults diarize OFF).
- Model downloads ~0.7-2GB — needs the existing local-model download/preload UX
  (LocalWhisperSTT precedent).
- Dual concurrent channels (mic + system) double the CPU load vs the eval's
  single-stream measurement.

## References

- Eval harness: tools/stt-eval/ (README covers regenerating all numbers)
- winpepper (~/code/winpepper): NemotronStreamingTranscriber (production streaming
  precedent), ParakeetStreamingSession (the documented-dead chunked approach)
