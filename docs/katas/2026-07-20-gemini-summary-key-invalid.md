# Kata: Meeting summaries dead — Gemini API_KEY_INVALID + silent failure

**Filed**: 2026-07-20
**Severity**: HIGH — every meeting since the key broke has no title/summary

## Evidence

```
16:09:38 [ERROR] Error generating meeting metadata: Failed to generate summary
                 after all fallback attempts.
```

Gemini rejected the configured key (`400 API_KEY_INVALID`) across all 11 fallback
attempts (5 Pro + 3 Flash + 3 Flash-Lite); the Codex fallback then hit the same
`--ask-for-approval` bug fixed in commit `0887732`. Net result: the meeting is left
titled "Untitled Session" with no summary, and nothing surfaces this to the user —
it's only visible by grepping the log.

## Work

1. **USER ACTION**: refresh/replace the Gemini API key in settings.
2. **CODE**: surface key-invalid errors to the user visibly (notification/settings
   banner) instead of silently producing an "Untitled Session" with no summary.
   An invalid key should be loud on first failure, not discovered days later in logs.

## Also note (benign but related config warnings from the same sweep)

- `GOOGLE_CLIENT_ID` placeholder — Calendar connect is dead (see
  `docs/remaining-work.md` Section 4, already tracked separately).
- Both `GOOGLE_API_KEY` and `GEMINI_API_KEY` are set simultaneously — worth
  confirming which one is actually consumed by the summary path so there isn't a
  second stale/invalid key lurking unused.

## References

- `main-2026-07-20.log`, `16:09:38 [ERROR]` line above
- Commit `0887732` (Codex fallback fix — same bug class as Kata 1)
- `docs/remaining-work.md` Section 4 (Google Calendar client ID placeholder)
