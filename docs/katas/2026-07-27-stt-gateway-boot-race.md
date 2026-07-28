# Kata: STT gateway boot-race — bounded wait at construction

**Filed**: 2026-07-27
**Severity**: LOW — self-heals in seconds; only bites meetings started instantly after app boot

## Evidence

After the gateway-first late-binding fix (f7dd929), `fixture-smoke.ps1 -Stt openai`
still shows a small startup window: the fixture starts its meeting at t=0, before
the OneCLI coverage pass (including the live realtime-WS probe) resolves, so the
first STT connects use the stored key (4 errors, down from 23 pre-fix), then the
coverage push lands ("STT routed via OneCLI gateway (late-bound)") and everything
heals. Real usage rarely hits this — the app boots at login, meetings start later.

Corner case: with NO stored OpenAI key and coverage unresolved at meeting start,
createSTTProvider falls through to GoogleSTT for the whole meeting (no OpenAI
instance exists for the late-bind push to update).

## Work

- In `createSTTProvider` (electron/main.ts openai branch): when the gateway is
  detected-but-unresolved (active, coverage pending), await a bounded readiness
  window (~2-3s max) before deciding key vs gateway vs GoogleSTT fallback. No wait
  when the gateway is absent/off. Do not block meeting start beyond the bound.
- Re-run `fixture-smoke.ps1 -Stt openai` — should then PASS with zero stt errors.

## References

- docs/plans/2026-07-27-stt-openai-gateway-first.md (AD-1 documents the race)
- docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md
