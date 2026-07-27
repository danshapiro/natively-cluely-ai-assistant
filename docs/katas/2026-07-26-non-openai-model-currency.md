# Kata: Non-OpenAI model currency pass

**Filed**: 2026-07-26
**Severity**: LOW — registry refreshed 2026-07-16; likely current but unverified

## Evidence

The 2026-07-24/25 model modernization researched and updated OpenAI only. The
following were inspected but NOT researched for currency:

- Gemini: `gemini-3.5-flash` default, `gemini-3.1-flash-lite`/`pro-preview` roles
  (`electron/llm/modelRegistry.ts` GEMINI_ROLES) — now fallback-only but still live rungs
- Anthropic: `claude-sonnet-4-6`
- Groq: `llama-3.3-70b-versatile` chat, `llama-4-scout-17b` vision
- DeepSeek: `deepseek-v4-flash` / `deepseek-v4-pro`
- STT providers: Deepgram `nova-3` (verified current 2026-07-26), Soniox `stt-rt-v5`,
  ElevenLabs `scribe_v2(_realtime)`, Groq whisper-large-v3(-turbo) — all verified
  current 2026-07-26; recheck quarterly

## Work

- Research current recommended models per provider (web research pass)
- Update `modelRegistry.ts` entries + fallback chains; run the guard tests
- Note: Gemini is the cross-provider safety net — keep its rungs healthy

## References

- docs/designs/model-registry.md (one-line-change design)
- 2026-07-26 STT research: Deepgram/ElevenLabs/Soniox/Groq confirmed current as of filing
