# Kata: Google STT — migrate off legacy `latest_long` (or drop the provider)

**Filed**: 2026-07-26
**Severity**: LOW — provider still works; model is legacy V1-only

## Evidence

Research 2026-07-26 (cloud.google.com/speech-to-text docs):

- iago uses Speech-to-Text **V1** with model `latest_long` (`electron/audio/GoogleSTT.ts:367`)
- `latest_long` does not exist in the V2 catalog; V2 models are `chirp_3` / `chirp_2` / `telephony`
- Critical: **Chirp 3 speaker diarization is BatchRecognize-only — streaming has NO
  speaker labels**, and chirp_3 lacks word-level timestamps

## Work

Decide first, then implement:
- Option A: migrate to `google.cloud.speech_v2` + `chirp_3` (API rework: regional
  endpoints us/eu, new request shapes) and accept no streaming diarization
- Option B: drop Google STT from `STT_PROVIDERS` (src/config/stt.constants.ts) —
  it is the weakest option for real-time meeting use and every other provider
  covers the need

## References

- https://docs.cloud.google.com/speech-to-text/docs/transcription-model
- https://docs.cloud.google.com/speech-to-text/docs/models/chirp-3
