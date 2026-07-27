# Kata: Adopt gpt-realtime-whisper for OpenAI streaming STT

**Filed**: 2026-07-26
**Severity**: MEDIUM — current models work, but we're off OpenAI's recommended streaming path
**Status**: RESOLVED 2026-07-27 — implemented per docs/plans/2026-07-27-stt-gpt-realtime-whisper.md (gpt-realtime-whisper primary with client commit engine; gpt-4o ladder + whisper-1 REST retained as fallback)

## Evidence

Live spike 2026-07-24 against `wss://api.openai.com/v1/realtime?intent=transcription`:

- `gpt-realtime-whisper` is accepted as a transcription model via `session.update`
- BUT it rejects `turn_detection`: `"Turn detection is not supported for this transcription model."`
- iago's pipeline (`electron/audio/OpenAIStreamingSTT.ts:446-468`) depends on
  `server_vad` (`silence_duration_ms: 1000`) for segmenting completed events
- Docs: `gpt-realtime-whisper` is OpenAI's recommended lowest-latency streaming
  transcription model ($0.017/min, tunable `delay: minimal|low|medium|high|xhigh`);
  `prompt` steering unsupported; buffer must be committed manually

## Work

- Rework `OpenAIStreamingSTT` turn handling for gpt-realtime-whisper: manual
  `input_audio_buffer.commit` driven by local VAD or the model's own delta cadence
- Keep `gpt-4o-transcribe` ladder as fallback (still supported, not deprecated)
- Choose a `delay` value appropriate for meeting transcription
- Verify the current WS URL shape (`?intent=transcription` confirmed working 2026-07-24;
  Realtime Beta interface was removed 2026-05-12 — re-verify at implementation time)

## References

- Spike results in session notes 2026-07-24 (turn_detection rejection verified live)
- https://developers.openai.com/api/docs/guides/realtime-transcription
